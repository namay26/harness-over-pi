import { SupabaseMigrations, type SqlReview } from "./migrations.ts";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { assertSupabaseAdminKey, assertSupabasePublishableKey, readSupabaseConfig, requireSupabase, supabaseSchemaHash, testResetSql, usesSupabase } from "../backend/supabase.ts";
import { listFiles } from "../files.ts";
import { readJson, loadSpec } from "../state.ts";
import { ConnectionStore, ENVIRONMENTS, type Provider, type TargetEnvironment } from "./store.ts";
import { DeploymentManager, type DeployConfig } from "../deploy/index.ts";
import { VercelDeploymentManager, validateVercelConfig, type VercelDeployConfig } from "../deploy/vercel.ts";
import { loadVerifiedArtifact } from "../runs/artifacts.ts";
import type { Lease, RunStore } from "../runs/store.ts";
import { usesManagedPostgres } from "../sandbox/database.ts";

export type DeploymentAction = "deploy" | "status" | "rollback";
interface Options {
  projectDir: string;
  runs: RunStore;
  lease: () => Lease;
  authorize: () => void;
  confirm: (text: string, signal?: AbortSignal, review?: SqlReview) => Promise<boolean>;
  secrets?: ConnectionStore;
  fetch?: typeof fetch;
  onDeployment?: (result: { stage?: string; revision?: string; url?: string }) => void;
}

// Accept bounded credential strings without including their values in errors.
function credential(value: unknown, previous?: string): string {
  if (value === undefined || value === "") {
    if (previous) return previous;
    throw new Error("Provide the required credential.");
  }
  if (typeof value !== "string" || value.length < 3 || value.length > 4096 || /\s/.test(value)) throw new Error("Invalid credential format.");
  return value;
}

// Restrict Supabase traffic to official hosted project origins.
function supabaseOrigin(value: unknown): string {
  if (typeof value !== "string" || !/^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.supabase\.co\/?$/.test(value)) throw new Error("Use a hosted Supabase HTTPS project URL.");
  return value.replace(/\/$/, "");
}

// Bound successful provider metadata and omit provider error bodies from local error messages.
async function providerJson(response: Response): Promise<Record<string, any>> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Provider returned no metadata.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 256000) throw new Error("Provider metadata exceeds its size limit.");
      chunks.push(value);
    }
    const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("Invalid provider metadata.");
    return result;
  } catch { throw new Error("Provider metadata is invalid or exceeds its size limit."); }
  finally { await reader.cancel().catch(() => {}); }
}

// Resolve an explicit Supabase environment without falling back to another target.
export function connectionEnvironment(value: unknown): TargetEnvironment {
  if (!ENVIRONMENTS.includes(value as TargetEnvironment)) throw new Error("Choose development, test or production.");
  return value as TargetEnvironment;
}

export class ProjectConnections {
  readonly secrets: ConnectionStore;
  private request: typeof fetch;
  private migrations: SupabaseMigrations;
  private lastDeployment?: { target: string; stage?: string; url?: string };

  constructor(private o: Options) {
    this.secrets = o.secrets ?? new ConnectionStore(o.projectDir);
    this.request = o.fetch ?? fetch;
    this.migrations = new SupabaseMigrations({ ...o, secrets: this.secrets, request: this.request });
  }

  // Return metadata only; never serialize the saved credential objects into UI or agent results.
  list() {
    const saved = this.secrets.read();
    const schemaHash = supabaseSchemaHash(this.o.projectDir);
    return {
      supabase: saved.supabase ? {
        configured: true, schemaHash,
        environments: ENVIRONMENTS.map((environment) => {
          const target = saved.supabase!.targets[environment];
          return { environment, url: target?.url, hasKey: !!target?.publishableKey, hasMigrationToken: !!target?.managementToken,
            schemaApplied: target?.schemaHash === schemaHash, hasAdminKey: environment === "test" && !!saved.supabase!.testAdminKey };
        }),
      } : { configured: false, schemaHash, environments: [] },
      vercel: saved.vercel ? { configured: true, projectId: saved.vercel.projectId, teamId: saved.vercel.teamId,
        productionUrl: saved.vercel.productionUrl, hasToken: true } : { configured: false },
    };
  }

