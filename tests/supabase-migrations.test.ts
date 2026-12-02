import { mkdirSync, writeFileSync, unlinkSync, symlinkSync, renameSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectConnections } from "../src/connections/service.ts";
import { ConnectionStore } from "../src/connections/store.ts";
import type { SqlReview } from "../src/connections/migrations.ts";
import { RunStore } from "../src/runs/store.ts";
import { createProject } from "../src/sandbox/project.ts";
import { projectDir, fakeAgents, fakeChecks, fakeTests, fakeUI } from "./fakes.ts";
import { spec } from "./helpers.ts";
import { handleMessage } from "../src/pipeline.ts";
import { loadState } from "../src/state.ts";
import { InteractionBroker } from "../src/review/interactions.ts";
import { bindConnectionTools } from "../src/tools/connections.ts";
import { createToolRuntime } from "../src/tools/runtime.ts";
import { startReviewServer } from "../src/review/server.ts";
import type { ReviewSnapshot, ReviewStore } from "../src/review/activity.ts";

const closers: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });

// Use isolated local credentials and actual services with no cloud calls.
function setup() {
  const p = createProject("migration", projectDir());
  const runs = new RunStore(p.dir);
  const lease = runs.acquire("migration-test", 60000);
  closers.push(() => runs.close());
  const secrets = new ConnectionStore(p.dir, join(projectDir(), "private"));
  const request = vi.fn<typeof fetch>(async () => Response.json({}));
  const confirm = vi.fn(async (_text: string, _signal?: AbortSignal, _review?: SqlReview) => true);
  const service = new ProjectConnections({ projectDir: p.dir, secrets, runs, fetch: request, confirm, lease: () => lease, authorize: () => runs.assertLease(lease) });
  const save = (environment = "development", extra = {}) => service.save("supabase", { environment, url: `https://${environment}-migration.supabase.co`, publishableKey: "sb_publishable_test", managementToken: "sbp_private-migration-token", ...extra });
  save();
  const root = join(p.appDir, "supabase");
  mkdirSync(root);
  const sql = "CREATE TABLE public.notes(id uuid PRIMARY KEY, title text);";
  const first = join(root, "001_notes.sql");
  writeFileSync(first, sql);
  return { ...p, root, first, sql, runs, lease, secrets, request, confirm, service, save };
}

