import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { captureSource } from "../preview/source.ts";
import { assertSupabasePublishableKey } from "../backend/supabase.ts";
import type { DeployArtifact } from "./types.ts";

export interface VercelDeployConfig {
  provider: "vercel";
  projectId: string;
  teamId?: string;
  productionUrl?: string;
  supabaseUrl?: string;
  reviewedSchemaHash?: string;
}

export interface VercelDeploymentRecord extends DeployArtifact {
  config: VercelDeployConfig;
  configHash: string;
  stage: "uploading" | "uploaded" | "creating" | "building" | "checked" | "promoting" | "deployed" | "rolling-back" | "failed";
  uploaded: string[];
  deploymentId?: string;
  deploymentUrl?: string;
  previousKey?: string;
  url?: string;
  error?: string;
  healthy?: boolean;
  updatedAt: string;
}

interface Options {
  projectDir: string;
  backend: "supabase";
  storage?: "none" | "supabase" | "local";
  journal: { get(key: string): VercelDeploymentRecord | undefined; put(key: string, record: VercelDeploymentRecord): void };
  fetch?: typeof globalThis.fetch;
  authorize?: () => void;
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  pollAttempts?: number;
}

interface Deployment {
  id?: string;
  uid?: string;
  url?: string;
  readyState?: string;
  state?: string;
  projectId?: string;
  meta?: Record<string, string>;
}

interface Project {
  id?: string;
  name?: string;
  autoAssignCustomDomains?: boolean;
  targets?: { production?: { id?: string } };
  lastAliasRequest?: { toDeploymentId?: string; jobStatus?: string; type?: string } | null;
}

class ApiError extends Error {
  constructor(readonly status: number) { super(`Vercel API request failed (HTTP ${status}). Check the configured project and permissions.`); }
}

// Validate operator-provided project identifiers and public application origins.
export function validateVercelConfig(config: VercelDeployConfig): void {
  if (config.provider !== "vercel" || !/^prj_[a-zA-Z0-9]+$/.test(config.projectId) || (config.teamId !== undefined && !/^team_[a-zA-Z0-9]+$/.test(config.teamId))) throw new Error("Configure valid Vercel project and optional team IDs.");
  for (const value of [config.productionUrl, config.supabaseUrl].filter((item): item is string => !!item)) {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.port || url.username || url.password || url.search || url.hash || url.pathname !== "/" || isIP(url.hostname) || !url.hostname.includes(".") || /\.(local|internal|localhost)$/i.test(url.hostname)) throw new Error("Use public HTTPS origins without credentials for Vercel and Supabase URLs.");
  }
}

// Compute deterministic metadata keys without incorporating host credentials.
function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);
}

// Read bounded API JSON and avoid retaining encrypted environment metadata or error bodies.
async function json(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return {};
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.length;
      if (bytes > 2_000_000) throw new Error("Vercel API response exceeds the MVP size limit.");
      chunks.push(part.value);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    return text.trim() ? JSON.parse(text) : {};
  } finally { await reader.cancel().catch(() => {}); }
}

// Reject local runtime state and credentials before uploading frozen application files.
function sourceFiles(artifact: DeployArtifact): Map<string, Buffer> {
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) throw new Error("Vercel source must contain ordinary files only.");
      if (["node_modules", ".next", ".next-dev", ".git", ".builder", ".vercel"].includes(entry.name) || entry.name === ".env" || entry.name.startsWith(".env.") || [".npmrc", ".netrc"].includes(entry.name)) throw new Error("Remove credentials and local runtime files from the frozen deployment source.");
      if (entry.isDirectory()) visit(join(dir, entry.name));
    }
  };
  if (lstatSync(artifact.sourceDir).isSymbolicLink()) throw new Error("Frozen deployment source must not be a symlink.");
  visit(artifact.sourceDir);
  const source = captureSource(artifact.sourceDir);
  if (source.revision !== artifact.revision || !source.files.has("package-lock.json")) throw new Error("Frozen Vercel source does not match the verified artifact or lacks package-lock.json.");
  if (source.files.has("vercel.json")) throw new Error("Custom vercel.json overrides require separate review; this MVP uses harness-owned build settings.");
  const packageJson = JSON.parse(source.files.get("package.json")?.toString() ?? "{}");
  if (!packageJson.dependencies?.["@supabase/supabase-js"] && !packageJson.dependencies?.["@supabase/ssr"]) throw new Error("Vercel deployment requires a Supabase-backed application.");
  const storage = source.files.get("src/lib/storage.ts")?.toString() ?? "";
  if (/node:fs|STORAGE_ROOT|createLocalStorage/.test(storage)) throw new Error("Vercel cannot persist local upload storage. Select Supabase storage first.");
  const token = process.env.VERCEL_TOKEN;
  if (token && [...source.files.values()].some((body) => body.includes(Buffer.from(token)))) throw new Error("A host deployment credential was found in source. Remove it and verify again.");
  return source.files;
}

