import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import type { ReviewStore } from "./activity.ts";
import { reviewPage } from "./page.ts";

interface Options {
  store: ReviewStore;
  projectDir: string;
  port?: number;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

// Read bounded JSON without closing the response before a validation error can be sent.
function readJson(req: IncomingMessage): Promise<unknown> {
  if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? "")) {
    throw new HttpError(415, "Use application/json.");
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failed = false;
    req.on("data", (chunk: Buffer) => {
      if (failed) return;
      bytes += chunk.length;
      if (bytes > 8192) {
        failed = true;
        reject(new HttpError(413, "Request body exceeds 8 KB."));
      } else chunks.push(chunk);
    });
    req.on("end", () => {
      if (failed) return;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { reject(new HttpError(400, "Invalid JSON.")); }
    });
    req.on("error", reject);
    req.on("aborted", () => reject(new HttpError(400, "Request aborted.")));
  });
}

// Send API responses without exposing stack traces or enabling cross-origin requests.
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(value));
}

// Serve project screenshots without following symlinks or accepting arbitrary paths.
async function screenshot(projectDir: string, name: string, res: ServerResponse): Promise<void> {
  if (!/^[a-zA-Z0-9_-]{1,160}\.png$/.test(name)) throw new HttpError(404, "Screenshot not found.");
  const dir = join(projectDir, ".builder", "screenshots");
  try {
    if ((await lstat(dir)).isSymbolicLink()) throw new HttpError(404, "Screenshot not found.");
    const file = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 5_000_000) throw new HttpError(404, "Screenshot not found.");
      const body = await file.readFile();
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
      res.end(body);
    } finally { await file.close(); }
  } catch { throw new HttpError(404, "Screenshot not found."); }
}

// Start the local review UI and its feedback and event endpoints.
export async function startReviewServer({ store, projectDir, port = 3030 }: Options): Promise<{ url: string; close(): Promise<void> }> {
  const streams = new Set<ServerResponse>();
  let boundPort = port;
  const server = createServer((req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    void (async () => {
      const allowedHosts = [`127.0.0.1:${boundPort}`, `localhost:${boundPort}`];
      if (!allowedHosts.includes(req.headers.host ?? "")) throw new HttpError(403, "Invalid review host.");
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
      if (req.method === "POST") {
        const origin = req.headers.origin;
        if (origin && origin !== `http://${req.headers.host}`) throw new HttpError(403, "Cross-origin writes are not allowed.");
      }
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(reviewPage);
      } else if (req.method === "GET" && url.pathname === "/api/state") {
        json(res, 200, store.snapshot());
      } else if (req.method === "GET" && url.pathname === "/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
        streams.add(res);
        res.write(`event: state\ndata: ${JSON.stringify(store.snapshot())}\n\n`);
        const unsubscribe = store.subscribe((event) => {
          if (res.writableLength > 1_000_000) return res.destroy();
          res.write(`event: update\ndata: ${JSON.stringify(event)}\n\n`);
        });
        const heartbeat = setInterval(() => res.write(": heartbeat\n\n"), 15_000);
        heartbeat.unref();
        res.on("close", () => { unsubscribe(); clearInterval(heartbeat); streams.delete(res); });
      } else if (req.method === "GET" && url.pathname.startsWith("/screenshots/")) {
        await screenshot(projectDir, url.pathname.slice("/screenshots/".length), res);
      } else if (req.method === "POST" && url.pathname === "/feedback") {
        const value = await readJson(req);
        const text = value && typeof value === "object" && "text" in value ? value.text : undefined;
        if (typeof text !== "string" || !text.trim() || text.length > 4000) throw new HttpError(400, "Feedback must contain 1–4000 characters.");
        json(res, 202, { queued: store.queueFeedback(text.trim()) });
      } else if (req.method === "POST" && url.pathname === "/restore") {
        await readJson(req);
        if (store.snapshot().busy) throw new HttpError(409, "Wait for the active build before restoring.");
        await store.restore();
        json(res, 200, { restored: true });
      } else {
        throw new HttpError(404, "Not found.");
      }
    })().catch((error: unknown) => {
      if (res.headersSent) { res.end(); return; }
      json(res, error instanceof HttpError ? error.status : 400, {
        error: error instanceof Error ? error.message : "Request failed.",
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not bind review server.");
  boundPort = address.port;
  return {
    url: `http://127.0.0.1:${boundPort}`,
    async close() {
      for (const stream of streams) stream.end();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}
