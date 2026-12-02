import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { describe, expect, it } from "vitest";

// Load the shipped browser diagnostics with real assertions and an event-only page double.
function diagnostics() {
  const source = readFileSync("template/e2e/fixtures.ts", "utf8")
    .replace('import { expect, type Page, test as base } from "@playwright/test";', "const { expect, base } = injected;")
    .replace("export const test =", "const test =")
    .replace("export { expect };", "");
  return new Function("injected", stripTypeScriptTypes(source) + "\nreturn test;")({ expect, base: { extend: (fixtures: unknown) => fixtures } });
}

// Emit browser-style HTTP and console evidence without launching Chromium for guard tests.
function page() {
  const events = new Map<string, Function>();
  return { events, url: () => "http://web-test:3000/sign-in", on: (name: string, handler: Function) => events.set(name, handler),
    goto: async () => {}, reload: async () => {} };
}

// Exercise the same fixture lifecycle Playwright uses, including teardown assertions.
async function run(options: { declare?: boolean; status?: number; response?: boolean; origin?: string; text?: string; count?: number } = {}) {
  const fixture = diagnostics();
  const browser = page();
  const status = options.status ?? 401;
  const url = `${options.origin ?? "http://web-test:3000"}/api/auth/sign-in/email`;
  await fixture.httpErrors({}, async (httpErrors: unknown[]) => {
    await fixture.expectHttpError({ httpErrors }, async (declare: Function) => {
      if (options.declare !== false) declare("/api/auth/sign-in/email", status);
      await fixture.page({ page: browser, httpErrors }, async () => {
        if (options.response !== false) for (let i = 0; i < (options.count ?? 1); i++) browser.events.get("response")!({ status: () => status, url: () => url });
        browser.events.get("console")!({ type: () => "error", location: () => ({ url }),
          text: () => options.text ?? `Failed to load resource: the server responded with a status of ${status} (UNAUTHORIZED)` });
      });
    });
  });
}

describe("explicit browser denial expectations", () => {
  it("allows one declared same-origin 401 while still requiring its real response", async () => {
    await expect(run()).resolves.toBeUndefined();
  });
  it("keeps undeclared HTTP failures fatal", async () => {
    await expect(run({ declare: false })).rejects.toThrow();
  });
  it("never allows a server error to be declared", async () => {
    await expect(run({ status: 500 })).rejects.toThrow("Only an explicit application API 4xx");
  });
  it("does not suppress another origin's errors", async () => {
    await expect(run({ origin: "https://elsewhere.example" })).rejects.toThrow();
  });
  it("rejects an expectation with no response or repeated denials", async () => {
    await expect(run({ response: false })).rejects.toThrow("Expected exactly one");
    await expect(run({ count: 2 })).rejects.toThrow("Expected exactly one");
  });
  it("does not suppress application console errors mentioning an expected status", async () => {
    await expect(run({ text: "Application error: failed registration 401" })).rejects.toThrow();
  });
});
