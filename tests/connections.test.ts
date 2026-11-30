import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionStore, ENVIRONMENTS } from "../src/connections/store.ts";
import { ProjectConnections } from "../src/connections/service.ts";
import { readSupabaseConfig, resetSupabaseTest, testResetSql, writeSupabaseRuntime } from "../src/backend/supabase.ts";
import { createProject } from "../src/sandbox/project.ts";
import { RunStore } from "../src/runs/store.ts";
import { freezeVerifiedArtifact } from "../src/runs/artifacts.ts";
import { captureSource } from "../src/preview/source.ts";
import { createToolRuntime } from "../src/tools/runtime.ts";
import { bindConnectionTools } from "../src/tools/connections.ts";
import { spec } from "./helpers.ts";
import { fakeAgents, fakeChecks, fakeTests, fakeUI, projectDir } from "./fakes.ts";
import { VercelDeploymentManager } from "../src/deploy/vercel.ts";
import { handleMessage } from "../src/pipeline.ts";
import { loadState } from "../src/state.ts";

const closers: (() => void)[] = [];
afterEach(() => { for (const close of closers.splice(0)) close(); vi.restoreAllMocks(); });

// Keep fixture credentials and project state separate just like the production host boundary.
function setup() {
  const p = createProject("connections", projectDir());
  const root = join(projectDir(), "private-connections");
  const secrets = new ConnectionStore(p.dir, root);
  const runs = new RunStore(p.dir);
  const lease = runs.acquire("test-owner", 60000);
  closers.push(() => runs.close());
  const authorize = vi.fn(() => runs.assertLease(lease));
  const confirm = vi.fn(async (_text: string, _signal?: AbortSignal) => true);
  const request = vi.fn<typeof fetch>(async () => new Response("{}"));
  const service = new ProjectConnections({ projectDir: p.dir, runs, lease: () => lease, authorize, confirm, secrets, fetch: request });
  const saveVercel = (token = "vercel-private-test-token") => service.save("vercel", { projectId: "prj_test", teamId: "team_test", token, productionUrl: "https://app.example.com" });
  const saveSupabase = () => {
    for (const environment of ENVIRONMENTS) service.save("supabase", { environment, url: `https://${environment}-test.supabase.co`,
      publishableKey: `sb_publishable_${environment}`, ...(environment === "test" ? { testAdminKey: "sb_secret_disposable_test" } : {}) });
    mkdirSync(join(p.appDir, "supabase"));
    writeFileSync(join(p.appDir, "supabase", "schema.sql"), "CREATE TABLE public.items(id uuid PRIMARY KEY);");
  };
  const verified = () => {
    const approved = spec([], { backendRequirements: { dataModel: "none", transactions: false, uploads: false, realtime: false, backgroundJobs: false, services: [] } });
    const results = [{ id: "D1", status: "pass" as const, evidence: "browser proof" }];
    writeFileSync(join(p.appDir, "package-lock.json"), '{"lockfileVersion":3}');
    runs.setValue("spec", approved, lease);
    const state = { ...loadState(p.dir), stage: "verify" as const, specVersion: 1, results };
    runs.setValue("state", state, lease);
    const artifact = freezeVerifiedArtifact(p.dir, runs, lease, captureSource(p.appDir).revision, approved, results);
    runs.setValue("state", { ...state, stage: "done" }, lease);
    return artifact;
  };
  return { ...p, root, secrets, runs, lease, authorize, confirm, request, service, saveVercel, saveSupabase, verified };
}