  // Save credentials from the local Connections form, preserving omitted values only for the same target.
  save(provider: Provider, input: Record<string, unknown>): void {
    this.o.authorize();
    const saved = this.secrets.read();
    if (provider === "supabase") {
      const environment = connectionEnvironment(input.environment);
      const url = supabaseOrigin(input.url);
      const connection = saved.supabase ?? { targets: {}, resetNonce: randomBytes(24).toString("base64url") };
      const previous = connection.targets[environment];
      const same = previous?.url === url;
      const publishableKey = credential(input.publishableKey, same ? previous?.publishableKey : undefined);
      assertSupabasePublishableKey(publishableKey);
      for (const other of ENVIRONMENTS) if (other !== environment && (environment === "test" || other === "test") && connection.targets[other]?.url === url) throw new Error("Disposable test and application environments must use distinct Supabase projects.");
      const managementToken = input.managementToken ? credential(input.managementToken) : same ? previous?.managementToken : undefined;
      connection.targets[environment] = { url, publishableKey, managementToken, schemaHash: same ? previous!.schemaHash : "0".repeat(64) };
      if (environment === "test") {
        const admin = input.testAdminKey || (same ? connection.testAdminKey : undefined);
        if (admin) { assertSupabaseAdminKey(admin); connection.testAdminKey = admin as string; }
        else delete connection.testAdminKey;
        if (!same) connection.resetNonce = randomBytes(24).toString("base64url");
      }
      saved.supabase = connection;
    } else if (provider === "vercel") {
      if (typeof input.projectId !== "string" || input.projectId.length > 100 || input.teamId && (typeof input.teamId !== "string" || input.teamId.length > 100)
        || input.productionUrl && (typeof input.productionUrl !== "string" || input.productionUrl.length > 2048)) throw new Error("Provide bounded Vercel project/team IDs and a public production URL.");
      const config = { provider: "vercel" as const, projectId: input.projectId as string,
        teamId: input.teamId ? input.teamId as string : undefined, productionUrl: input.productionUrl ? input.productionUrl as string : undefined };
      validateVercelConfig(config);
      const previous = saved.vercel;
      const same = previous?.projectId === config.projectId && previous?.teamId === config.teamId;
      saved.vercel = { projectId: config.projectId, teamId: config.teamId, productionUrl: config.productionUrl,
        token: credential(input.token, same ? previous?.token : undefined) };
    } else throw new Error("Unknown connection provider.");
    saved.disabled = saved.disabled?.filter((item) => item !== provider);
    this.secrets.write(saved);
  }

  // Explicitly share development settings with production without returning credentials to the browser.
  shareProduction(): void {
    this.o.authorize();
    const saved = this.secrets.read().supabase;
    const target = saved?.targets.development;
    if (!target) throw new Error("Save the development Supabase project first.");
    this.save("supabase", { environment: "production", url: target.url, publishableKey: target.publishableKey, managementToken: target.managementToken });
  }

  // Disconnect local credentials without deleting any remote project or application data.
  remove(provider: Provider): void {
    this.o.authorize();
    const saved = this.secrets.read();
    delete saved[provider];
    saved.disabled = [...new Set([...saved.disabled ?? [], provider])];
    this.secrets.write(saved);
  }

