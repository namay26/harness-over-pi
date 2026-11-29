import { createServer } from "node:http";
import { chromium } from "@playwright/test";

const base = new URL(process.env.BASE_URL ?? "http://web-test:3000");
if (!["http://web-dev:3000", "http://web-test:3000"].includes(base.origin)) throw new Error("Invalid preview origin.");
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: false, serviceWorkers: "block" });
context.setDefaultTimeout(10_000);
context.setDefaultNavigationTimeout(12_000);
const consoleLog = [];
const networkLog = [];
const roles = new Set(["button", "link", "textbox", "checkbox", "combobox", "option", "radio", "switch", "tab", "menuitem", "heading", "dialog", "listitem", "row", "cell", "spinbutton", "searchbox", "slider"]);
let sourceRevision = "unknown";

// Keep browser evidence bounded and ordered.
function log(list, entry) {
  list.push(String(entry).slice(0, 600));
  if (list.length > 30) list.shift();
}

// Allow API subrequests only to this environment's configured Supabase project.
function backendRequest(raw) {
  try {
    const configured = process.env.NEXT_PUBLIC_SUPABASE_URL;
    if (!configured || !/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(configured)) return false;
    const url = new URL(raw);
    return url.origin === configured && !url.username && !url.password && /^\/(?:auth|rest|storage)\/v1(?:\/|$)/.test(url.pathname);
  } catch { return false; }
}

// Permit requests only to this role's application origin.
function allowed(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol === "ws:") url.protocol = "http:";
    if (url.protocol === "wss:") url.protocol = "https:";
    return url.origin === base.origin;
  } catch { return false; }
}

await context.route("**/*", async (route) => {
  if (allowed(route.request().url()) || (!route.request().isNavigationRequest() && backendRequest(route.request().url()))) return route.continue();
  log(networkLog, `Blocked external request: ${route.request().url()}`);
  await route.abort("blockedbyclient");
});
await context.routeWebSocket("**/*", (socket) => {
  if (allowed(socket.url())) socket.connectToServer();
  else {
    log(networkLog, `Blocked external WebSocket: ${socket.url()}`);
    socket.close({ code: 1008, reason: "Only the preview origin is allowed." });
  }
});
const page = await context.newPage();
page.on("console", (message) => log(consoleLog, `${message.type()}: ${message.text()}`));
page.on("pageerror", (error) => log(consoleLog, `error: ${error.message}`));
page.on("requestfailed", (request) => log(networkLog, `${request.method()} ${request.url()}: ${request.failure()?.errorText}`));
page.on("response", (response) => {
  if (response.status() >= 400) log(networkLog, `${response.status()} ${response.url()}`);
});
page.on("dialog", (dialog) => { void dialog.dismiss(); });
page.on("download", (download) => { void download.cancel(); });
context.on("page", (opened) => { if (opened !== page) void opened.close(); });

// Require bounded text fields at the service boundary.
function text(value, name, max = 300) {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`Invalid ${name}.`);
  return value;
}

// Resolve a semantic locator without accepting CSS, XPath, or executable code.
function locator(input) {
  if (input.label !== undefined) {
    if (input.role !== undefined || input.name !== undefined) throw new Error("Use either label or role and name.");
    return page.getByLabel(text(input.label, "label"), { exact: true });
  }
  if (!roles.has(input.role)) throw new Error("Unsupported element role.");
  return page.getByRole(input.role, { name: text(input.name, "name"), exact: true });
}

// Return the current page and recent diagnostic evidence.
async function inspect() {
  return {
    url: page.url(), snapshot: (await page.locator("body").ariaSnapshot({ timeout: 5000 })).slice(0, 8000),
    console: [...consoleLog], network: [...networkLog],
  };
}

// Execute one bounded browser action inside the persistent role session.
async function operate(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid browser operation.");
  const revision = input.revision === undefined ? "unknown" : text(input.revision, "source revision", 100);
  if (input.operation !== "open" && revision !== sourceRevision && allowed(page.url())) {
    await page.reload({ waitUntil: "domcontentloaded" });
    if (!allowed(page.url())) throw new Error("Page left the application preview.");
    sourceRevision = revision;
  }
  if (input.operation === "open") {
    const path = text(input.path, "application path", 2000);
    const url = new URL(path, base);
    if (!path.startsWith("/") || !allowed(url.href)) throw new Error("Only paths within the application preview are allowed.");
    await page.goto(url.href, { waitUntil: "domcontentloaded" });
    if (!allowed(page.url())) throw new Error("Page left the application preview.");
    sourceRevision = revision;
  } else if (input.operation === "click") {
    await locator(input).click();
  } else if (input.operation === "fill") {
    if (typeof input.value !== "string" || input.value.length > 10_000) throw new Error("Invalid fill value.");
    await locator(input).fill(input.value);
  } else if (input.operation === "screenshot") {
    if (!allowed(page.url())) throw new Error("Open an application page before taking a screenshot.");
    const image = await page.screenshot({ type: "png", fullPage: false, timeout: 10_000 });
    if (image.length > 2_000_000) throw new Error("Screenshot exceeds the 2 MB limit.");
    return { ...(await inspect()), data: image.toString("base64") };
  } else if (input.operation !== "inspect") throw new Error("Unsupported browser operation.");
  if (!allowed(page.url())) throw new Error("Open a page within the application preview first.");
  return inspect();
}

// Write a bounded JSON response to the loopback client.
function respond(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

let pending = 0;
let queue = Promise.resolve();
const server = createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") return respond(res, 200, { ready: true });
  if (req.method !== "POST" || req.url !== "/operate") return respond(res, 404, { error: "Unknown endpoint." });
  if (pending >= 8) return respond(res, 429, { error: "Browser is busy." });
  pending++;
  let bytes = 0;
  const chunks = [];
  try {
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > 16_000) throw new Error("Browser request exceeds the size limit.");
      chunks.push(chunk);
    }
    const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const operation = queue.then(() => {
      if (res.destroyed) throw new Error("Browser request was cancelled.");
      return operate(input);
    });
    queue = operation.catch(() => {});
    respond(res, 200, await operation);
  } catch (error) {
    respond(res, 400, { error: String(error.message ?? "Browser operation failed.").slice(0, 1200) });
  } finally { pending--; }
});
server.requestTimeout = 10_000;
server.headersTimeout = 5000;
server.listen(4010, "127.0.0.1");

// Close the role browser when its container stops.
async function shutdown() {
  server.close();
  await browser.close();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
