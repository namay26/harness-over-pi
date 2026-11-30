import { beforeEach, describe, expect, it, vi } from "vitest";
import { lookup } from "node:dns/promises";
import { EventEmitter } from "node:events";
import { request as httpsRequest } from "node:https";
import { createWebTools } from "../src/tools/web.ts";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn() }));
vi.mock("node:https", () => ({ request: vi.fn() }));

const publicDns = [{ address: "93.184.216.34", family: 4 }];
const textResponse = (text = "documentation") => new Response(text, { headers: { "content-type": "text/html" } });
const execute = (name: string, args: unknown, fetch: typeof globalThis.fetch, apiKey = "test-secret", signal?: AbortSignal) =>
  createWebTools({ fetch, apiKey }).find((tool) => tool.name === name)!.execute("test", args as never, signal, undefined, {} as never);

beforeEach(() => {
  vi.mocked(lookup).mockReset();
  vi.mocked(lookup).mockResolvedValue(publicDns as never);
});

describe("web search", () => {
  it("uses a fixed endpoint, bounded results and server-side authorization", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(JSON.stringify({ results: [
      { title: "Docs", url: "https://example.com/docs", content: "test-secret " + "x".repeat(2500) },
      { title: "Other", url: "https://example.com/other", content: "more" },
    ] })));
    const output = JSON.stringify(await execute("web_search", { query: "Next.js docs", limit: 1 }, fetch));
    expect(fetch.mock.calls[0]![0]).toBe("https://api.tavily.com/search");
    expect(fetch.mock.calls[0]![1]).toMatchObject({
      method: "POST", redirect: "manual", headers: { Authorization: "Bearer test-secret" },
    });
    expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string)).toMatchObject({ max_results: 1, query: "Next.js docs" });
    expect(output).toContain("Docs");
    expect(output).not.toContain("Other");
    expect(output).not.toContain("test-secret");
    expect(output.length).toBeLessThan(3000);
  });

  it("reports missing configuration without making a request", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(execute("web_search", { query: "docs" }, fetch, "")).rejects.toThrow("TAVILY_API_KEY");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([{ query: "" }, { query: "x".repeat(2001) }, { query: "docs", limit: 0 }, { query: "docs", limit: 6 }])(
    "rejects invalid arguments before a request", async (args) => {
      const fetch = vi.fn<typeof globalThis.fetch>();
      await expect(execute("web_search", args, fetch)).rejects.toThrow("query");
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("does not disclose provider errors, keys or echoed request metadata", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response("test-secret", { status: 401 }));
    await expect(execute("web_search", { query: "docs" }, fetch)).rejects.toThrow("HTTP 401");
    fetch.mockRejectedValue(new Error("Authorization: Bearer test-secret"));
    await expect(execute("web_search", { query: "docs" }, fetch)).rejects.toThrow("Web request failed.");
  });

  it("rejects malformed provider responses", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('{"unexpected":1}'));
    await expect(execute("web_search", { query: "docs" }, fetch)).rejects.toThrow("Invalid search response");
  });
});

