import { PreferenceStore } from "../memory/store.ts";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import type { ReferenceStore, ReferenceSummary } from "../references/store.ts";
import type { ReviewStore, WorkspaceAction } from "./activity.ts";
import { reviewPage } from "./page.ts";
import { connectionEnvironment, type ProjectConnections } from "../connections/service.ts";

interface Options {
  store: ReviewStore;
  projectDir: string;
  port?: number;
  memoryFile?: string;
  references?: Pick<ReferenceStore, "list" | "import">;
  authorize?: () => void;
  onReferenceImported?: (reference: ReferenceSummary) => void;
  connections?: ProjectConnections;
  onConnectionChanged?: (provider: string) => void;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

// Read bounded JSON without closing the response before a validation error can be sent.
function readJson(req: IncomingMessage, maxBytes = 8192): Promise<unknown> {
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
      if (bytes > maxBytes) {
        failed = true;
        reject(new HttpError(413, `Request body exceeds ${maxBytes} bytes.`));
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

// Accept only generated chat identities, leaving legacy clients on their original chat.
function requestChat(value: Record<string, unknown>): string | undefined {
  if (value.chatId === undefined) return undefined;
  if (typeof value.chatId !== "string" || !/^(main|[a-f0-9-]{36})$/.test(value.chatId)) throw new HttpError(400, "Invalid chat ID.");
  return value.chatId;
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
export async function startReviewServer({ store, projectDir, port = 3030, references, onReferenceImported, authorize, connections, onConnectionChanged, memoryFile }: Options): Promise<{ url: string; close(): Promise<void> }> {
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
        authorize?.();
        const origin = req.headers.origin;
        if (origin && origin !== `http://${req.headers.host}`) throw new HttpError(403, "Cross-origin writes are not allowed.");
      }
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(reviewPage);
      } else if (req.method === "GET" && url.pathname === "/api/state") {
        json(res, 200, store.snapshot(url.searchParams.get("chatId") ?? undefined));
      } else if (req.method === "POST" && url.pathname === "/chats") {
        const value = await readJson(req) as Record<string, unknown>;
        if (value?.action === "create" && store.createChat) json(res, 201, store.createChat());
        else if (value?.action === "update" && store.updateChat && typeof value.id === "string") {
          json(res, 200, store.updateChat(value.id, { ...(value.title !== undefined ? { title: value.title as string } : {}), ...(value.archived !== undefined ? { archived: value.archived as boolean } : {}) }));
        } else throw new HttpError(400, "Choose a chat action.");
      } else if (req.method === "GET" && url.pathname === "/api/memory") {
        const memory = new PreferenceStore(memoryFile);
        try { json(res, 200, { preferences: memory.list(projectDir) }); } finally { memory.close(); }
      } else if (req.method === "POST" && url.pathname === "/memory") {
        const value = await readJson(req) as Record<string, unknown>;
        const memory = new PreferenceStore(memoryFile);
        try {
          if (value?.action === "forget" && typeof value.id === "string") { memory.forget(projectDir, value.id); json(res, 200, { forgotten: true }); }
          else if (value?.action === "save") {
            const chatId = requestChat(value) ?? "main";
            store.snapshot(chatId);
            json(res, 200, memory.save(projectDir, { id: value.id as string | undefined, scope: value.scope as "global" | "project", text: value.text as string, sourceChat: chatId }));
          } else throw new HttpError(400, "Choose a memory action.");
        } finally { memory.close(); }
      } else if (req.method === "GET" && url.pathname === "/api/connections") {
        if (!connections) throw new HttpError(503, "Connections are unavailable.");
        json(res, 200, connections.list());
      } else if (req.method === "POST" && url.pathname === "/connections/login") {
        if (!connections) throw new HttpError(503, "Connections are unavailable.");
        const value = await readJson(req, 8192) as Record<string, unknown>;
        if (!value || !["supabase", "vercel"].includes(value.provider as string)
          || !["start", "complete", "projects", "select", "signout"].includes(value.action as string)) throw new HttpError(400, "Choose a provider and login action.");
        const beforeSave = () => {
          const state = store.snapshot();
          if ((state.writerBusy ?? state.busy) && !state.question && !state.questionChatId) throw new HttpError(409, "Wait for the active run or cancel it before changing authorization.");
        };
        beforeSave();
        const provider = value.provider as "supabase" | "vercel";
        let result;
        if (value.action === "start") result = await connections.login.start(provider, beforeSave);
        if (value.action === "complete") result = await connections.login.complete(provider, value.id, value.code, beforeSave);
        if (value.action === "projects") result = await connections.discover(provider, value.teamId || undefined);
        if (value.action === "select") result = await connections.selectProject(provider, value, beforeSave);
        if (value.action === "signout") { connections.login.disconnect(provider); result = { message: "Saved account login removed. Project runtime keys are managed separately. Revoke the authorization at the provider to end remote access." }; }
        if (["select", "signout", "complete"].includes(value.action as string)) onConnectionChanged?.(provider);
        json(res, 200, result);
      } else if (req.method === "GET" && url.pathname === "/api/connections/sql") {
        if (!connections) throw new HttpError(503, "Connections are unavailable.");
        json(res, 200, connections.schema(connectionEnvironment(url.searchParams.get("environment"))));
      } else if (req.method === "POST" && url.pathname === "/connections") {
        if (!connections) throw new HttpError(503, "Connections are unavailable.");
        const value = await readJson(req, 16384) as Record<string, unknown>;
        if (!value || !["supabase", "vercel"].includes(value.provider as string) || !["save", "validate", "remove", "acknowledge", "share-production"].includes(value.action as string)) throw new HttpError(400, "Choose a connection provider and action.");
        const provider = value.provider as "supabase" | "vercel";
        const state = store.snapshot();
        if (value.action !== "validate" && (state.writerBusy ?? state.busy) && !state.question && !state.questionChatId) throw new HttpError(409, "Wait for the active run or cancel it before changing connections.");
        if (value.action === "save") connections.save(provider, value);
        if (value.action === "remove") connections.remove(provider);
        if (value.action === "share-production") {
          if (provider !== "supabase") throw new HttpError(400, "Shared environments apply only to Supabase.");
          connections.shareProduction();
        }
        if (value.action === "acknowledge") {
          if (provider !== "supabase") throw new HttpError(400, "Schema acknowledgement applies only to Supabase.");
          connections.acknowledge(connectionEnvironment(value.environment), value.schemaHash, value.connectionRevision);
        }
        const result = value.action === "validate" ? await connections.validate(provider,
          provider === "supabase" ? connectionEnvironment(value.environment) : undefined) : { saved: true };
        if (value.action !== "validate") onConnectionChanged?.(provider);
        json(res, 200, result);
      } else if (req.method === "GET" && url.pathname === "/api/references") {
        if (!references) throw new HttpError(503, "Reference imports are unavailable.");
        json(res, 200, { references: references.list() });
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
      } else if (req.method === "POST" && url.pathname === "/messages") {
        if (!store.queueMessage) throw new HttpError(503, "Workspace messaging is unavailable.");
        const value = await readJson(req, 32_768) as Record<string, unknown>;
        if (!value || typeof value.text !== "string" || !value.text.trim() || value.text.length > 4000) throw new HttpError(400, "Requests must contain 1–4000 characters.");
        if (value.text.trim().startsWith("/")) throw new HttpError(400, "Use workspace controls for actions.");
        const chatId = requestChat(value) ?? "main";
        const state = store.snapshot(chatId);
        if (state.chats?.find(chat => chat.id === chatId)?.archived) throw new HttpError(409, "Restore the archived chat before sending messages.");
        const remember = value.text.trim().match(/^remember (?:for (all projects|this project):|that )\s*(.+)$/is);
        if (remember && !remember[2]!.endsWith("?")) {
          const memory = new PreferenceStore(memoryFile);
          try { memory.save(projectDir, { scope: remember[1] === "all projects" ? "global" : "project", text: remember[2]!, sourceChat: chatId }); }
          finally { memory.close(); }
        }
        json(res, 202, { queued: store.queueMessage(value.text.trim(), requestChat(value)) });
      } else if (req.method === "POST" && url.pathname === "/answers") {
        const value = await readJson(req, 32_768) as Record<string, unknown>;
        if (!value || typeof value.id !== "string" || typeof value.text !== "string" || value.text.length > 4000) throw new HttpError(400, "Provide a question ID and an answer of up to 4000 characters.");
        const question = store.snapshot(requestChat(value)).question;
        if (!store.answer || question?.id !== value.id) throw new HttpError(409, "This question is no longer waiting for an answer. Refresh and answer the current question.");
        if (["approval", "confirmation"].includes(question.kind) && !value.text.trim()) throw new HttpError(400, "Choose an explicit answer or enter a correction.");
        store.answer(value.id, value.text, requestChat(value));
        json(res, 200, { answered: true });
      } else if (req.method === "POST" && url.pathname === "/actions") {
        const value = await readJson(req) as Record<string, unknown>;
        const allowed = ["continue", "preview", "deploy", "deploy-status", "rollback", "accept", "correct"];
        if (!value || typeof value.action !== "string" || !allowed.includes(value.action)) throw new HttpError(400, "Unknown workspace action.");
        if (!store.action) throw new HttpError(503, "Workspace controls are unavailable.");
        if ((store.snapshot().writerBusy ?? store.snapshot().busy) || store.snapshot().question) throw new HttpError(409, "Answer the pending question, wait for the run, or cancel it first.");
        store.action(value.action as WorkspaceAction, requestChat(value));
        json(res, 202, { queued: true });
      } else if (req.method === "POST" && url.pathname === "/feedback") {
        const value = await readJson(req);
        const text = value && typeof value === "object" && "text" in value ? value.text : undefined;
        if (typeof text !== "string" || !text.trim() || text.length > 4000) throw new HttpError(400, "Feedback must contain 1–4000 characters.");
        json(res, 202, { queued: (value as Record<string, unknown>).chatId === undefined ? store.queueFeedback(text.trim()) : store.queueFeedback(text.trim(), requestChat(value as Record<string, unknown>)) });
      } else if (req.method === "POST" && url.pathname === "/references") {
        if (!references) throw new HttpError(503, "Reference imports are unavailable.");
        const value = await readJson(req, 7 * 1024 * 1024);
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "Provide a filename and base64 file data.");
        const input = value as Record<string, unknown>;
        if (Object.keys(input).some((key) => key !== "name" && key !== "data")
          || typeof input.name !== "string" || !input.name.trim() || input.name.length > 200
          || /[\\/\x00-\x1f\x7f]/.test(input.name) || typeof input.data !== "string" || !input.data) {
          throw new HttpError(400, "Provide a filename and base64 file data; paths and URLs are not accepted.");
        }
        if (input.data.length > Math.ceil(5 * 1024 * 1024 / 3) * 4) throw new HttpError(413, "Reference file exceeds 5 MB.");
        if (input.data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(input.data)) {
          throw new HttpError(400, "File data must use valid base64 encoding.");
        }
        const data = Buffer.from(input.data, "base64");
        if (data.toString("base64") !== input.data) throw new HttpError(400, "File data must use valid base64 encoding.");
        if (data.byteLength > 5 * 1024 * 1024) throw new HttpError(413, "Reference file exceeds 5 MB.");
        const reference = await references.import(input.name.trim(), data);
        onReferenceImported?.(reference);
        json(res, 201, { reference });
      } else if (req.method === "POST" && url.pathname === "/cancel") {
        const value = await readJson(req) as Record<string, unknown>;
        if (!store.cancel) throw new HttpError(503, "Cancellation is unavailable.");
        const chatId = requestChat(value);
        if (chatId === undefined) await store.cancel(); else await store.cancel(chatId);
        json(res, 200, { cancelled: true });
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