  // Check provider access without provisioning projects, applying SQL, or resetting test data.
  async validate(provider: Provider, environment?: TargetEnvironment, signal?: AbortSignal) {
    this.o.authorize();
    const saved = this.secrets.read();
    let url: string;
    let headers: Record<string, string>;
    if (provider === "supabase") {
      const target = saved.supabase?.targets[connectionEnvironment(environment)];
      if (!target) throw new Error("Save this Supabase environment in Connections first.");
      url = `${target.url}/auth/v1/settings`;
      headers = { apikey: target.publishableKey };
    } else {
      const target = saved.vercel;
      if (!target) throw new Error("Save the Vercel connection first.");
      url = `https://api.vercel.com/v9/projects/${target.projectId}${target.teamId ? `?teamId=${target.teamId}` : ""}`;
      headers = { Authorization: `Bearer ${target.token}` };
    }
    let response: Response;
    try { response = await this.request(url, { headers, redirect: "error", signal: AbortSignal.any([signal ?? new AbortController().signal, AbortSignal.timeout(30000)]) }); }
    catch { throw new Error("Provider connection failed. Check network access and connection settings."); }
    this.o.authorize();
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Provider access check failed (HTTP ${response.status}). Check the credential and project permissions.`);
    }
    let message = "Provider access verified. Schema, test-reset setup and deployment settings are checked separately.";
    if (provider === "vercel") {
      const project = await providerJson(response);
      if (project.id !== saved.vercel!.projectId) throw new Error("Provider returned a different Vercel project. Check the connection settings.");
      if (project.autoAssignCustomDomains !== false) message = "Project access verified. Disable automatic production domain assignment in Vercel before deploying.";
    } else await response.body?.cancel();
    return { provider, environment, accessible: true, message };
  }

  // Inspect schema names and column types visible to the project's public API role, never rows or comments.
  async inspectSchema(environment: TargetEnvironment, signal?: AbortSignal) {
    this.o.authorize();
    const target = this.secrets.read().supabase?.targets[environment];
    if (!target) throw new Error("Save this Supabase environment first.");
    let response: Response;
    try { response = await this.request(`${target.url}/rest/v1/`, { headers: { apikey: target.publishableKey, Accept: "application/openapi+json" },
      redirect: "error", signal: AbortSignal.any([signal ?? new AbortController().signal, AbortSignal.timeout(30000)]) }); }
    catch { throw new Error("Could not inspect Supabase schema. Check connection access and OpenAPI availability."); }
    if (!response.ok) { await response.body?.cancel(); throw new Error(`Schema inspection failed (HTTP ${response.status}).`); }
    const document = await providerJson(response);
    const definitions = document.definitions ?? document.components?.schemas;
    if (!definitions || typeof definitions !== "object" || Array.isArray(definitions)) throw new Error("The project did not expose schema metadata. Inspect the application's SQL source instead.");
    this.o.authorize();
    return { environment, visibility: "Only metadata visible to the public API role; no data rows were read.",
      tables: Object.entries(definitions).slice(0, 30).map(([name, definition]) => ({ name: name.slice(0, 100),
        columns: Object.entries((definition as { properties?: Record<string, { type?: unknown; format?: unknown }> })?.properties ?? {}).slice(0, 30)
          .map(([column, type]) => ({ name: column.slice(0, 100), type: typeof type?.type === "string" ? type.type.slice(0, 50) : "unknown", format: typeof type?.format === "string" ? type.format.slice(0, 50) : undefined })) })) };
  }

  // Show the exact application schema and optional test-only helper for manual operator application.
  schema(environment: TargetEnvironment) {
    const connection = this.secrets.read().supabase;
    if (!connection?.targets[environment]) throw new Error("Configure this Supabase environment first.");
    const root = join(this.o.projectDir, "app", "supabase");
    const hash = supabaseSchemaHash(this.o.projectDir);
    const files = listFiles(root).filter((file) => file.endsWith(".sql"));
    if (!files.length) throw new Error("No application SQL exists yet. Approve the Supabase build first, then review its generated SQL here.");
    const sql = files.map((file) => readFileSync(file, "utf8")).join("\n\n");
    if (Buffer.byteLength(sql) > 256000) throw new Error("Application SQL exceeds the Connections preview limit.");
    return { schemaHash: hash, connectionRevision: this.secrets.revision(), url: connection.targets[environment]!.url,
      sql, testHelper: environment === "test" ? testResetSql(connection.resetNonce) : undefined };
  }

  // Record only the exact SQL hash the user acknowledges applying to the selected project.
  acknowledge(environment: TargetEnvironment, hash: unknown, revision: unknown): void {
    this.o.authorize();
    const schema = this.schema(environment);
    if (hash !== schema.schemaHash || revision !== schema.connectionRevision) throw new Error("SQL or connection changed. Reload and review the current SQL before acknowledging it.");
    const saved = this.secrets.read();
    saved.supabase!.targets[environment]!.schemaHash = schema.schemaHash;
    this.migrations.acknowledge(environment);
    this.secrets.write(saved);
  }

  // Prepare a Supabase build/test target through the same exact-SQL approval path as agent tools.
  async prepareEnvironment(environment: "development" | "test", signal?: AbortSignal): Promise<void> {
    if (!usesSupabase(this.o.projectDir)) return;
    this.o.authorize();
    const target = readSupabaseConfig(this.o.projectDir, this.secrets)[environment];
    if (target.schemaHash === supabaseSchemaHash(this.o.projectDir) && (environment !== "test" || !this.migrations.testHelperNeedsUpdate())) return;
    const result = await this.applyMigration(environment, signal);
    if ("cancelled" in result && result.cancelled) throw new Error(`Supabase ${environment} requires migration approval. Approval was declined; continue when ready to review it again.`);
    requireSupabase(this.o.projectDir, environment, this.secrets);
  }

  // Apply only reviewed SQL to the explicitly selected saved Supabase target.
  applyMigration(environment: TargetEnvironment, signal?: AbortSignal) {
    return this.migrations.apply(connectionEnvironment(environment), signal);
  }

  // Report a safe deployment destination, including legacy operator configuration.
  deploymentMetadata() {
    try {
      const target = this.target();
      const latest = this.lastDeployment?.target === JSON.stringify(target) ? this.lastDeployment : undefined;
      return { configured: true, provider: target.provider ?? "ssh", stage: latest?.stage,
        url: latest?.url ?? (target.provider === "vercel" ? target.productionUrl : target.baseUrl) };
    } catch { return { configured: false }; }
  }

  // Run UI, CLI and agent deployment requests through the same verified-artifact service.
  async deployment(action: DeploymentAction, fromAgent = false, signal?: AbortSignal) {
    signal?.throwIfAborted();
    this.o.authorize();
    const target = this.target();
    const revision = this.secrets.revision();
    const artifact = action === "deploy" ? loadVerifiedArtifact(this.o.projectDir, this.o.runs, { allowPlanning: fromAgent }) : undefined;
    if (fromAgent && action !== "status") {
      const destination = target.provider === "vercel" ? `Vercel project ${target.projectId}${target.teamId ? ` in ${target.teamId}` : ""}${target.productionUrl ? ` at ${target.productionUrl}` : ""}` : `SSH host ${target.sshHost} at ${target.baseUrl}`;
      if (!await this.o.confirm(`${action === "deploy" ? `Deploy verified artifact ${artifact!.id} (${artifact!.revision})` : "Roll back the recorded release"} on ${destination}?`, signal)) return { cancelled: true };
      signal?.throwIfAborted();
      this.o.authorize();
      if (revision !== this.secrets.revision() || JSON.stringify(target) !== JSON.stringify(this.target())) throw new Error("Connection settings changed during confirmation. Request the deployment again.");
      if (artifact && loadVerifiedArtifact(this.o.projectDir, this.o.runs, { allowPlanning: fromAgent }).id !== artifact.id) throw new Error("Verified artifact changed during confirmation. Request the deployment again.");
    }
    const journal = { get: <T>(key: string) => this.o.runs.getEffect<T>(key),
      put: (key: string, value: unknown) => this.o.runs.putEffect(key, value, this.o.lease()) };
    const common = { projectDir: this.o.projectDir, authorize: this.o.authorize, journal };
    let result;
    if (target.provider === "vercel") {
      const supabase = usesSupabase(this.o.projectDir);
      if (action === "deploy" && !supabase && usesManagedPostgres(this.o.projectDir)) throw new Error("Managed local Postgres cannot run on Vercel. Configure an external database or use SSH.");
      const production = supabase ? action === "deploy" ? requireSupabase(this.o.projectDir, "production", this.secrets) : readSupabaseConfig(this.o.projectDir, this.secrets).production : undefined;
      const config = production ? { ...target, supabaseUrl: production.url, reviewedSchemaHash: production.schemaHash } : target;
      const token = this.secrets.read().vercel?.token;
      const manager = new VercelDeploymentManager({ ...common, backend: supabase ? "supabase" : "external", storage: loadSpec(this.o.projectDir)?.backend?.storage,
        fetch: this.o.fetch, token: () => token ?? process.env.VERCEL_TOKEN });
      result = action === "deploy" ? await manager.deploy(artifact!, config, signal)
        : action === "rollback" ? await manager.rollback(config, signal) : await manager.status(config, signal);
    } else {
      if (usesSupabase(this.o.projectDir)) throw new Error("Use the Vercel target for this Supabase application; the SSH adapter manages local Postgres/storage.");
      const manager = new DeploymentManager(common);
      result = action === "deploy" ? await manager.deploy(artifact!, target, signal)
        : action === "rollback" ? await manager.rollback(target, signal) : await manager.status(target, signal);
    }
    if (!result) return { message: "No deployment recorded." };
    const summary = { stage: result.stage, revision: result.revision, url: "deploymentUrl" in result ? result.url ?? result.deploymentUrl : result.url, healthy: result.healthy };
    this.lastDeployment = { target: JSON.stringify(target), stage: summary.stage, url: summary.url };
    this.o.onDeployment?.(summary);
    return summary;
  }

  // Prefer the locally connected Vercel project without putting its token in project configuration.
  private target(): (DeployConfig & { provider?: "ssh" }) | VercelDeployConfig {
    const saved = this.secrets.read();
    if (saved.vercel) {
      const { projectId, teamId, productionUrl } = saved.vercel;
      return { provider: "vercel", projectId, teamId, productionUrl };
    }
    const legacy = readJson<(DeployConfig & { provider?: "ssh" }) | VercelDeployConfig>(join(this.o.projectDir, ".builder", "deploy.json"));
    if (!legacy || legacy.provider === "vercel" && saved.disabled?.includes("vercel")) throw new Error("Deployment is unconfigured. Open Connections to configure Vercel.");
    return legacy;
  }
}