// Normalize only unique deployment hosts returned by Vercel, never arbitrary API-supplied URLs.
function deploymentUrl(value: string | undefined): string {
  if (!value) throw new Error("Vercel has not returned a deployment URL yet.");
  const url = new URL(value.includes("://") ? value : `https://${value}`);
  if (url.protocol !== "https:" || url.port || url.username || url.password || !url.hostname.endsWith(".vercel.app") || url.pathname !== "/" || url.search || url.hash) throw new Error("Vercel returned an unsupported deployment URL.");
  return url.origin;
}

export class VercelDeploymentManager {
  private fetch: typeof globalThis.fetch;
  private wait: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(private options: Options) {
    this.fetch = options.fetch ?? globalThis.fetch;
    this.wait = options.wait ?? ((ms, signal) => delay(ms, undefined, { signal }));
  }

  async deploy(artifact: DeployArtifact, config: VercelDeployConfig, signal?: AbortSignal): Promise<VercelDeploymentRecord> {
    validateVercelConfig(config);
    if (this.options.backend !== "supabase" || this.options.storage === "local") throw new Error("Vercel requires Supabase-backed data and persistent storage.");
    if (!/^[a-z0-9-]{8,64}$/.test(artifact.id) || !artifact.schemaHash || !artifact.specHash || !Number.isFinite(Date.parse(artifact.verifiedAt))) throw new Error("Invalid verified Vercel artifact.");
    const files = sourceFiles(artifact);
    const current = this.options.journal.get(this.currentKey(config));
    if (current && current.schemaHash !== artifact.schemaHash && config.reviewedSchemaHash !== artifact.schemaHash) throw new Error("Supabase schema changes require an operator-reviewed migration before deployment; automatic schema changes are blocked.");
    let record = this.options.journal.get(this.key(artifact.id, config));
    if (record && (record.revision !== artifact.revision || record.schemaHash !== artifact.schemaHash || record.specHash !== artifact.specHash)) throw new Error("Vercel artifact identity cannot be reused for different verified source.");
    const project = await this.project(config, signal);
    if (current?.id === artifact.id && current.configHash === this.configHash(config) && current.stage === "deployed") {
      if (!this.isCurrent(project, current.deploymentId)) throw new Error("Vercel production changed outside this journal. Reconcile the project before deploying.");
      return current;
    }
    if (project.autoAssignCustomDomains !== false) throw new Error("Disable automatic assignment of production domains in Vercel before staged deployment. No deployment was created.");
    const production = this.productionId(project);
    if (production && production !== current?.deploymentId && production !== record?.deploymentId) throw new Error("Existing Vercel production is not the journaled version. Reconcile it before deployment.");
    await this.checkEnvironment(config, signal);
    if (!record) {
      record = { ...artifact, config: { ...config }, configHash: this.configHash(config), stage: "uploading", uploaded: [],
        previousKey: current ? this.key(current.id, current.config) : undefined, updatedAt: new Date().toISOString() };
      this.save(record);
    }
    if (record.stage === "failed") throw new Error("This Vercel release failed. Inspect its deployment before selecting a new verified artifact.");
    try {
      if (record.stage === "uploading") {
        for (const body of files.values()) {
          const sha = createHash("sha1").update(body).digest("hex");
          if (record.uploaded.includes(sha)) continue;
          await this.api(config, "/v2/files", "POST", new Uint8Array(body), signal, { "Content-Type": "application/octet-stream", "x-vercel-digest": sha, "Content-Length": String(body.length) });
          record = this.save({ ...record, uploaded: [...record.uploaded, sha] });
        }
        record = this.save({ ...record, stage: "uploaded" });
      }
      if (record.stage === "creating") record = await this.reconcileCreate(record, signal);
      if (record.stage === "uploaded") {
        record = this.save({ ...record, stage: "creating" });
        try {
          const created = await this.api(config, "/v13/deployments", "POST", {
            name: project.name, project: config.projectId, target: "production", meta: this.metadata(record),
            files: [...files].map(([file, body]) => ({ file, sha: createHash("sha1").update(body).digest("hex"), size: body.length })),
            projectSettings: { framework: "nextjs", nodeVersion: "24.x", installCommand: "npm ci --include=dev --ignore-scripts --no-audit --no-fund", buildCommand: "node node_modules/next/dist/bin/next build", rootDirectory: null, outputDirectory: null },
          }, signal) as Deployment;
          record = this.adopt(record, created);
        } catch (error) {
          if (error instanceof ApiError && error.status >= 400 && error.status < 500) record = this.save({ ...record, stage: "uploaded", error: error.message });
          throw error;
        }
      }
      if (record.stage === "building") {
        const built = await this.waitForBuild(record, signal);
        record = this.save({ ...record, deploymentUrl: deploymentUrl(built.url), url: config.productionUrl ?? deploymentUrl(built.url) });
        await this.smoke(record.deploymentUrl!, signal);
        record = this.save({ ...record, stage: "checked" });
      }
      if (record.stage === "checked") {
        const before = await this.project(config, signal);
        if (before.autoAssignCustomDomains !== false) throw new Error("Vercel domain auto-assignment changed. Reconcile before promotion.");
        record = this.save({ ...record, stage: "promoting" });
        if (!this.isCurrent(before, record.deploymentId)) await this.api(config, `/v10/projects/${config.projectId}/promote/${record.deploymentId}`, "POST", undefined, signal);
      }
      if (record.stage === "promoting") {
        await this.waitForAlias(record, "promote", signal);
        this.options.authorize?.();
        this.options.journal.put(this.currentKey(config), record);
        if (record.url) await this.smoke(record.url, signal);
        record = this.save({ ...record, stage: "deployed", error: undefined });
        this.options.authorize?.();
        this.options.journal.put(this.currentKey(config), record);
      }
      return record;
    } catch (error) {
      const message = error instanceof ApiError ? error.message : signal?.aborted ? "Vercel operation was cancelled; reconcile before resuming."
        : error instanceof Error && /^(Vercel |Supabase |Existing |Disable |This |No |Candidate |Ambiguous)/.test(error.message) ? error.message : "Vercel request failed. Check provider status and reconcile before resuming.";
      const latest = this.options.journal.get(this.key(record.id, config)) ?? record;
      this.save({ ...latest, error: message });
      throw new Error(message);
    }
  }

