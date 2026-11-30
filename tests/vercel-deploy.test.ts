import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { captureSource } from "../src/preview/source.ts";
import { VercelDeploymentManager, validateVercelConfig, type VercelDeployConfig, type VercelDeploymentRecord } from "../src/deploy/vercel.ts";
import type { DeployArtifact } from "../src/deploy/types.ts";
import { projectDir } from "./fakes.ts";

const TOKEN = "host-only-private-vercel-token";
const config: VercelDeployConfig = { provider: "vercel", projectId: "prj_demo", teamId: "team_demo", productionUrl: "https://demo.example.com", supabaseUrl: "https://demo.supabase.co" };
afterEach(() => vi.unstubAllEnvs());

// Model Vercel REST behavior without making requests or publishing a deployment.
function setup(backend: "supabase" | "external" = "supabase", localToken = false) {
  vi.stubEnv("VERCEL_TOKEN", TOKEN);
  const project = projectDir();
  const sourceDir = join(project, "frozen");
  mkdirSync(sourceDir);
  writeFileSync(join(sourceDir, "package.json"), JSON.stringify({ name: "app", dependencies: { "@supabase/ssr": "0.8.0" } }));
  writeFileSync(join(sourceDir, "package-lock.json"), '{"lockfileVersion":3}');
  writeFileSync(join(sourceDir, "page.tsx"), "verified source");
  const artifact: DeployArtifact = { id: "abcdef0123456789abcdef01", revision: captureSource(sourceDir).revision, sourceDir,
    schemaHash: "a".repeat(64), specHash: "b".repeat(64), verifiedAt: new Date().toISOString() };
  const records = new Map<string, VercelDeploymentRecord>();
  const deployments = new Map<string, Record<string, unknown>>();
  const state = {
    autoAssign: false, current: undefined as string | undefined, lastAlias: undefined as Record<string, unknown> | undefined,
    create: "ok" as "ok" | "lost" | "not-accepted" | "invalid" | "unauthorized", pending: false, failedBuild: false,
    productionSmokeFailure: false, smokeFailure: false, smokeRedirect: false, rollbackLost: false, environmentUrl: "https://demo.supabase.co",
    environmentKey: "sb_publishable_test_demo", keyType: "plain", count: 0,
  };
  const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname !== "api.vercel.com") {
      expect(init?.headers).toBeUndefined();
      if (state.smokeRedirect) return new Response(null, { status: 302, headers: { location: "https://accounts.vercel.com/login" } });
      return new Response("app", { status: state.smokeFailure || (state.productionSmokeFailure && url.hostname === "demo.example.com") ? 500 : 200 });
    }
    expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    expect(url.searchParams.get("teamId")).toBe("team_demo");
    expect(init?.redirect).toBe("manual");
    if (url.pathname === "/v9/projects/prj_demo") return reply({ id: "prj_demo", name: "demo", autoAssignCustomDomains: state.autoAssign,
      targets: state.current ? { production: { id: state.current } } : {}, lastAliasRequest: state.lastAlias });
    if (url.pathname === "/v10/projects/prj_demo/env") {
      expect(url.searchParams.get("decrypt")).toBe("false");
      return reply({ envs: [
        { key: "NEXT_PUBLIC_SUPABASE_URL", type: "plain", value: state.environmentUrl, target: ["production"] },
        { key: "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", type: state.keyType, value: state.environmentKey, target: ["production"] },
        { key: "INTERNAL_ADMIN", type: "encrypted", value: "private-encrypted-provider-data", target: ["production"] },
      ] });
    }
    if (url.pathname === "/v2/files") return new Response(null, { status: 200 });
    if (url.pathname === "/v13/deployments" && init?.method === "POST") {
      if (state.create === "unauthorized") return reply({ error: TOKEN }, 401);
      if (state.create === "not-accepted") throw new Error(TOKEN);
      const body = JSON.parse(init.body as string);
      const id = `dpl_${++state.count}`;
      const deployment = { id, url: `demo-${state.count}.vercel.app`, readyState: "READY", projectId: "prj_demo", meta: body.meta };
      deployments.set(id, deployment);
      if (state.create === "lost") throw new Error(TOKEN);
      return reply(state.create === "invalid" ? {} : deployment);
    }
    if (url.pathname === "/v7/deployments") return reply({ deployments: [...deployments.values()] });
    if (url.pathname.startsWith("/v13/deployments/")) {
      const deployment = deployments.get(url.pathname.split("/").at(-1)!)!;
      return reply({ ...deployment, readyState: state.failedBuild ? "ERROR" : state.pending ? "BUILDING" : "READY" });
    }
    if (url.pathname.includes("/promote/") || url.pathname.includes("/rollback/")) {
      const id = url.pathname.split("/").at(-1)!;
      const type = url.pathname.includes("/rollback/") ? "rollback" : "promote";
      state.current = id;
      state.lastAlias = { toDeploymentId: id, jobStatus: "succeeded", type };
      if (type === "rollback" && state.rollbackLost) { state.rollbackLost = false; throw new Error(TOKEN); }
      return reply({}, 201);
    }
    throw new Error(`Unexpected request ${url.pathname}`);
  });
  const authorize = vi.fn();
  const manager = new VercelDeploymentManager({ projectDir: project, backend, storage: "none", fetch, authorize,
    token: localToken ? () => TOKEN : undefined,
    wait: async () => {}, pollAttempts: 1, journal: {
      get: (key) => records.has(key) ? structuredClone(records.get(key)) : undefined,
      put: (key, record) => { records.set(key, structuredClone(record)); },
    } });
  const creates = () => fetch.mock.calls.filter(([input, init]) => new URL(String(input)).pathname === "/v13/deployments" && init?.method === "POST");
  const promotions = () => fetch.mock.calls.filter(([input]) => new URL(String(input)).pathname.includes("/promote/"));
  return { manager, project, artifact, state, fetch, records, deployments, authorize, creates, promotions };
}