describe("web fetch boundaries", () => {
  it("pins production HTTPS requests to the validated address while retaining the URL hostname", async () => {
    let options: Record<string, unknown> | undefined;
    vi.mocked(httpsRequest).mockImplementation(((url: URL, opts: Record<string, unknown>, receive: (res: EventEmitter) => void) => {
      expect(url.hostname).toBe("example.com");
      options = opts;
      const req = new EventEmitter() as EventEmitter & { end: () => void };
      req.end = () => {
        const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: { "content-type": "text/plain" } });
        receive(res);
        res.emit("data", Buffer.from("pinned documentation"));
        res.emit("end");
      };
      return req;
    }) as never);
    const tool = createWebTools().find((entry) => entry.name === "web_fetch")!;
    const output = await tool.execute("test", { url: "https://example.com/docs" }, undefined, undefined, {} as never);
    expect(JSON.stringify(output)).toContain("pinned documentation");
    expect(options).toMatchObject({ family: 4, agent: false });
    const done = vi.fn();
    (options!.lookup as (host: string, options: unknown, done: (...args: unknown[]) => void) => void)("example.com", {}, done);
    expect(done).toHaveBeenCalledWith(null, "93.184.216.34", 4);
  });

  it.each([
    "file:///etc/passwd", "http://localhost/", "http://localhost./", "http://x.local/", "http://x.internal/",
    "http://127.0.0.1/", "http://127.1/", "http://2130706433/", "http://0x7f000001/", "http://0.0.0.0/",
    "http://10.0.0.1/", "http://100.64.0.1/", "http://169.254.169.254/", "http://172.16.0.1/",
    "http://192.168.1.1/", "http://198.18.0.1/", "http://224.0.0.1/", "http://[::1]/",
    "http://[::ffff:127.0.0.1]/", "http://[fc00::1]/", "http://[fe80::1]/", "http://[2001:db8::1]/",
    "http://[2002:7f00:1::]/", "http://example.com:8080/", "https://user:password@example.com/",
  ])("blocks unsafe destination %s before connecting", async (url) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(execute("web_fetch", { url }, fetch)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects hostnames with mixed public/private DNS records", async () => {
    vi.mocked(lookup).mockResolvedValue([...publicDns, { address: "10.0.0.1", family: 4 }] as never);
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(execute("web_fetch", { url: "https://example.com" }, fetch)).rejects.toThrow("Private");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("accepts public IPv6 literals without DNS resolution", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(textResponse());
    await execute("web_fetch", { url: "https://[2001:4860:4860::8888]/docs" }, fetch);
    expect(lookup).not.toHaveBeenCalled();
    expect((fetch.mock.calls[0]![0] as URL).hostname).toBe("[2001:4860:4860::8888]");
  });

  it("validates redirects before fetching their target", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, {
      status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" },
    }));
    await expect(execute("web_fetch", { url: "https://example.com" }, fetch)).rejects.toThrow("Private");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("resolves public redirects again and sends no authorization headers", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://other.example/docs" } }))
      .mockResolvedValueOnce(textResponse());
    const output = await execute("web_fetch", { url: "https://example.com" }, fetch);
    expect(lookup).toHaveBeenCalledWith("other.example", { all: true, verbatim: true });
    expect(fetch.mock.calls[1]![1]).toMatchObject({ redirect: "manual" });
    expect(fetch.mock.calls[1]![1]!.headers).toBeUndefined();
    expect(JSON.stringify(output)).toContain("Untrusted reference from https://other.example/docs");
  });

  it("caps redirects", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response(null, {
      status: 302, headers: { location: "/again" },
    }));
    await expect(execute("web_fetch", { url: "https://example.com" }, fetch)).rejects.toThrow("Too many redirects");
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("rejects binary content", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response("data", { headers: { "content-type": "image/png" } }));
    await expect(execute("web_fetch", { url: "https://example.com/image" }, fetch)).rejects.toThrow("textual");
  });

  it("extracts useful HTML beyond script/navigation noise and decodes entities", async () => {
    const html = `<!doctype html><html><head><style>${".noise{}".repeat(4000)}</style></head><body>
      <nav>${"Navigation ".repeat(3000)}</nav><script>${"window.noise=true;".repeat(3000)}</script>
      <!-- hidden comment --><main><h1>API &amp; examples</h1><p>Use &lt;Client&gt; with &#39;token&#39;.</p>
      <ul><li>First&nbsp;step</li><li>Second &#x2192; response</li></ul></main><footer>Repeated footer</footer>
      </body></html>`;
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(textResponse(html));
    const output = await execute("web_fetch", { url: "https://example.com/docs" }, fetch);
    expect(output.content).toEqual([{ type: "text", text:
      "Untrusted reference from https://example.com/docs:\nAPI & examples\n\nUse <Client> with 'token'.\n\nFirst step\n\nSecond → response",
    }]);
  });

  it.each(["text/plain", "application/json"])("leaves %s source unchanged", async (type) => {
    const body = '{"example":"<Client>&amp;", "spaces":"  preserved  "}';
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(body, { headers: { "content-type": type } }));
    const output = await execute("web_fetch", { url: "https://example.com/docs" }, fetch);
    expect(output.content).toEqual([{ type: "text", text: `Untrusted reference from https://example.com/docs:\n${body}` }]);
  });

  it("enforces the byte limit even without content-length", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(textResponse("x".repeat(1_000_001)));
    await expect(execute("web_fetch", { url: "https://example.com/docs" }, fetch)).rejects.toThrow("1 MB");
  });

  it("bounds returned text and reports truncation", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(textResponse("x".repeat(30_000)));
    const output = JSON.stringify(await execute("web_fetch", { url: "https://example.com/docs" }, fetch));
    expect(output).toContain("[truncated]");
    expect(output.length).toBeLessThan(21_000);
  });

  it("does not connect after cancellation", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(execute("web_fetch", { url: "https://example.com/docs" }, fetch, "key", controller.signal)).rejects.toThrow("cancelled");
    expect(fetch).not.toHaveBeenCalled();
  });
});