  async status(config: VercelDeployConfig, signal?: AbortSignal): Promise<VercelDeploymentRecord | undefined> {
    validateVercelConfig(config);
    const record = this.options.journal.get(this.currentKey(config));
    if (!record) return undefined;
    const project = await this.project(config, signal);
    const deployment = await this.api(config, `/v13/deployments/${record.deploymentId}`, "GET", undefined, signal) as Deployment;
    let healthy = this.isCurrent(project, record.deploymentId) && deployment.readyState === "READY";
    if (healthy && record.url) {
      try { await this.smoke(record.url, signal); } catch { signal?.throwIfAborted(); healthy = false; }
    }
    return { ...record, healthy };
  }

  async rollback(config: VercelDeployConfig, signal?: AbortSignal): Promise<VercelDeploymentRecord> {
    validateVercelConfig(config);
    const current = this.options.journal.get(this.currentKey(config));
    const previous = current?.previousKey ? this.options.journal.get(current.previousKey) : undefined;
    if (!current || !previous?.deploymentId) throw new Error("No previous Vercel deployment is available.");
    if (current.schemaHash !== previous.schemaHash) throw new Error("Supabase schema versions differ; automatic rollback is blocked.");
    const project = await this.project(config, signal);
    if (!this.isCurrent(project, current.deploymentId) && !this.isCurrent(project, previous.deploymentId)) throw new Error("Vercel production changed outside this journal. Reconcile before rollback.");
    let record: VercelDeploymentRecord = { ...previous, stage: "rolling-back", previousKey: this.key(current.id, current.config) };
    const prior = this.options.journal.get(this.key(previous.id, previous.config));
    const resuming = prior?.stage === "rolling-back";
    record = this.save(record);
    if (!resuming && !this.isCurrent(project, record.deploymentId)) await this.api(config, `/v1/projects/${config.projectId}/rollback/${record.deploymentId}`, "POST", undefined, signal);
    await this.waitForAlias(record, "rollback", signal);
    if (record.url) await this.smoke(record.url, signal);
    record = this.save({ ...record, stage: "deployed", error: undefined });
    this.options.authorize?.();
    this.options.journal.put(this.currentKey(config), record);
    return record;
  }

