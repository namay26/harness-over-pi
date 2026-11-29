import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { supabaseSchemaHash } from "../src/backend/supabase.ts";
import { resetTestApp } from "../src/sandbox/testApp.ts";
import { projectDir } from "./fakes.ts";

// Prepare separate hosted targets without contacting Supabase or Docker.
function setup() {
  const dir = projectDir();
  mkdirSync(join(dir, ".builder"), { recursive: true });
  mkdirSync(join(dir, "app", "supabase"), { recursive: true });
  writeFileSync(join(dir, "app", "supabase", "schema.sql"), "CREATE TABLE examples(id uuid);");
  writeFileSync(join(dir, "app", "package.json"), JSON.stringify({ name: "isolated-test" }));
  writeFileSync(join(dir, "app", "page.tsx"), "export default function Page() { return 'example'; }");
  mkdirSync(join(dir, "app", ".next"), { recursive: true });
  writeFileSync(join(dir, "app", ".next", "development-build"), "development-project");
  writeFileSync(join(dir, ".builder", "spec.json"), JSON.stringify({ backend: { provider: "supabase", storage: "supabase" } }));
  const schemaHash = supabaseSchemaHash(dir);
  const target = (name: string) => ({ url: `https://${name}.supabase.co`, publishableKey: `sb_publishable_${name}`, schemaHash });
  writeFileSync(join(dir, ".builder", "supabase.json"), JSON.stringify({
    development: target("development"), production: target("production"),
    test: { ...target("isolated-test"), serviceRoleKeyEnv: "TEST_SUPABASE_SECRET", resetNonce: "isolated_test_marker_123456789" },
  }));
  vi.stubEnv("TEST_SUPABASE_SECRET", "sb_secret_host_only");
  const request = vi.fn(async (_url: RequestInfo | URL, _options?: RequestInit) => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", request);
  return { dir, request };
}

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("Supabase test build integration", () => {
  it("resets only the test project and builds a separate source copy with test public configuration", async () => {
    const { dir, request } = setup();
    const calls: string[][] = [];
    const exec = async (_dir: string, args: string[]) => {
      calls.push(args);
      if (args.includes("supabase-test-build")) {
        const copy = join(dir, ".builder", "supabase-test", "app");
        expect(readFileSync(join(copy, "page.tsx"), "utf8")).toContain("example");
        expect(existsSync(join(copy, ".next", "development-build"))).toBe(false);
        const env = readFileSync(join(dir, ".builder", "runtime", "test.env"), "utf8");
        expect(env).toContain("https://isolated-test.supabase.co");
        expect(env).not.toMatch(/https:\/\/(?:development|production)\.supabase|sb_secret_/);
        mkdirSync(join(copy, ".next"), { recursive: true });
        writeFileSync(join(copy, ".next", "test-build"), "isolated-test-project");
      }
      return { code: 0, output: "" };
    };
    await resetTestApp(dir, exec);
    expect(calls).toEqual([
      ["run", "--rm", "-T", "supabase-test-build"],
      ["up", "-d", "--wait", "--force-recreate", "web-test"],
    ]);
    expect(calls.flat().join(" ")).not.toMatch(/drizzle|psql/);
    expect(request.mock.calls.map(([url]) => String(url))).toEqual([
      "https://isolated-test.supabase.co/rest/v1/rpc/harness_verify_test",
      "https://isolated-test.supabase.co/storage/v1/bucket/uploads/empty",
      "https://isolated-test.supabase.co/rest/v1/rpc/harness_reset_test",
    ]);
    expect(readFileSync(join(dir, "app", ".next", "development-build"), "utf8")).toBe("development-project");
    expect(existsSync(join(dir, "app", ".next", "test-build"))).toBe(false);
    const overlay = readFileSync(join(dir, ".builder", "runtime", "supabase-compose.yaml"), "utf8");
    expect(overlay).toContain("./.builder/supabase-test/app:/app");
  });

  it("does not start the test server after an isolated build failure", async () => {
    const { dir } = setup();
    const exec = vi.fn(async (_dir: string, _args: string[]) => ({ code: 1, output: "failed" }));
    await expect(resetTestApp(dir, exec)).rejects.toThrow("isolated Supabase test app");
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec.mock.calls[0]?.[1]).toEqual(["run", "--rm", "-T", "supabase-test-build"]);
  });
});