describe("approved Supabase migrations", () => {
  it("reviews the complete SQL and explicit destination, applies with a host token, and acknowledges success", async () => {
    const p = setup();
    const result = await p.service.applyMigration("development");
    expect(result).toMatchObject({ environment: "development", applied: true, files: ["001_notes.sql"] });
    expect(p.confirm.mock.calls[0]![2]).toMatchObject({ target: "https://development-migration.supabase.co", environment: "development", sql: `-- File: 001_notes.sql\n${p.sql}` });
    expect(p.request).toHaveBeenCalledOnce();
    const [url, options] = p.request.mock.calls[0]!;
    expect(url).toBe("https://api.supabase.com/v1/projects/development-migration/database/migrations");
    expect(options).toMatchObject({ method: "POST", redirect: "error", headers: { Authorization: "Bearer sbp_private-migration-token" } });
    expect(JSON.parse(options!.body as string).query).toBe(p.confirm.mock.calls[0]![2]!.sql);
    expect(p.service.list().supabase.environments[0]).toMatchObject({ schemaApplied: true, hasMigrationToken: true });
    expect(JSON.stringify([result, p.service.list(), p.confirm.mock.calls])).not.toContain("sbp_private");
  });

  it("makes no provider request or acknowledgement after decline or cancellation", async () => {
    const p = setup();
    p.confirm.mockResolvedValueOnce(false);
    await expect(p.service.applyMigration("development")).resolves.toEqual({ cancelled: true });
    const abort = new AbortController();
    p.confirm.mockImplementationOnce(async () => { abort.abort(new Error("cancelled")); return true; });
    await expect(p.service.applyMigration("development", abort.signal)).rejects.toThrow("cancelled");
    expect(p.request).not.toHaveBeenCalled();
    expect(p.service.list().supabase.environments[0]!.schemaApplied).toBe(false);
  });

  it.each(["SQL", "credentials", "target", "history"])("invalidates approval if %s changes", async (change) => {
    const p = setup();
    p.confirm.mockImplementationOnce(async () => {
      if (change === "SQL") writeFileSync(p.first, p.sql + "\nDROP TABLE public.notes;");
      if (change === "credentials") p.save("development", { managementToken: "sbp_replaced-token" });
      if (change === "target") p.save("development", { url: "https://different-migration.supabase.co" });
      if (change === "history") { const plan = p.service.schema("development"); p.service.acknowledge("development", plan.schemaHash, plan.connectionRevision); }
      return true;
    });
    await expect(p.service.applyMigration("development")).rejects.toThrow("changed during approval");
    expect(p.request).not.toHaveBeenCalled();
  });

  it("applies only new files and rejects editing, deleting or inserting before applied migrations", async () => {
    const p = setup();
    await p.service.applyMigration("development");
    await expect(p.service.applyMigration("development")).resolves.toMatchObject({ applied: false });
    expect(p.confirm).toHaveBeenCalledOnce();
    writeFileSync(join(p.root, "002_body.sql"), "ALTER TABLE public.notes ADD body text;");
    await p.service.applyMigration("development");
    const second = JSON.parse(p.request.mock.calls[1]![1]!.body as string).query;
    expect(second).toContain("ADD body"); expect(second).not.toContain("CREATE TABLE");
    writeFileSync(p.first, "DROP TABLE public.notes;");
    await expect(p.service.applyMigration("development")).rejects.toThrow("Previously applied SQL changed");
    writeFileSync(p.first, p.sql);
    writeFileSync(join(p.root, "000_earlier.sql"), "SELECT 1;");
    await expect(p.service.applyMigration("development")).rejects.toThrow("sort after");
    unlinkSync(p.first);
    await expect(p.service.applyMigration("development")).rejects.toThrow("removed");
    expect(p.request).toHaveBeenCalledTimes(2);
  });

  it("warns that shared app migrations affect production and does not replay SQL through the production alias", async () => {
    const p = setup();
    p.service.shareProduction();
    await p.service.applyMigration("development");
    expect(p.confirm.mock.calls[0]![0]).toContain("affects both, including deployed data");
    expect(p.confirm.mock.calls[0]![2]!.sql).not.toContain("harness_reset_test");
    await expect(p.service.applyMigration("production")).resolves.toMatchObject({ applied: false });
    expect(p.request).toHaveBeenCalledOnce();
    expect(p.confirm).toHaveBeenCalledOnce();
    expect(p.service.list().supabase.environments.find(e => e.environment === "production")!.schemaApplied).toBe(true);
  });

  it("includes guarded reset SQL only for the disposable test project", async () => {
    const p = setup(); p.save("test"); p.save("production");
    await p.service.applyMigration("test");
    expect(p.confirm.mock.calls[0]![2]!.sql).toContain("harness_reset_test");
    expect(p.request.mock.calls[0]![0]).toContain("/test-migration/");
    await p.service.applyMigration("production");
    expect(p.confirm.mock.calls[1]![2]!.sql).not.toContain("harness_reset_test");
    expect(p.confirm.mock.calls[1]![0]).toContain("production database");
    expect(p.request.mock.calls[1]![0]).toContain("/production-migration/");
  });

  it.each(["network", "provider", "cancelled"])("blocks resubmission after an uncertain %s result without leaking responses", async (failure) => {
    const p = setup();
    if (failure === "provider") p.request.mockResolvedValueOnce(new Response("sbp_private-migration-token", { status: 500 }));
    else p.request.mockRejectedValueOnce(new Error("sbp_private-migration-token"));
    await expect(p.service.applyMigration("development")).rejects.toThrow(/uncertain|HTTP 500/);
    await expect(p.service.applyMigration("development")).rejects.toThrow("previous migration");
    expect(p.request).toHaveBeenCalledOnce();
    expect(p.service.list().supabase.environments[0]!.schemaApplied).toBe(false);
    const reviewed = p.service.schema("development");
    p.service.acknowledge("development", reviewed.schemaHash, reviewed.connectionRevision);
    await expect(p.service.applyMigration("development")).resolves.toMatchObject({ applied: false });
  });

  it("uses manual acknowledgement as a baseline and isolates tokens when destinations change", async () => {
    const p = setup();
    const reviewed = p.service.schema("development");
    p.service.acknowledge("development", reviewed.schemaHash, reviewed.connectionRevision);
    writeFileSync(join(p.root, "002_extra.sql"), "ALTER TABLE public.notes ADD extra text;");
    await p.service.applyMigration("development");
    expect(JSON.parse(p.request.mock.calls[0]![1]!.body as string).query).not.toContain("CREATE TABLE");
    p.save("development", { url: "https://new-target.supabase.co", managementToken: "" });
    await expect(p.service.applyMigration("development")).rejects.toThrow("personal access token");
    expect(p.secrets.read().supabase!.targets.development!.managementToken).toBeUndefined();
  });

  it("rejects concurrent operations, symlink roots and oversized SQL before remote mutation", async () => {
    const p = setup();
    p.confirm.mockImplementationOnce(async () => {
      await expect(p.service.applyMigration("development")).rejects.toThrow("already awaiting");
      return false;
    });
    await p.service.applyMigration("development");
    renameSync(p.root, p.root + "-actual"); symlinkSync(p.root + "-actual", p.root);
    await expect(p.service.applyMigration("development")).rejects.toThrow("symbolic link root");
    unlinkSync(p.root); renameSync(p.root + "-actual", p.root);
    writeFileSync(p.first, "x".repeat(256001));
    await expect(p.service.applyMigration("development")).rejects.toThrow("256 KB");
    expect(p.request).not.toHaveBeenCalled();
  });

  it("enforces registry role and discussion policy and forbids raw SQL or token arguments", async () => {
    const p = setup(); closers.push(bindConnectionTools(p.dir, p.service));
    const runtime = (role: "spec" | "verifier", discussion = false) => createToolRuntime({ scope: { role, project: p.dir, run: "migration", resource: p.appDir, environment: role === "verifier" ? "test" : "development" }, access: { root: p.appDir }, tools: [], initialTools: [], onActiveTools: () => {}, task: () => ({ route: discussion ? "discussion" : "feature", risks: ["schema"], capabilityBudget: 5 }) });
    expect(() => runtime("verifier").registry.grant(["database.migrate"])).toThrow("not permitted");
    expect(() => runtime("spec", true).registry.grant(["database.migrate"])).toThrow();
    const builder = runtime("spec"); builder.registry.grant(["database.migrate"]);
    const tool = builder.definitions.find((t) => t.name === "supabase_apply_migration")!;
    await expect(tool.execute("id", { environment: "development", query: "DROP TABLE notes;", token: "private" }, undefined, undefined, {} as never)).rejects.toThrow();
    expect(p.request).not.toHaveBeenCalled();
  });

  it("applies from planning without editing requirements or relabeling the operation as discussion", async () => {
    const p = setup();
    const approved = spec();
    p.runs.setValue("spec", approved, p.lease);
    p.runs.setValue("state", { ...loadState(p.dir), stage: "done", specVersion: 1 }, p.lease);
    const agents = fakeAgents([approved]);
    agents.agents.spec = async () => ({ reply: JSON.stringify(await p.service.applyMigration("development")) });
    await handleMessage({ dir: p.dir, agents: agents.agents, ui: fakeUI().ui, tests: fakeTests(), checks: fakeChecks().checks }, "Apply pending Supabase migrations to development");
    expect(p.request).toHaveBeenCalledOnce();
    expect(agents.builds()).toBe(0);
    expect(loadState(p.dir)).toMatchObject({ stage: "done", specVersion: 1, task: { route: "feature" } });
    expect(p.runs.getValue("spec")).toEqual(approved);
  });

  it("shows full SQL through real HTTP approval and executes the registered tool only after the exact answer", async () => {
    const p = setup();
    const state: ReviewSnapshot = { events: [], busy: true, feedback: [] };
    const broker = new InteractionBroker({ onChange: (question) => { state.question = question; } });
    p.confirm.mockImplementation(async (text, signal, review) => (await broker.ask({ text, signal, review, kind: "confirmation", fallback: "no" })) === "yes");
    closers.push(() => broker.close()); closers.push(bindConnectionTools(p.dir, p.service));
    const store: ReviewStore = { snapshot: () => state, subscribe: () => () => {}, queueFeedback: () => {}, restore: async () => {}, answer: (id, text) => broker.answer(id, text) };
    const server = await startReviewServer({ projectDir: p.dir, store, connections: p.service, port: 0 });
    closers.push(() => server.close());
    const runtime = createToolRuntime({ scope: { role: "builder", project: p.dir, run: "migration", resource: p.appDir, environment: "development" }, access: { root: p.appDir }, tools: [], initialTools: [], onActiveTools: () => {} });
    runtime.registry.grant(["database.migrate"]);
    const tool = runtime.definitions.find((t) => t.name === "supabase_apply_migration")!;
    const operation = tool.execute("id", { environment: "development" }, undefined, undefined, {} as never);
    await vi.waitFor(() => expect(state.question).toBeDefined());
    const rendered = await (await fetch(server.url + "/api/state")).json() as ReviewSnapshot;
    expect(rendered.question!.review!.sql).toContain(p.sql);
    expect(JSON.stringify(rendered)).not.toContain("sbp_private");
    const copy = broker.snapshot()!; copy.review!.sql = "altered";
    expect(broker.snapshot()!.review!.sql).toContain(p.sql);
    expect(p.request).not.toHaveBeenCalled();
    const response = await fetch(server.url + "/answers", { method: "POST", headers: { "Content-Type": "application/json", Origin: server.url }, body: JSON.stringify({ id: rendered.question!.id, text: "yes" }) });
    expect(response.status).toBe(200);
    const result = await operation;
    expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({ applied: true });
    expect(p.request).toHaveBeenCalledOnce();
    const page = await (await fetch(server.url)).text();
    expect(page).toContain('id="question-sql"');
    expect(page).toContain('id="supabase-management"');
  });
});