  private configHash(config: VercelDeployConfig): string {
    return digest([config.projectId, config.teamId ?? "", config.productionUrl ?? "", config.supabaseUrl ?? "", config.reviewedSchemaHash ?? ""]);
  }

  private currentKey(config: VercelDeployConfig): string {
    return `vercel:${digest([config.projectId, config.teamId ?? ""])}:current`;
  }

  private key(id: string, config: VercelDeployConfig): string {
    return `${this.currentKey(config)}:${id}:${this.configHash(config)}`;
  }

  private save(record: VercelDeploymentRecord): VercelDeploymentRecord {
    this.options.authorize?.();
    const next = { ...record, updatedAt: new Date().toISOString() };
    this.options.journal.put(this.key(record.id, record.config), next);
    return next;
  }

  private metadata(record: VercelDeploymentRecord): Record<string, string> {
    return { harnessArtifact: record.id, harnessRevision: record.revision, harnessConfig: record.configHash };
  }

  private async api(config: VercelDeployConfig, path: string, method: "GET" | "POST", body?: unknown, signal?: AbortSignal, headers: Record<string, string> = {}): Promise<unknown> {
    signal?.throwIfAborted();
    if (method === "POST") this.options.authorize?.();
    const token = process.env.VERCEL_TOKEN?.trim();
    if (!token) throw new Error("Vercel requires VERCEL_TOKEN in the host environment.");
    const url = new URL(path, "https://api.vercel.com");
    if (config.teamId) url.searchParams.set("teamId", config.teamId);
    let response: Response;
    try {
      response = await this.fetch(url, {
        method, redirect: "manual", signal: AbortSignal.any([signal ?? new AbortController().signal, AbortSignal.timeout(30_000)]),
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...headers },
        ...(body === undefined ? {} : { body: body instanceof Uint8Array ? new Uint8Array(body) : JSON.stringify(body) }),
      });
    } catch { throw new Error("Vercel request did not return a confirmed response. Reconcile before resuming."); }
    if (!response.ok) { await response.body?.cancel(); throw new ApiError(response.status); }
    if (path === "/v2/files") { await response.body?.cancel(); return {}; }
    return json(response);
  }

  private async project(config: VercelDeployConfig, signal?: AbortSignal): Promise<Project> {
    const project = await this.api(config, `/v9/projects/${config.projectId}?rollbackInfo=true`, "GET", undefined, signal) as Project;
    if (project.id !== config.projectId || !project.name || !/^[a-z0-9][a-z0-9-]{0,99}$/.test(project.name)) throw new Error("Vercel project response did not match the configured project.");
    return project;
  }

  private productionId(project: Project): string | undefined {
    return project.targets?.production?.id ?? (project.lastAliasRequest?.jobStatus === "succeeded" ? project.lastAliasRequest.toDeploymentId : undefined);
  }

  private isCurrent(project: Project, id?: string): boolean {
    return !!id && this.productionId(project) === id;
  }

  private async checkEnvironment(config: VercelDeployConfig, signal?: AbortSignal): Promise<void> {
    const result = await this.api(config, `/v10/projects/${config.projectId}/env?decrypt=false`, "GET", undefined, signal) as { envs?: { key: string; type: string; value?: string; target?: string[] }[] };
    const entries = Array.isArray(result) ? result : result.envs;
    if (!Array.isArray(entries)) throw new Error("Vercel environment metadata could not be verified.");
    const production = entries.filter((entry) => Array.isArray(entry.target) && entry.target.includes("production"));
    const url = production.find((entry) => entry.key === "NEXT_PUBLIC_SUPABASE_URL");
    if (!url || url.type !== "plain" || typeof url.value !== "string") throw new Error("Vercel production NEXT_PUBLIC_SUPABASE_URL must be configured as a plain public URL for verification.");
    const actual = new URL(url.value);
    if (actual.protocol !== "https:" || actual.username || actual.password || actual.pathname !== "/" || actual.search || actual.hash || !actual.hostname.endsWith(".supabase.co") || (config.supabaseUrl && actual.origin !== new URL(config.supabaseUrl).origin)) throw new Error("Supabase production URL does not match the configured backend.");
    const keys = production.filter((entry) => ["NEXT_PUBLIC_SUPABASE_ANON_KEY", "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"].includes(entry.key));
    if (!keys.length) throw new Error("Vercel production Supabase publishable key must be provisioned by the operator.");
    for (const key of keys) {
      if (key.type !== "plain" || typeof key.value !== "string") throw new Error("Vercel public Supabase keys must be plain publishable or legacy anon values for verification.");
      assertSupabasePublishableKey(key.value);
    }
  }

  private adopt(record: VercelDeploymentRecord, deployment: Deployment): VercelDeploymentRecord {
    const id = deployment.id ?? deployment.uid;
    if (!id || !/^dpl_[a-zA-Z0-9]+$/.test(id)) throw new Error("Ambiguous Vercel creation response. Automatic duplicate creation is blocked.");
    return this.save({ ...record, stage: "building", deploymentId: id });
  }

  private async reconcileCreate(record: VercelDeploymentRecord, signal?: AbortSignal): Promise<VercelDeploymentRecord> {
    const result = await this.api(record.config, `/v7/deployments?projectId=${record.config.projectId}&limit=100`, "GET", undefined, signal) as { deployments?: Deployment[] };
    const expected = this.metadata(record);
    const matches = result.deployments?.filter((deployment) => Object.entries(expected).every(([key, value]) => deployment.meta?.[key] === value)) ?? [];
    if (matches.length !== 1) throw new Error("Ambiguous Vercel creation outcome. Reconcile the project dashboard; automatic duplicate creation is blocked.");
    return this.adopt(record, matches[0]!);
  }

  private async waitForBuild(record: VercelDeploymentRecord, signal?: AbortSignal): Promise<Deployment> {
    for (let attempt = 0; attempt < (this.options.pollAttempts ?? 90); attempt++) {
      const deployment = await this.api(record.config, `/v13/deployments/${record.deploymentId}`, "GET", undefined, signal) as Deployment;
      if (deployment.projectId && deployment.projectId !== record.config.projectId) throw new Error("Vercel deployment belongs to another project.");
      if (!Object.entries(this.metadata(record)).every(([key, value]) => deployment.meta?.[key] === value)) throw new Error("Vercel deployment metadata does not match the verified artifact.");
      const state = deployment.readyState ?? deployment.state;
      if (state === "READY") return deployment;
      if (state === "ERROR" || state === "CANCELED") { this.save({ ...record, stage: "failed" }); throw new Error(`Vercel build ended in ${state}; inspect the deployment dashboard.`); }
      await this.wait(2000, signal);
    }
    throw new Error("Vercel build is still pending. Resume later; the existing deployment ID will be reused.");
  }

  private async waitForAlias(record: VercelDeploymentRecord, type: "promote" | "rollback", signal?: AbortSignal): Promise<void> {
    for (let attempt = 0; attempt < (this.options.pollAttempts ?? 90); attempt++) {
      const project = await this.project(record.config, signal);
      const job = project.lastAliasRequest;
      if (job && job.toDeploymentId === record.deploymentId && job.type === type) {
        if (job.jobStatus === "succeeded" && this.isCurrent(project, record.deploymentId)) return;
        if (job.jobStatus === "failed") throw new Error("Vercel production routing failed. Reconcile aliases before retrying.");
      }
      await this.wait(2000, signal);
    }
    throw new Error("Vercel production routing is not confirmed. Resume status checks; no duplicate promotion will be submitted.");
  }

  private async smoke(raw: string, signal?: AbortSignal): Promise<void> {
    const origin = new URL(raw).origin;
    let url = raw;
    for (let redirects = 0; redirects <= 3; redirects++) {
      const response = await this.fetch(url, { method: "GET", redirect: "manual", signal: AbortSignal.any([signal ?? new AbortController().signal, AbortSignal.timeout(15_000)]) });
      await response.body?.cancel();
      if (response.status >= 200 && response.status < 300) return;
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        const next = new URL(location, url);
        if (next.origin !== origin) throw new Error("Candidate smoke check left the application origin; protected or external redirects are unsupported.");
        url = next.href;
        continue;
      }
      throw new Error("Candidate smoke check failed. Check deployment access and application health before promotion.");
    }
    throw new Error("Candidate smoke check exceeded its redirect limit.");
  }
}