describe("local project connections", () => {
  it("stores credentials privately outside the app and returns safe metadata only", () => {
    const p = setup(); p.saveVercel(); p.saveSupabase();
    const files = readdirSync(p.root);
    expect(statSync(p.root).mode & 0o777).toBe(0o700);
    expect(statSync(join(p.root, files[0]!)).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(p.service.list())).not.toMatch(/vercel-private|sb_secret|sb_publishable/);
    expect(existsSync(join(p.dir, ".builder", "supabase.json"))).toBe(false);
    expect(existsSync(join(p.dir, ".builder", "deploy.json"))).toBe(false);
    expect(p.service.deploymentMetadata()).toMatchObject({ configured: true, provider: "vercel" });
    expect(p.request).not.toHaveBeenCalled();
  });

  it("keeps credentials only for the same saved target and prevents shared Supabase environments", () => {
    const p = setup(); p.saveVercel();
    p.service.save("vercel", { projectId: "prj_test", teamId: "team_test", token: "" });
    expect(p.secrets.read().vercel?.token).toBe("vercel-private-test-token");
    expect(() => p.service.save("vercel", { projectId: "prj_changed", teamId: "team_test", token: "" })).toThrow("required credential");
    p.saveSupabase();
    expect(() => p.service.save("supabase", { environment: "test", url: "https://development-test.supabase.co", publishableKey: "sb_publishable_test" })).toThrow("distinct");
    expect(() => p.service.save("supabase", { environment: "development", url: "http://127.0.0.1", publishableKey: "sb_publishable_test" })).toThrow("hosted Supabase");
    expect(() => p.service.save("supabase", { environment: "development", url: "https://development-test.supabase.co", publishableKey: "sb_secret_bad" })).toThrow("service-role");
  });

  it("shares development with production host-side without copying test credentials or schema approvals", () => {
    const p = setup(); p.saveSupabase();
    p.service.save("supabase", { environment: "development", url: "https://development-test.supabase.co", publishableKey: "sb_publishable_development", managementToken: "sbp_local_fixture" });
    p.service.shareProduction();
    const saved = p.secrets.read().supabase!;
    expect(saved.targets.production).toMatchObject({ url: saved.targets.development!.url, managementToken: "sbp_local_fixture", schemaHash: "0".repeat(64) });
    expect(saved.targets.test!.url).not.toBe(saved.targets.production!.url);
    expect(() => readSupabaseConfig(p.dir, p.secrets)).not.toThrow();
    expect(() => p.service.save("supabase", { environment: "production", url: saved.targets.test!.url, publishableKey: "sb_publishable_invalid_target" })).toThrow("distinct");
    expect(JSON.stringify(p.service.list())).not.toContain("sbp_local_fixture");
    expect(p.request).not.toHaveBeenCalled();
  });

  it("never follows a redirect or echoes provider bodies and transport errors", async () => {
    const p = setup(); p.saveVercel();
    p.request.mockResolvedValueOnce(new Response("vercel-private-test-token", { status: 401 }));
    await expect(p.service.validate("vercel")).rejects.toThrow("HTTP 401");
    expect(p.request.mock.calls[0]![1]).toMatchObject({ redirect: "error", headers: { Authorization: "Bearer vercel-private-test-token" } });
    p.request.mockRejectedValueOnce(new Error("vercel-private-test-token"));
    await expect(p.service.validate("vercel")).rejects.toThrow("Check network");
    await expect(p.service.validate("supabase", "production")).rejects.toThrow("Save this Supabase");
  });

  it("checks the returned Vercel project identity and reports staging prerequisites", async () => {
    const p = setup(); p.saveVercel();
    p.request.mockResolvedValueOnce(Response.json({ id: "prj_wrong" }));
    await expect(p.service.validate("vercel")).rejects.toThrow("different Vercel project");
    p.request.mockResolvedValueOnce(Response.json({ id: "prj_test", autoAssignCustomDomains: true, private: "vercel-private-test-token" }));
    const result = await p.service.validate("vercel");
    expect(result.message).toContain("Disable automatic");
    expect(JSON.stringify(result)).not.toContain("vercel-private");
  });

  it("returns only schema names/types and never provider comments, defaults or rows", async () => {
    const p = setup(); p.saveSupabase();
    p.request.mockResolvedValueOnce(Response.json({ definitions: { items: { description: "private comment", properties: {
      title: { type: "string", default: "secret default", description: "secret description" },
    } } }, rows: [{ secret: "not schema" }] }));
    const result = await p.service.inspectSchema("test");
    expect(result.tables).toEqual([{ name: "items", columns: [{ name: "title", type: "string", format: undefined }] }]);
    expect(JSON.stringify(result)).not.toMatch(/secret|private comment|sb_publishable/);
    expect(p.request.mock.calls[0]![1]?.headers).toMatchObject({ apikey: "sb_publishable_test", Accept: "application/openapi+json" });
  });

  it("binds schema acknowledgement to SQL and connection revision", () => {
    const p = setup(); p.saveSupabase();
    const plan = p.service.schema("test");
    expect(plan.testHelper).toContain("harness_verify_test");
    expect(p.service.schema("production").testHelper).toBeUndefined();
    expect(() => p.service.acknowledge("test", "wrong", plan.connectionRevision)).toThrow("changed");
    p.saveVercel();
    expect(() => p.service.acknowledge("test", plan.schemaHash, plan.connectionRevision)).toThrow("changed");
    const current = p.service.schema("test");
    p.service.acknowledge("test", current.schemaHash, current.connectionRevision);
    expect(p.service.list().supabase.environments.find((e) => e.environment === "test")?.schemaApplied).toBe(true);
  });

  it("supplies public runtime values and resolves the administrative key only in guarded host reset code", async () => {
    const p = setup(); p.saveSupabase();
    for (const environment of ENVIRONMENTS) {
      const plan = p.service.schema(environment);
      p.service.acknowledge(environment, plan.schemaHash, plan.connectionRevision);
    }
    expect(readSupabaseConfig(p.dir, p.secrets).test.serviceRoleKeyEnv).toBe("HARNESS_CONNECTION_SUPABASE_TEST");
    writeSupabaseRuntime(p.dir, p.secrets);
    expect(readFileSync(join(p.dir, ".builder", "runtime", "development.env"), "utf8")).toContain("sb_publishable_development");
    expect(readFileSync(join(p.dir, ".builder", "runtime", "test.env"), "utf8")).not.toContain("sb_secret_disposable_test");
    await resetSupabaseTest(p.dir, p.request, p.secrets);
    expect(p.request.mock.calls.map(([url]) => String(url))).toEqual([
      "https://test-test.supabase.co/rest/v1/rpc/harness_verify_test", "https://test-test.supabase.co/rest/v1/rpc/harness_reset_test",
    ]);
    expect(p.request.mock.calls[0]![1]?.headers).toMatchObject({ apikey: "sb_secret_disposable_test" });
  });

  it("prepares missing test SQL through explicit approval and skips an already-ready development target", async () => {
    const p = setup(); p.saveSupabase();
    p.runs.setValue("spec", spec([], { backendRequirements: { provider: "supabase", dataModel: "relational", transactions: false, uploads: false, realtime: false, backgroundJobs: false, services: [] } }), p.lease);
    const development = p.service.schema("development");
    p.service.acknowledge("development", development.schemaHash, development.connectionRevision);
    await p.service.prepareEnvironment("development");
    expect(p.confirm).not.toHaveBeenCalled();
    p.service.save("supabase", { environment: "test", url: "https://test-test.supabase.co", managementToken: "sbp_test_preflight" });
    await p.service.prepareEnvironment("test");
    expect(p.confirm).toHaveBeenCalledOnce();
    expect(p.request.mock.calls[0]![0]).toBe("https://api.supabase.com/v1/projects/test-test/database/migrations");
    expect(p.service.list().supabase.environments.find(e => e.environment === "test")!.schemaApplied).toBe(true);
  });

  it("does not prepare test schema when approval is declined and ignores non-Supabase apps", async () => {
    const p = setup();
    await p.service.prepareEnvironment("test");
    expect(p.request).not.toHaveBeenCalled();
    p.saveSupabase();
    p.runs.setValue("spec", spec([], { backendRequirements: { provider: "supabase", dataModel: "relational", transactions: false, uploads: false, realtime: false, backgroundJobs: false, services: [] } }), p.lease);
    p.service.save("supabase", { environment: "test", url: "https://test-test.supabase.co", managementToken: "sbp_test_preflight" });
    p.confirm.mockResolvedValueOnce(false);
    await expect(p.service.prepareEnvironment("test")).rejects.toThrow("Approval was declined");
    expect(p.request).not.toHaveBeenCalled();
    expect(p.service.list().supabase.environments.find(e => e.environment === "test")!.schemaApplied).toBe(false);
  });

  it.each([true, false])("reviews an outdated test helper even with current application schema (approved=%s)", async approved => {
    const p = setup(); p.saveSupabase();
    p.runs.setValue("spec", spec([], { backendRequirements: { provider: "supabase", dataModel: "relational", transactions: false, uploads: false, realtime: false, backgroundJobs: false, services: [] } }), p.lease);
    p.service.save("supabase", { environment: "test", url: "https://test-test.supabase.co", managementToken: "sbp_test_helper_fixture" });
    await p.service.prepareEnvironment("test");
    const saved = p.secrets.read().supabase!;
    const digest = (value: string) => createHash("sha256").update(value).digest("hex");
    const key = "supabase:migrations:" + digest(saved.targets.test!.url);
    const oldHelper = testResetSql(saved.resetNonce).replace("auth.users CONTINUE IDENTITY", "auth.users RESTART IDENTITY");
    p.runs.putEffect(key, { ...p.runs.getEffect<object>(key), helperHash: digest(oldHelper) }, p.lease);
    expect(p.service.list().supabase.environments.find(e => e.environment === "test")!.schemaApplied).toBe(true);
    p.confirm.mockResolvedValueOnce(approved);
    if (approved) {
      await p.service.prepareEnvironment("test");
      const sql = JSON.parse(p.request.mock.calls[1]![1]!.body as string).query;
      expect(sql).toContain("auth.users CONTINUE IDENTITY CASCADE");
      expect(sql).not.toContain("CREATE TABLE public.items");
      expect(sql).not.toContain("auth.users RESTART IDENTITY");
      await p.service.prepareEnvironment("test");
      expect(p.request).toHaveBeenCalledTimes(2);
    } else {
      await expect(p.service.prepareEnvironment("test")).rejects.toThrow("Approval was declined");
      expect(p.request).toHaveBeenCalledOnce();
    }
    expect(p.confirm).toHaveBeenCalledTimes(2);
  });

  it("disconnects without deleting project files and does not silently fall back to legacy credentials", () => {
    const p = setup(); p.saveVercel(); p.saveSupabase();
    writeFileSync(join(p.dir, ".builder", "deploy.json"), '{"provider":"vercel","projectId":"prj_legacy"}');
    p.service.remove("vercel"); p.service.remove("supabase");
    expect(p.secrets.read().vercel).toBeUndefined();
    expect(p.secrets.read().supabase).toBeUndefined();
    expect(p.service.deploymentMetadata().configured).toBe(false);
    expect(() => readSupabaseConfig(p.dir, p.secrets)).toThrow("disconnected");
    expect(existsSync(join(p.appDir, "supabase", "schema.sql"))).toBe(true);
  });

  it("rejects symlink storage files instead of reading another resource", () => {
    const p = setup(); p.saveVercel();
    const path = join(p.root, readdirSync(p.root)[0]!);
    rmSync(path); symlinkSync(join(p.appDir, "package.json"), path);
    expect(() => p.secrets.read()).toThrow("Invalid connection storage");
  });
});

