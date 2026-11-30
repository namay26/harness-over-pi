import { describe, expect, it, vi } from "vitest";
import { createBrowserTools } from "../src/tools/browser.ts";
import type { ComposeOptions } from "../src/sandbox/docker.ts";
import { projectDir } from "./fakes.ts";

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]).toString("base64");

// Exercise browser tools through a fake container transport.
function setup(role: "builder" | "verifier" = "builder", response = { code: 0, output: JSON.stringify({ url: "http://web-dev:3000/", snapshot: "- button 'Save'", console: [], network: [] }) }) {
  const calls: { args: string[]; options?: ComposeOptions }[] = [];
  const prepare = vi.fn(async () => {});
  const onScreenshot = vi.fn();
  const exec = vi.fn(async (_dir: string, args: string[], options?: ComposeOptions) => {
    calls.push({ args, options });
    return args[0] === "exec" ? response : { code: 0, output: "ready" };
  });
  const tools = createBrowserTools({ projectDir: projectDir(), role, exec, revision: () => "revision-7", prepare, onScreenshot });
  const call = (name: string, params: unknown = {}, signal?: AbortSignal) => {
    const tool = tools.find((entry) => entry.name === name)!;
    return tool.execute("id", params as never, signal, undefined, {} as never);
  };
  return { tools, calls, call, prepare, onScreenshot, exec };
}

describe("persistent browser tools", () => {
  it.each(["builder", "verifier"] as const)("routes %s operations to its dedicated role service", async (role) => {
    const b = setup(role);
    const result = await b.call("browser_open", { path: "/habits" });
    expect(b.calls.some(({ args }) => args.join(" ") === `up -d --force-recreate browser-${role}`)).toBe(true);
    const operation = b.calls.find(({ args }) => args[0] === "exec")!;
    expect(operation.args.slice(0, 5)).toEqual(["exec", "-T", `browser-${role}`, "node", "browser-client.mjs"]);
    expect(JSON.parse(operation.args[5]!)).toEqual({ operation: "open", path: "/habits", revision: "revision-7" });
    expect(JSON.stringify(result)).toContain("revision-7");
    expect(JSON.stringify(result)).toContain("button 'Save'");
  });

  it("starts the role service once while checking preview readiness before each operation", async () => {
    const b = setup();
    await b.call("browser_open", { path: "/" });
    await b.call("browser_click", { role: "button", name: "Save" });
    expect(b.calls.filter(({ args }) => args[0] === "up")).toHaveLength(1);
    expect(b.prepare).toHaveBeenCalledTimes(2);
  });

  it("recreates the verifier browser for a new toolset instead of retaining old login state", async () => {
    const project = projectDir();
    const exec = vi.fn(async (_dir: string, args: string[]) => ({
      code: 0, output: args[0] === "exec" ? JSON.stringify({ url: "http://web-test:3000/" }) : "ready",
    }));
    for (let session = 0; session < 2; session++) {
      const tools = createBrowserTools({ projectDir: project, role: "verifier", exec });
      await tools[0]!.execute("id", { path: "/" }, undefined, undefined, {} as never);
    }
    expect(exec.mock.calls.filter(([, args]) => args[0] === "up").map(([, args]) => args)).toEqual([
      ["up", "-d", "--force-recreate", "browser-verifier"],
      ["up", "-d", "--force-recreate", "browser-verifier"],
    ]);
  });

  it.each(["https://outside.example/", "//outside.example/", "/\\outside.example/", "relative"])("rejects external or malformed path %s before starting containers", async (path) => {
    const b = setup();
    await expect(b.call("browser_open", { path })).rejects.toThrow();
    expect(b.exec).not.toHaveBeenCalled();
  });

  it("uses semantic locators and preserves fill values as data", async () => {
    const b = setup();
    await b.call("browser_fill", { label: "Note", value: "`echo bad`\n$(touch bad)" });
    const operation = b.calls.find(({ args }) => args[0] === "exec")!;
    expect(JSON.parse(operation.args[5]!)).toEqual({ operation: "fill", label: "Note", value: "`echo bad`\n$(touch bad)", revision: "revision-7" });
    await expect(b.call("browser_click", { selector: "body" })).rejects.toThrow("label");
    await expect(b.call("browser_click", { label: "Save", role: "button", name: "Save" })).rejects.toThrow("label");
    await expect(b.call("browser_fill", { label: "Note", value: "x".repeat(10_001) })).rejects.toThrow("10000");
  });

  it("passes cancellation through to container operations", async () => {
    const b = setup();
    const abort = new AbortController();
    await b.call("browser_inspect", {}, abort.signal);
    expect(b.calls.every(({ options }) => options?.signal === abort.signal)).toBe(true);
    abort.abort();
    const count = b.calls.length;
    await expect(b.call("browser_open", { path: "/" }, abort.signal)).rejects.toThrow();
    expect(b.calls).toHaveLength(count);
  });

  it("returns PNG image content and notifies the review layer with the matching revision", async () => {
    const b = setup("verifier", { code: 0, output: JSON.stringify({ data: png, url: "http://web-test:3000/", snapshot: "page", console: ["error: failed"], network: ["500 /api"] }) });
    const result = await b.call("browser_screenshot");
    expect(result.content[0]).toEqual({ type: "image", mimeType: "image/png", data: png });
    expect(result.details).toEqual({ revision: "revision-7", role: "verifier" });
    expect(b.onScreenshot).toHaveBeenCalledWith({ data: png, revision: "revision-7", role: "verifier" });
    expect(JSON.stringify(result.content[1])).toContain("500 /api");
    expect(b.calls.find(({ args }) => args[0] === "exec")!.options).toMatchObject({ timeoutMs: 40_000, maxOutputChars: 3_000_000 });
  });

  it.each(["not-base64!", Buffer.from("not a PNG").toString("base64"), "A".repeat(2_700_001)])("rejects invalid or oversized screenshots", async (data) => {
    const b = setup("builder", { code: 0, output: JSON.stringify({ data }) });
    await expect(b.call("browser_screenshot")).rejects.toThrow(/screenshot/i);
    expect(b.onScreenshot).not.toHaveBeenCalled();
  });

  it("reports service and protocol failures without accepting them as evidence", async () => {
    const b = setup("builder", { code: 1, output: JSON.stringify({ error: "Element not found" }) });
    await expect(b.call("browser_click", { role: "button", name: "Save" })).rejects.toThrow("Element not found");
    const malformed = setup("builder", { code: 0, output: "truncated JSON" });
    await expect(malformed.call("browser_inspect")).rejects.toThrow("Invalid response");
  });

  it("retries startup after a failed service start", async () => {
    const b = setup();
    b.exec.mockImplementationOnce(async () => ({ code: 0, output: "installed" }));
    b.exec.mockImplementationOnce(async () => ({ code: 1, output: "daemon unavailable" }));
    await expect(b.call("browser_open", { path: "/" })).rejects.toThrow("daemon unavailable");
    await expect(b.call("browser_open", { path: "/" })).resolves.toBeDefined();
    expect(b.calls.filter(({ args }) => args[0] === "up")).toHaveLength(1);
  });
});
