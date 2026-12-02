import { mkdtempSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionStore } from "../src/connections/store.ts";
import { ProjectConnections } from "../src/connections/service.ts";
import { RunStore } from "../src/runs/store.ts";
import { startReviewServer } from "../src/review/server.ts";
import type { ReviewSnapshot, ReviewStore } from "../src/review/activity.ts";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });

// Exercise credential HTTP routes against the real service and private store, using fake provider responses.
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "connection-http-"));
  const root = join(dir, "host-only");
  const runs = new RunStore(dir);
  const lease = runs.acquire("http-test", 60000);
  const secrets = new ConnectionStore(dir, root);
  const request = vi.fn<typeof fetch>(async () => Response.json({ id: "prj_test", autoAssignCustomDomains: false }));
  const connections = new ProjectConnections({ projectDir: dir, runs, lease: () => lease, authorize: () => runs.assertLease(lease),
    confirm: async () => false, secrets, fetch: request });
  const state: ReviewSnapshot = { events: [], busy: false, feedback: [] };
  const store: ReviewStore = { snapshot: () => state, subscribe: () => () => {}, queueFeedback: () => {}, restore: async () => {} };
  const server = await startReviewServer({ projectDir: dir, store, connections, port: 0 });
  closers.push(async () => { await server.close(); runs.close(); });
  const post = (body: unknown, origin = server.url) => fetch(server.url + "/connections", { method: "POST", headers: {
    "Content-Type": "application/json", Origin: origin,
  }, body: JSON.stringify(body) });
  return { dir, root, secrets, state, request, connections, server, post };
}

describe("Connections HTTP API", () => {
  const vercel = { action: "save", provider: "vercel", projectId: "prj_test", token: "private-http-vercel-token" };

  it("stores credentials without returning them or adding them to project state", async () => {
    const p = await setup();
    expect((await p.post(vercel)).status).toBe(200);
    const metadata = await (await fetch(p.server.url + "/api/connections")).text();
    expect(metadata).toContain("prj_test"); expect(metadata).not.toContain(vercel.token);
    expect(await (await fetch(p.server.url + "/api/state")).text()).not.toContain(vercel.token);
    expect(readFileSync(join(p.root, readdirSync(p.root)[0]!), "utf8")).toContain(vercel.token);
    expect(p.state.events).toEqual([]);
    expect((await p.post({ action: "validate", provider: "vercel" })).status).toBe(200);
  });

  it("blocks cross-origin writes and configuration changes during active work", async () => {
    const p = await setup();
    expect((await p.post(vercel, "https://outside.example")).status).toBe(403);
    expect(p.secrets.read().vercel).toBeUndefined();
    p.state.busy = true;
    expect((await p.post(vercel)).status).toBe(409);
    p.state.question = { id: "setup", text: "Configure the provider", kind: "question" };
    expect((await p.post(vercel)).status).toBe(200);
    p.state.question = undefined;
    expect((await p.post({ action: "validate", provider: "vercel" })).status).toBe(200);
    expect((await p.post({ action: "remove", provider: "vercel" })).status).toBe(409);
  });

  it("requires current SQL and target revision acknowledgement and never applies SQL remotely", async () => {
    const p = await setup();
    expect((await p.post({ provider: "supabase", action: "save", environment: "development", url: "https://dev-http.supabase.co", publishableKey: "sb_publishable_http" })).status).toBe(200);
    mkdirSync(join(p.dir, "app", "supabase"), { recursive: true });
    writeFileSync(join(p.dir, "app", "supabase", "schema.sql"), "CREATE TABLE items(id integer);");
    const schema = await (await fetch(p.server.url + "/api/connections/sql?environment=development")).json();
    expect(schema.sql).toContain("CREATE TABLE");
    expect((await p.post({ provider: "supabase", action: "acknowledge", environment: "development", schemaHash: schema.schemaHash, connectionRevision: "stale" })).status).toBe(400);
    expect((await p.post({ provider: "supabase", action: "acknowledge", environment: "development", schemaHash: schema.schemaHash, connectionRevision: schema.connectionRevision })).status).toBe(200);
    expect(p.request).not.toHaveBeenCalled();
  });

  it("shares production through an origin-protected host action without returning keys", async () => {
    const p = await setup();
    const target = { provider: "supabase", action: "save", environment: "development", url: "https://shared-http.supabase.co", publishableKey: "sb_publishable_shared", managementToken: "sbp_http_fixture" };
    expect((await p.post(target)).status).toBe(200);
    const action = { provider: "supabase", action: "share-production" };
    expect((await p.post(action, "https://outside.example")).status).toBe(403);
    p.state.busy = true;
    expect((await p.post(action)).status).toBe(409);
    p.state.busy = false;
    const response = await p.post(action);
    expect(response.status).toBe(200);
    expect(await response.text()).not.toMatch(/sbp_|sb_publishable_/);
    expect(p.secrets.read().supabase!.targets.production!.url).toBe(target.url);
    expect((await p.post({ ...action, provider: "vercel" })).status).toBe(400);
    expect(p.request).not.toHaveBeenCalled();
  });

  it("bounds input, rejects unknown actions and excludes provider error bodies", async () => {
    const p = await setup();
    expect((await p.post({ ...vercel, token: "x".repeat(20000) })).status).toBe(413);
    expect((await p.post({ provider: "vercel", action: "execute-arbitrary-api" })).status).toBe(400);
    await p.post(vercel);
    p.request.mockResolvedValueOnce(new Response(vercel.token, { status: 403 }));
    const response = await p.post({ provider: "vercel", action: "validate" });
    expect(response.status).toBe(400); expect(await response.text()).not.toContain(vercel.token);
  });
});
