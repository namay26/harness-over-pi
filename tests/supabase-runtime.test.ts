import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi, afterEach } from "vitest";
import { readSupabaseConfig, requireSupabase, resetSupabaseTest, supabaseSchemaHash, writeSupabaseRuntime } from "../src/backend/supabase.ts";
import { projectDir } from "./fakes.ts";

// Create distinct operator-managed targets without connecting to a real project.
function setup() {
  const dir = projectDir();
  mkdirSync(join(dir, ".builder"), { recursive: true });
  mkdirSync(join(dir, "app", "supabase"), { recursive: true });
  writeFileSync(join(dir, "app", "supabase", "schema.sql"), "CREATE TABLE example(id uuid);");
  const schemaHash = supabaseSchemaHash(dir);
  const target = (name: string) => ({ url: `https://${name}.supabase.co`, publishableKey: `sb_publishable_${name}`, schemaHash });
  const config = { development: target("dev-project"), test: { ...target("test-project"), serviceRoleKeyEnv: "TEST_SUPABASE_SECRET", resetNonce: "test_marker_that_is_long_enough_123" }, production: target("prod-project") };
  const save = () => writeFileSync(join(dir, ".builder", "supabase.json"), JSON.stringify(config));
  save();
  return { dir, config, save };
}

afterEach(() => vi.unstubAllEnvs());
describe("Supabase runtime isolation", () => {
  it("allows development and production to share a project while retaining isolated tests", () => {
    const s = setup();
    s.config.production = { ...s.config.development };
    s.save();
    const config = readSupabaseConfig(s.dir);
    expect(config.production.url).toBe(config.development.url);
    expect(config.test.url).not.toBe(config.production.url);
    expect(requireSupabase(s.dir, "production").url).toBe(config.development.url);
  });

  it("rejects shared environments and privileged client keys", () => {
    const s = setup();
    s.config.test.url = s.config.production.url;
    s.save();
    expect(() => readSupabaseConfig(s.dir)).toThrow("distinct projects");
    s.config.test.url = "https://test-project.supabase.co";
    s.config.development.publishableKey = "sb_secret_not_public";
    s.save();
    expect(() => readSupabaseConfig(s.dir)).toThrow("publishable key");
  });

  it("requires explicit acknowledgement of the actual SQL for each environment", () => {
    const s = setup();
    expect(requireSupabase(s.dir, "production").url).toContain("prod-project");
    writeFileSync(join(s.dir, "app", "supabase", "schema.sql"), "CREATE TABLE changed(id uuid);");
    expect(() => requireSupabase(s.dir, "development")).toThrow("operator-reviewed migration");
    expect(() => requireSupabase(s.dir, "test")).toThrow("operator-reviewed migration");
    expect(() => requireSupabase(s.dir, "production")).toThrow("operator-reviewed migration");
  });

  it("materializes only public configuration and a test-only guarded setup script", () => {
    const s = setup();
    vi.stubEnv("TEST_SUPABASE_SECRET", "sb_secret_never_in_container");
    writeSupabaseRuntime(s.dir);
    const dev = readFileSync(join(s.dir, ".builder", "runtime", "development.env"), "utf8");
    const test = readFileSync(join(s.dir, ".builder", "runtime", "test.env"), "utf8");
    expect(dev).toContain(s.config.development.url);
    expect(test).toContain(s.config.test.url);
    expect(dev + test).not.toMatch(/sb_secret_|resetNonce|serviceRole/);
    const sql = readFileSync(join(s.dir, ".builder", "runtime", "supabase-test-reset.sql"), "utf8");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.harness_reset_test(text) FROM PUBLIC, anon, authenticated");
    expect(sql).toContain(s.config.test.resetNonce);
    expect(sql).toContain("harness_verify_test");
    expect(sql).toContain("TRUNCATE TABLE auth.users CONTINUE IDENTITY CASCADE");
    expect(sql).not.toContain("TRUNCATE TABLE auth.users RESTART IDENTITY");
    expect(readFileSync(join(s.dir, ".builder", "runtime", "supabase-compose.yaml"), "utf8")).toContain("supabase-test/app:/app");
  });

  it("probes the test marker before cleanup and never falls back to another project", async () => {
    const s = setup();
    vi.stubEnv("TEST_SUPABASE_SECRET", "sb_secret_test_key");
    const request = vi.fn(async (_url: RequestInfo | URL, _options?: RequestInit) => new Response(null, { status: 403 }));
    await expect(resetSupabaseTest(s.dir, request)).rejects.toThrow("test reset failed");
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[0]).toBe(`${s.config.test.url}/rest/v1/rpc/harness_verify_test`);
  });

  it("resets the explicitly configured test project after marker confirmation", async () => {
    const s = setup();
    vi.stubEnv("TEST_SUPABASE_SECRET", "sb_secret_test_key");
    const calls: { url: string; options?: RequestInit }[] = [];
    await resetSupabaseTest(s.dir, async (url, options) => { calls.push({ url: String(url), options }); return new Response(null, { status: 204 }); });
    expect(calls.map((call) => call.url)).toEqual([`${s.config.test.url}/rest/v1/rpc/harness_verify_test`, `${s.config.test.url}/rest/v1/rpc/harness_reset_test`]);
    expect(calls[1]?.options?.body).toBe(JSON.stringify({ reset_nonce: s.config.test.resetNonce }));
    expect(calls.every((call) => call.options?.redirect === "error")).toBe(true);
  });
});
