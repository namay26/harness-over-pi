import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReviewEvent, ReviewSnapshot, ReviewStore } from "../src/review/activity.ts";
import { startReviewServer } from "../src/review/server.ts";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });

// Start a real loopback server around a fake store to test HTTP behavior.
async function setup() {
  const projectDir = mkdtempSync(join(tmpdir(), "review-http-"));
  const dir = join(projectDir, ".builder", "screenshots");
  mkdirSync(dir, { recursive: true });
  const state: ReviewSnapshot = { events: [], busy: false, feedback: [] };
  const listeners = new Set<(event: ReviewEvent) => void>();
  const queueFeedback = vi.fn((text: string) => {
    const item = { id: "feedback-1", text, revision: state.preview?.revision };
    state.feedback.push(item);
    return item;
  });
  const restore = vi.fn(async () => {});
  const store: ReviewStore = {
    snapshot: () => state,
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    queueFeedback,
    restore,
  };
  const server = await startReviewServer({ store, projectDir, port: 0 });
  closers.push(server.close);
  const post = (path: string, data: unknown, origin = server.url) => fetch(`${server.url}${path}`, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(data),
  });
  return { ...server, dir, projectDir, state, listeners, queueFeedback, restore, post };
}

describe("local review HTTP server", () => {
  it("serves a functional page and current state without exposing arbitrary files", async () => {
    const server = await setup();
    const response = await fetch(server.url);
    expect(response.headers.get("content-type")).toContain("text/html");
    const html = await response.text();
    expect(html).toContain("new EventSource('/events')");
    expect(html).toContain("sandbox=\"allow-scripts allow-forms allow-same-origin allow-modals\"");
    expect(html).not.toContain("innerHTML");
    expect(await (await fetch(`${server.url}/api/state`)).json()).toEqual(server.state);
    expect((await fetch(`${server.url}/.env`)).status).toBe(404);
  });

  it("queues feedback while a build is busy without starting another build", async () => {
    const server = await setup();
    server.state.busy = true;
    server.state.preview = { url: "http://localhost:3001", revision: "rev-a", status: "ready" };
    const response = await server.post("/feedback", { text: "  Change the heading  " });
    expect(response.status).toBe(202);
    expect(server.queueFeedback).toHaveBeenCalledWith("Change the heading");
    expect(server.state.feedback).toEqual([{ id: "feedback-1", text: "Change the heading", revision: "rev-a" }]);
    expect(server.restore).not.toHaveBeenCalled();
  });

  it("rejects invalid JSON, invalid feedback and oversized bodies", async () => {
    const server = await setup();
    const badJson = await fetch(`${server.url}/feedback`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{bad",
    });
    expect(badJson.status).toBe(400);
    expect((await server.post("/feedback", { text: "" })).status).toBe(400);
    expect((await server.post("/feedback", { text: "x".repeat(4001) })).status).toBe(400);
    expect((await server.post("/feedback", { text: "x".repeat(9000) })).status).toBe(413);
    const plain = await fetch(`${server.url}/feedback`, { method: "POST", body: "text=value" });
    expect(plain.status).toBe(415);
    expect(server.queueFeedback).not.toHaveBeenCalled();
  });

  it("rejects cross-origin mutations and unexpected Host headers", async () => {
    const server = await setup();
    expect((await server.post("/feedback", { text: "attack" }, "https://attacker.example")).status).toBe(403);
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(`${server.url}/api/state`, { headers: { Host: "attacker.example" } }, (res) => {
        res.resume();
        resolve(res.statusCode!);
      });
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(403);
    expect(server.queueFeedback).not.toHaveBeenCalled();
  });

  it("refuses checkpoint restoration while busy and delegates it when idle", async () => {
    const server = await setup();
    server.state.busy = true;
    expect((await server.post("/restore", {})).status).toBe(409);
    expect(server.restore).not.toHaveBeenCalled();
    server.state.busy = false;
    expect((await server.post("/restore", {})).status).toBe(200);
    expect(server.restore).toHaveBeenCalledOnce();
  });

  it("only serves PNG basenames and refuses symlinks", async () => {
    const server = await setup();
    writeFileSync(join(server.dir, "revision-builder.png"), "png-content");
    writeFileSync(join(server.projectDir, "secret"), "private");
    symlinkSync(join(server.projectDir, "secret"), join(server.dir, "escape.png"));
    const response = await fetch(`${server.url}/screenshots/revision-builder.png`);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(await response.text()).toBe("png-content");
    expect((await fetch(`${server.url}/screenshots/escape.png`)).status).toBe(404);
    expect((await fetch(`${server.url}/screenshots/%2e%2e%2fsecret`)).status).toBe(404);
    expect((await fetch(`${server.url}/screenshots/missing.png`)).status).toBe(404);
  });

  it("sends an initial snapshot and subsequent events over SSE", async () => {
    const server = await setup();
    const abort = new AbortController();
    const response = await fetch(`${server.url}/events`, { signal: abort.signal });
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = response.body!.getReader();
    const initial = new TextDecoder().decode((await reader.read()).value);
    expect(initial).toContain("event: state");
    expect(initial).toContain('"busy":false');
    const event: ReviewEvent = { id: 1, at: new Date().toISOString(), type: "tool.completed", message: "changed" };
    for (const listener of server.listeners) listener(event);
    const update = new TextDecoder().decode((await reader.read()).value);
    expect(update).toContain("event: update");
    expect(update).toContain('"message":"changed"');
    abort.abort();
    await reader.cancel().catch(() => {});
  });
});
