import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { compose } from "../sandbox/docker.ts";
import { ensureTestPackages } from "../verify/runner.ts";

interface BrowserOptions {
  projectDir: string;
  role: "builder" | "verifier";
  exec?: typeof compose;
  revision?: () => string;
  onScreenshot?: (result: { data: string; revision: string; role: "builder" | "verifier" }) => void;
  prepare?: () => Promise<void>;
}

interface BrowserResult {
  url?: string;
  snapshot?: string;
  console?: string[];
  network?: string[];
  data?: string;
  error?: string;
}

const locatorProperties = {
  role: Type.Optional(Type.String({ minLength: 1, maxLength: 30 })),
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 300 })),
  label: Type.Optional(Type.String({ minLength: 1, maxLength: 300 })),
};

// Create role-isolated semantic browser tools backed by a persistent Playwright service.
export function createBrowserTools(o: BrowserOptions): ToolDefinition<any, any>[] {
  const exec = o.exec ?? compose;
  const service = `browser-${o.role}`;
  let ready: Promise<void> | undefined;

  // Prepare application dependencies and start the persistent role browser once.
  async function start(signal?: AbortSignal): Promise<void> {
    await o.prepare?.();
    if (!ready) {
      ready = (async () => {
        await ensureTestPackages(o.projectDir, (dir, args, opts) => exec(dir, args, { ...opts, signal }));
        const result = await exec(o.projectDir, ["up", "-d", "--force-recreate", service], { signal, timeoutMs: 60_000 });
        if (result.code !== 0) throw new Error(`Could not start ${service}: ${result.output.slice(-1200)}`);
      })().catch((error) => { ready = undefined; throw error; });
    }
    await ready;
  }

  // Send one validated operation and attach its source revision to the evidence.
  async function operate(operation: string, params: Record<string, unknown>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (operation === "open") {
      if (typeof params.path !== "string" || !params.path.startsWith("/") || params.path.length > 2000) throw new Error("Give an application path beginning with '/'.");
      const base = new URL(o.role === "builder" ? "http://web-dev:3000" : "http://web-test:3000");
      if (new URL(params.path, base).origin !== base.origin) throw new Error("Only paths within the application preview are allowed.");
    }
    if (operation === "click" || operation === "fill") {
      const label = typeof params.label === "string" && params.label.trim() && params.label.length <= 300;
      const role = typeof params.role === "string" && params.role.trim() && params.role.length <= 30;
      const name = typeof params.name === "string" && params.name.trim() && params.name.length <= 300;
      if (label ? params.role !== undefined || params.name !== undefined : !role || !name) throw new Error("Use either a label or an element role and name.");
      if (operation === "fill" && (typeof params.value !== "string" || params.value.length > 10_000)) throw new Error("Fill value must be text up to 10000 characters.");
    }
    await start(signal);
    signal?.throwIfAborted();
    const revision = o.revision?.() ?? "unknown";
    const response = await exec(o.projectDir, ["exec", "-T", service, "node", "browser-client.mjs", JSON.stringify({ ...params, operation, revision })],
      { signal, timeoutMs: 40_000, maxOutputChars: 3_000_000 });
    let result: BrowserResult;
    try { result = JSON.parse(response.output); }
    catch { throw new Error(`Invalid response from ${service} (exit ${response.code}).`); }
    if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error(`Invalid response from ${service}.`);
    if (response.code !== 0 || result.error) throw new Error(`Browser operation failed: ${String(result.error ?? `exit ${response.code}`).slice(0, 1200)}`);
    const content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [];
    if (operation === "screenshot") {
      if (typeof result.data !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(result.data) || result.data.length > 2_700_000) throw new Error("Invalid or oversized browser screenshot.");
      const image = Buffer.from(result.data, "base64");
      if (image.length > 2_000_000 || !image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error("Invalid or oversized PNG screenshot.");
      o.onScreenshot?.({ data: result.data, revision, role: o.role });
      content.push({ type: "image", data: result.data, mimeType: "image/png" });
    }
    const evidence = {
      url: String(result.url ?? "").slice(0, 2000), snapshot: String(result.snapshot ?? "").slice(0, 6000),
      console: Array.isArray(result.console) ? result.console.slice(-8).map((line) => String(line).slice(0, 300)) : [],
      network: Array.isArray(result.network) ? result.network.slice(-8).map((line) => String(line).slice(0, 300)) : [],
    };
    content.push({ type: "text", text: `Browser evidence (${o.role}, revision ${revision}):\n${JSON.stringify(evidence).slice(0, 14_000)}` });
    return { content, details: { revision, role: o.role } };
  }

  return [
    defineTool({
      name: "browser_open", label: "Open application page", description: "Open a path within this role's application preview, preserving browser session state.",
      parameters: Type.Object({ path: Type.String({ minLength: 1, maxLength: 2000 }) }, { additionalProperties: false }),
      execute: (_id, params, signal) => operate("open", params, signal),
    }),
    defineTool({
      name: "browser_click", label: "Click application element", description: "Click an element by its exact accessible role/name or label. No arbitrary selectors.",
      parameters: Type.Object(locatorProperties, { additionalProperties: false }),
      execute: (_id, params, signal) => operate("click", params, signal),
    }),
    defineTool({
      name: "browser_fill", label: "Fill application input", description: "Fill an input by its exact accessible role/name or label.",
      parameters: Type.Object({ ...locatorProperties, value: Type.String({ maxLength: 10_000 }) }, { additionalProperties: false }),
      execute: (_id, params, signal) => operate("fill", params, signal),
    }),
    defineTool({
      name: "browser_inspect", label: "Inspect application browser", description: "Inspect accessible page content and recent browser console/network errors.",
      parameters: Type.Object({}, { additionalProperties: false }),
      execute: (_id, _params, signal) => operate("inspect", {}, signal),
    }),
    defineTool({
      name: "browser_screenshot", label: "Screenshot application", description: "Capture the current application viewport with its source revision and browser evidence.",
      parameters: Type.Object({}, { additionalProperties: false }),
      execute: (_id, _params, signal) => operate("screenshot", {}, signal),
    }),
  ];
}