describe("Vercel staged deployment", () => {
  it("uses a host connection token without putting it in the process environment or release source", async () => {
    const v = setup("external", true);
    vi.stubEnv("VERCEL_TOKEN", "");
    await expect(v.manager.deploy(v.artifact, config)).resolves.toMatchObject({ stage: "deployed" });
    expect(process.env.VERCEL_TOKEN).toBe("");
    expect(JSON.stringify([...v.records.values()])).not.toContain(TOKEN);
    expect(JSON.stringify(v.creates()[0]![1]?.body)).not.toContain(TOKEN);
  });
  it("deploys a verified stateless app without a Supabase dependency or credentials", async () => {
    const v = setup("external");
    writeFileSync(join(v.artifact.sourceDir, "package.json"), '{"name":"app","dependencies":{"next":"16.4.6"}}');
    v.artifact.revision = captureSource(v.artifact.sourceDir).revision;
    v.state.environmentKey = "";
    await expect(v.manager.deploy(v.artifact, { ...config, supabaseUrl: undefined })).resolves.toMatchObject({ stage: "deployed" });
    expect(v.fetch.mock.calls.some(([input]) => new URL(String(input)).pathname.includes("/env"))).toBe(false);
    expect(v.promotions()).toHaveLength(1);
  });
  it("uploads hashed frozen files, stages production settings, smoke-checks before promotion, and excludes credentials", async () => {
    const v = setup();
    const result = await v.manager.deploy(v.artifact, config);
    expect(result).toMatchObject({ stage: "deployed", deploymentId: "dpl_1", url: config.productionUrl });
    const create = JSON.parse(v.creates()[0]![1]!.body as string);
    expect(create).toMatchObject({ project: "prj_demo", target: "production", meta: { harnessArtifact: v.artifact.id, harnessRevision: v.artifact.revision } });
    expect(create.projectSettings.installCommand).toContain("npm ci --include=dev --ignore-scripts");
    expect(create.files.every((file: { sha: string; size: number }) => /^[a-f0-9]{40}$/.test(file.sha) && file.size > 0)).toBe(true);
    const calls = v.fetch.mock.calls.map(([input]) => String(input));
    expect(calls.findIndex((url) => url === "https://demo-1.vercel.app")).toBeLessThan(calls.findIndex((url) => url.includes("/promote/dpl_1")));
    expect(JSON.stringify([...v.records.values()])).not.toContain(TOKEN);
    expect(JSON.stringify([...v.records.values()])).not.toContain("private-encrypted-provider-data");
  });

  it("does not create or promote a completed artifact twice", async () => {
    const v = setup();
    await v.manager.deploy(v.artifact, config);
    await v.manager.deploy(v.artifact, config);
    expect(v.creates()).toHaveLength(1);
    expect(v.promotions()).toHaveLength(1);
  });

  it("fails before any mutation when automatic production domain assignment is enabled", async () => {
    const v = setup();
    v.state.autoAssign = true;
    await expect(v.manager.deploy(v.artifact, config)).rejects.toThrow("Disable automatic");
    expect(v.fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("verifies the configured production Supabase destination without decrypting provider secrets", async () => {
    const v = setup();
    v.state.environmentUrl = "https://another.supabase.co";
    await expect(v.manager.deploy(v.artifact, config)).rejects.toThrow("does not match");
    expect(v.creates()).toHaveLength(0);
  });

  it("requires a host token without making unauthenticated requests", async () => {
    const v = setup();
    vi.stubEnv("VERCEL_TOKEN", "");
    await expect(v.manager.deploy(v.artifact, config)).rejects.toThrow("VERCEL_TOKEN");
    expect(v.fetch).not.toHaveBeenCalled();
  });

  it("rejects server-only keys accidentally assigned to a public production variable", async () => {
    for (const value of ["sb_secret_private", `header.${Buffer.from('{"role":"service_role"}').toString("base64url")}.signature`]) {
      const v = setup();
      v.state.environmentKey = value;
      await expect(v.manager.deploy(v.artifact, config)).rejects.toThrow(/publishable|service-role/);
      expect(v.creates()).toHaveLength(0);
      expect(JSON.stringify([...v.records.values()])).not.toContain(value);
    }
    const encrypted = setup();
    encrypted.state.keyType = "encrypted";
    await expect(encrypted.manager.deploy(encrypted.artifact, config)).rejects.toThrow("plain publishable");
  });

  it.each(["lost", "invalid"] as const)("reconciles a %s creation response by metadata without repeating creation", async (mode) => {
    const v = setup();
    v.state.create = mode;
    await expect(v.manager.deploy(v.artifact, config)).rejects.toThrow();
    expect([...v.records.values()][0]?.stage).toBe("creating");
    v.state.create = "ok";
    expect(await v.manager.deploy(v.artifact, config)).toMatchObject({ stage: "deployed", deploymentId: "dpl_1" });
    expect(v.creates()).toHaveLength(1);
  });

  it("fails closed when an ambiguous creation cannot be reconciled", async () => {
    const v = setup();
    v.state.create = "not-accepted";
    await expect(v.manager.deploy(v.artifact, config)).rejects.toThrow();
    v.state.create = "ok";
    await expect(v.manager.deploy(v.artifact, config)).rejects.toThrow("Ambiguous");
    expect(v.creates()).toHaveLength(1);
  });

  it("allows safe retry after a confirmed API rejection without leaking its body", async () => {
    const v = setup();
    v.state.create = "unauthorized";
    await expect(v.manager.deploy(v.artifact, config)).rejects.toThrow("HTTP 401");
    expect(JSON.stringify([...v.records.values()])).not.toContain(TOKEN);
    expect([...v.records.values()][0]?.stage).toBe("uploaded");
    v.state.create = "ok";
    await expect(v.manager.deploy(v.artifact, config)).resolves.toMatchObject({ stage: "deployed" });
  });

  it("persists the deployment ID before waiting and resumes pending builds", async () => {
    const v = setup();
    v.state.pending = true;
    await expect(v.manager.deploy(v.artifact, config)).rejects.toThrow("still pending");
    expect([...v.records.values()][0]).toMatchObject({ stage: "building", deploymentId: "dpl_1" });
    v.state.pending = false;
    await expect(v.manager.deploy(v.artifact, config)).resolves.toMatchObject({ stage: "deployed" });
    expect(v.creates()).toHaveLength(1);
  });

  it("does not promote a candidate that fails smoke or redirects to external protection", async () => {
    for (const protectedRedirect of [false, true]) {
      const v = setup();
      v.state.smokeFailure = !protectedRedirect;
      v.state.smokeRedirect = protectedRedirect;
      await expect(v.manager.deploy(v.artifact, config)).rejects.toThrow(/Candidate/);
      expect(v.promotions()).toHaveLength(0);
      expect([...v.records.keys()].some((key) => key.endsWith(":current"))).toBe(false);
    }
  });

  it("blocks unknown production state and schema drift unless the operator acknowledged the exact schema hash", async () => {
    const v = setup();
    await v.manager.deploy(v.artifact, config);
    const next = { ...v.artifact, id: "abcdef0123456789abcdef02", schemaHash: "c".repeat(64) };
    const count = v.fetch.mock.calls.length;
    await expect(v.manager.deploy(next, config)).rejects.toThrow("operator-reviewed");
    expect(v.fetch).toHaveBeenCalledTimes(count);
    await expect(v.manager.deploy(next, { ...config, reviewedSchemaHash: next.schemaHash })).resolves.toMatchObject({ stage: "deployed" });
    v.state.current = "dpl_outside";
    await expect(v.manager.deploy({ ...next, id: "abcdef0123456789abcdef03" }, { ...config, reviewedSchemaHash: next.schemaHash })).rejects.toThrow("not the journaled");
  });

  it("keeps rollback available after promotion succeeds but the public-domain smoke check fails", async () => {
    const v = setup();
    await v.manager.deploy(v.artifact, config);
    v.state.productionSmokeFailure = true;
    await expect(v.manager.deploy({ ...v.artifact, id: "abcdef0123456789abcdef02" }, config)).rejects.toThrow();
    expect(v.state.current).toBe("dpl_2");
    expect(await v.manager.status(config)).toMatchObject({ deploymentId: "dpl_2", healthy: false });
    v.state.productionSmokeFailure = false;
    expect(await v.manager.rollback(config)).toMatchObject({ deploymentId: "dpl_1", stage: "deployed" });
  });

  it("rolls back a same-schema deployment and reconciles a lost rollback response", async () => {
    const v = setup();
    await v.manager.deploy(v.artifact, config);
    await v.manager.deploy({ ...v.artifact, id: "abcdef0123456789abcdef02" }, config);
    v.state.rollbackLost = true;
    await expect(v.manager.rollback(config)).rejects.toThrow();
    expect(await v.manager.rollback(config)).toMatchObject({ deploymentId: "dpl_1", stage: "deployed" });
    expect(v.fetch.mock.calls.filter(([input]) => String(input).includes("/rollback/"))).toHaveLength(1);
    expect(v.creates()).toHaveLength(2);
  });

  it("reports externally changed production as unhealthy", async () => {
    const v = setup();
    await v.manager.deploy(v.artifact, config);
    expect(await v.manager.status(config)).toMatchObject({ healthy: true });
    v.state.current = "dpl_outside";
    expect(await v.manager.status(config)).toMatchObject({ healthy: false });
  });

  it("rejects local disk recipes, secret files, and mutated frozen source before API calls", async () => {
    const v = setup();
    mkdirSync(join(v.artifact.sourceDir, "src", "lib"), { recursive: true });
    writeFileSync(join(v.artifact.sourceDir, "src", "lib", "storage.ts"), "import {open} from 'node:fs';");
    const revision = captureSource(v.artifact.sourceDir).revision;
    await expect(v.manager.deploy({ ...v.artifact, revision }, config)).rejects.toThrow("local upload storage");
    writeFileSync(join(v.artifact.sourceDir, ".env.production"), "secret");
    await expect(v.manager.deploy(v.artifact, config)).rejects.toThrow("credentials");
    expect(v.fetch).not.toHaveBeenCalled();
  });

  it("honors cancellation and ownership before mutations", async () => {
    const v = setup();
    const controller = new AbortController();
    controller.abort();
    await expect(v.manager.deploy(v.artifact, config, controller.signal)).rejects.toThrow();
    expect(v.fetch).not.toHaveBeenCalled();
    v.authorize.mockImplementation(() => { throw new Error("Lease lost"); });
    await expect(v.manager.deploy(v.artifact, config)).rejects.toThrow("Lease lost");
    expect(v.fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });
});

describe("Vercel configuration validation", () => {
  it.each([
    { projectId: "project/../../secrets" }, { teamId: "team-x?token=secret" },
    { productionUrl: "http://localhost:3000" }, { productionUrl: "https://user:password@example.com" },
    { productionUrl: "https://example.com/path" }, { supabaseUrl: "https://127.0.0.1" },
  ])("rejects unsafe configuration %j", (change) => {
    expect(() => validateVercelConfig({ ...config, ...change })).toThrow();
  });
});