describe("host deployment tools", () => {
  it("deploys from a planning session without editing the app or bypassing artifact checks", async () => {
    const p = setup(); p.saveVercel(); const artifact = p.verified();
    const deploy = vi.spyOn(VercelDeploymentManager.prototype, "deploy").mockResolvedValue({ ...artifact, stage: "deployed", deploymentUrl: "https://candidate.vercel.app" } as never);
    const agents = fakeAgents([spec()]);
    agents.agents.spec = async () => {
      expect(loadState(p.dir).stage).toBe("spec");
      const result = await p.service.deployment("deploy", true);
      return { reply: JSON.stringify(result) };
    };
    await handleMessage({ dir: p.dir, agents: agents.agents, ui: fakeUI().ui, tests: fakeTests(), checks: fakeChecks().checks }, "Deploy my app");
    expect(deploy).toHaveBeenCalledOnce();
    expect(agents.builds()).toBe(0);
    expect(loadState(p.dir)).toMatchObject({ stage: "done", specVersion: 1 });
    expect(p.confirm.mock.calls[0]?.[0]).toContain("prj_test");
  });

  it("requires verified source and explicit confirmation before invoking the existing adapter", async () => {
    const p = setup(); p.saveVercel();
    const deploy = vi.spyOn(VercelDeploymentManager.prototype, "deploy").mockResolvedValue({ stage: "deployed", revision: "verified", deploymentUrl: "https://candidate.vercel.app" } as never);
    await expect(p.service.deployment("deploy", true)).rejects.toThrow();
    expect(p.confirm).not.toHaveBeenCalled();
    p.verified(); p.confirm.mockResolvedValueOnce(false);
    await expect(p.service.deployment("deploy", true)).resolves.toEqual({ cancelled: true });
    expect(deploy).not.toHaveBeenCalled();
    await expect(p.service.deployment("deploy", true)).resolves.toMatchObject({ stage: "deployed", url: "https://candidate.vercel.app" });
    expect(deploy).toHaveBeenCalledOnce();
    expect(p.confirm.mock.calls.at(-1)?.[0]).not.toContain("vercel-private");
  });

  it("rejects credential changes while a deployment confirmation is pending", async () => {
    const p = setup(); p.saveVercel(); p.verified();
    p.confirm.mockImplementationOnce(async () => { p.saveVercel("changed-private-token"); return true; });
    const deploy = vi.spyOn(VercelDeploymentManager.prototype, "deploy");
    await expect(p.service.deployment("deploy", true)).rejects.toThrow("settings changed");
    expect(deploy).not.toHaveBeenCalled();
  });

  it("does not deploy after the tool's cancellation signal expires during confirmation", async () => {
    const p = setup(); p.saveVercel(); p.verified();
    const controller = new AbortController();
    p.confirm.mockImplementationOnce(async () => { controller.abort(new Error("cancelled")); return true; });
    const deploy = vi.spyOn(VercelDeploymentManager.prototype, "deploy");
    await expect(p.service.deployment("deploy", true, controller.signal)).rejects.toThrow("cancelled");
    expect(deploy).not.toHaveBeenCalled();
  });

  it("enforces role grants and rejects credential arguments through the tool registry", async () => {
    const p = setup(); p.saveVercel();
    const unbind = bindConnectionTools(p.dir, p.service); closers.push(unbind);
    const runtime = createToolRuntime({ scope: { role: "verifier", project: p.dir, run: "test", resource: p.dir, environment: "test" },
      access: { root: p.dir }, tools: [], initialTools: [], onActiveTools: () => {} });
    runtime.registry.grant(["connections.inspect"]);
    expect(() => runtime.registry.grant(["deployment.manage"])).toThrow("not permitted");
    const list = runtime.definitions.find((tool) => tool.name === "connections_list")!;
    await expect(list.execute("id", { token: "should-not-be-accepted" }, undefined, undefined, {} as never)).rejects.toThrow();
    const result = await list.execute("id", {}, undefined, undefined, {} as never);
    expect(JSON.stringify(result)).not.toContain("vercel-private");
    const validate = runtime.definitions.find((tool) => tool.name === "connections_validate")!;
    await expect(validate.execute("id", { provider: "supabase", environment: "production" }, undefined, undefined, {} as never)).rejects.toThrow("test environment");
  });
});
