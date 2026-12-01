import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionStore } from "../src/connections/store.ts";
import { ProjectConnections } from "../src/connections/service.ts";
import { startReviewServer } from "../src/review/server.ts";
import type { ReviewSnapshot, ReviewStore } from "../src/review/activity.ts";
import { RunStore } from "../src/runs/store.ts";
import { projectDir } from "./fakes.ts";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });

async function setup() {
  const dir = projectDir();
  const runs = new RunStore(dir);
  const lease = runs.acquire("login-http", 60000);
  const secrets = new ConnectionStore(dir, join(dir, "private"));
  const state: ReviewSnapshot = { events: [], busy: false, feedback: [] };
  const store: ReviewStore = { snapshot: () => state, subscribe: () => () => {}, queueFeedback: () => ({ id: "feedback", text: "" }), restore: async () => {} };
  const request = vi.fn<typeof fetch>(async () => Response.json({ device_code: "host-only-device", user_code: "ABCD-EFGH",
    verification_uri_complete: "https://vercel.com/oauth/device?user_code=ABCD-EFGH", expires_in: 600 }));
  const service = new ProjectConnections({ projectDir: dir, runs, lease: () => lease, secrets,
    authorize: () => runs.assertLease(lease), confirm: async () => false, fetch: request });
  const server = await startReviewServer({ projectDir: dir, store, port: 0, connections: service });
  closers.push(async () => { await server.close(); runs.close(); });
  const post = (value: unknown, origin = server.url) => fetch(`${server.url}/connections/login`, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(value) });
  return { ...server, post, request, secrets, state };
}

describe("provider login HTTP boundary", () => {
  it("exposes only login instructions and safe account status, then connects a selected Vercel project", async () => {
    const p = await setup();
    const started = await (await p.post({ provider: "vercel", action: "start" })).json();
    expect(started.url).toContain("https://vercel.com/");
    expect(JSON.stringify(started)).not.toContain("host-only-device");
    p.request.mockResolvedValueOnce(Response.json({ access_token: "private-login-fixture", token_type: "Bearer", expires_in: 3600 }));
    expect(await (await p.post({ provider: "vercel", action: "complete", id: started.id })).json()).toEqual({ connected: true });
    p.request.mockImplementation(async (url) => String(url).includes("/teams") ? Response.json({ teams: [] }) : Response.json({ projects: [{ id: "prj_selected", name: "Library" }] }));
    const catalog = await (await p.post({ provider: "vercel", action: "projects" })).json();
    expect(catalog.projects[0].id).toBe("prj_selected");
    expect((await p.post({ provider: "vercel", action: "select", projectId: "prj_selected" })).status).toBe(200);
    const metadata = await (await fetch(`${p.url}/api/connections`)).text();
    expect(metadata).toContain('"connected":true');
    expect(metadata).not.toContain("private-login-fixture");
    expect(p.secrets.read().vercel?.authorization).toBe("account");
    expect((await p.post({ provider: "vercel", action: "signout" })).status).toBe(200);
    expect(p.secrets.accounts().read().authorizations?.vercel).toBeUndefined();
  });

  it("rechecks the active run before saving an asynchronous login result", async () => {
    const p = await setup();
    const started = await (await p.post({ provider: "vercel", action: "start" })).json();
    p.request.mockImplementationOnce(async () => {
      p.state.busy = true;
      return Response.json({ access_token: "private-fixture", token_type: "Bearer", expires_in: 3600 });
    });
    expect((await p.post({ provider: "vercel", action: "complete", id: started.id })).status).toBe(409);
    expect(p.secrets.accounts().read().authorizations?.vercel).toBeUndefined();
  });

  it("rejects cross-origin, invalid and mid-build login mutations before contacting a provider", async () => {
    const p = await setup();
    expect((await p.post({ provider: "vercel", action: "start" }, "https://other.example")).status).toBe(403);
    expect((await p.post({ provider: "unknown", action: "start" })).status).toBe(400);
    p.state.busy = true;
    expect((await p.post({ provider: "vercel", action: "start" })).status).toBe(409);
    expect(p.request).not.toHaveBeenCalled();
    expect((await fetch(`${p.url}/connections/login`)).status).toBe(404);
  });
});
