import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { join, relative } from "node:path";
import { listFiles } from "../files.ts";
import { loadSpec } from "../state.ts";
import { assertExecution, executionFor } from "../runs/context.ts";
import { ConnectionStore, TEST_SECRET_REF } from "../connections/store.ts";

export type SupabaseEnvironment = "development" | "test" | "production";
export interface SupabaseTarget { url: string; publishableKey: string; schemaHash: string; serviceRoleKeyEnv?: string; resetNonce?: string }
export interface SupabaseConfig { development: SupabaseTarget; test: SupabaseTarget; production: SupabaseTarget }

// Detect the approved backend without granting cloud credentials to generated code.
export function usesSupabase(dir: string): boolean {
  if (!existsSync(join(dir, ".builder", "harness.sqlite")) && !existsSync(join(dir, ".builder", "spec.json"))) return false;
  const spec = loadSpec(dir);
  return spec?.backend?.provider === "supabase" || spec?.backendRequirements?.provider === "supabase";
}

// Fingerprint every application-owned Supabase SQL file before operator acknowledgement.
export function supabaseSchemaHash(dir: string): string {
  const root = join(dir, "app", "supabase");
  const hash = createHash("sha256");
  for (const file of listFiles(root).filter((path) => path.endsWith(".sql"))) {
    if (lstatSync(file).isSymbolicLink()) throw new Error("Supabase SQL cannot contain symlinks.");
    hash.update(relative(root, file)).update("\0").update(readFileSync(file)).update("\0");
  }
  return hash.digest("hex");
}

// Reject administrative credentials wherever public Supabase client configuration is accepted.
export function assertSupabasePublishableKey(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length > 4096 || /[\r\n\s]/.test(value)) throw new Error("Invalid Supabase publishable key.");
  let publicKey = /^sb_publishable_[a-zA-Z0-9_-]+$/.test(value);
  if (!publicKey && value.split(".").length === 3) {
    try { publicKey = JSON.parse(Buffer.from(value.split(".")[1]!, "base64url").toString()).role === "anon"; } catch {}
  }
  if (!publicKey) throw new Error("Use a publishable key or legacy anon key; secret/service-role keys must never reach application environments.");
}

// Validate a host-only Supabase administrative key and report whether it uses the legacy JWT format.
export function assertSupabaseAdminKey(value: unknown): boolean {
  if (typeof value !== "string" || value.length > 4096 || /\s/.test(value)) throw new Error("Invalid Supabase test administrative key.");
  let legacy = false;
  try { legacy = JSON.parse(Buffer.from(value.split(".")[1] ?? "", "base64url").toString()).role === "service_role"; } catch {}
  if (!legacy && !/^sb_secret_[a-zA-Z0-9_-]+$/.test(value)) throw new Error("The test reset credential must be a server secret or legacy service-role key.");
  return legacy;
}

// Validate hosted Supabase targets while keeping disposable tests separate from application data.
export function readSupabaseConfig(dir: string, secrets = new ConnectionStore(dir)): SupabaseConfig {
  const file = join(dir, ".builder", "supabase.json");
  const saved = secrets.read();
  if (saved.disabled?.includes("supabase")) throw new Error("Supabase is disconnected. Configure it in Connections.");
  const connection = saved.supabase;
  let config: SupabaseConfig;
  if (connection) {
    config = { ...connection.targets, test: { ...connection.targets.test, serviceRoleKeyEnv: TEST_SECRET_REF, resetNonce: connection.resetNonce } } as SupabaseConfig;
    if (!connection.testAdminKey) throw new Error("Supabase test requires its administrative key in Connections before verification.");
  } else {
    if (!existsSync(file)) throw new Error("Supabase is unconfigured. Open Connections to configure it; legacy .builder/supabase.json is also supported.");
    if (lstatSync(file).isSymbolicLink()) throw new Error("Supabase configuration must not be a symlink.");
    config = JSON.parse(readFileSync(file, "utf8")) as SupabaseConfig;
  }
  for (const name of ["development", "test", "production"] as const) {
    const target = config[name];
    if (!target || !/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(target.url)) throw new Error(`Supabase ${name} requires an HTTPS hosted project origin.`);
    assertSupabasePublishableKey(target.publishableKey);
    if (typeof target.schemaHash !== "string" || !/^[a-f0-9]{64}$/.test(target.schemaHash)) throw new Error(`Supabase ${name} needs the reviewed schemaHash from /supabase status.`);
  }
  if (config.test.url === config.development.url || config.test.url === config.production.url) throw new Error("Supabase test and application environments must use distinct projects.");
  if (!/^[A-Z][A-Z0-9_]{2,100}$/.test(config.test.serviceRoleKeyEnv ?? "") || !/^[a-zA-Z0-9_-]{24,100}$/.test(config.test.resetNonce ?? "")) {
    throw new Error("Supabase test requires a host-only serviceRoleKeyEnv reference and a unique resetNonce.");
  }
  return config;
}

// Fail closed until the operator applies and acknowledges this exact environment schema.
export function requireSupabase(dir: string, environment: SupabaseEnvironment, secrets?: ConnectionStore): SupabaseTarget {
  const config = readSupabaseConfig(dir, secrets);
  const target = config[environment];
  const hash = supabaseSchemaHash(dir);
  if (target.schemaHash !== hash) throw new Error(`Supabase ${environment} requires an operator-reviewed migration. Use supabase_apply_migration with user approval, or manually apply app/supabase/*.sql and acknowledge schemaHash ${hash} in Connections (or .builder/supabase.json for legacy setup).`);
  return target;
}

// Materialize only public client configuration; administrative keys remain on the host.
export function writeSupabaseRuntime(dir: string, secrets?: ConnectionStore): void {
  assertExecution(dir);
  const config = readSupabaseConfig(dir, secrets);
  const runtime = join(dir, ".builder", "runtime");
  mkdirSync(runtime, { recursive: true, mode: 0o700 });
  for (const environment of ["development", "test"] as const) {
    const target = config[environment];
    const file = join(runtime, `${environment}.env`);
    if (existsSync(file) && lstatSync(file).isSymbolicLink()) throw new Error("Unsafe runtime environment path.");
    writeFileSync(file, `NEXT_PUBLIC_SUPABASE_URL=${target.url}\nNEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=${target.publishableKey}\nSUPABASE_STORAGE_BUCKET=uploads\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
  }
  writeFileSync(join(runtime, "supabase-test-reset.sql"), testResetSql(config.test.resetNonce!), { mode: 0o600 });
  writeFileSync(join(runtime, "supabase-compose.yaml"), "services:\n  web-test:\n    volumes:\n      - ./.builder/supabase-test/app:/app\n      - ./app/node_modules:/app/node_modules\n", { mode: 0o600 });
}

// Generate a test-only reset RPC that requires both service-role access and a matching project marker.
export function testResetSql(nonce: string): string {
  if (!/^[a-zA-Z0-9_-]{24,100}$/.test(nonce)) throw new Error("Invalid test reset marker.");
  return `-- Apply ONLY to the dedicated disposable test project.\nCREATE TABLE IF NOT EXISTS public.harness_test_guard (id boolean PRIMARY KEY DEFAULT true CHECK(id), nonce text NOT NULL);\nALTER TABLE public.harness_test_guard ENABLE ROW LEVEL SECURITY;\nREVOKE ALL ON public.harness_test_guard FROM anon, authenticated;\nINSERT INTO public.harness_test_guard(id, nonce) VALUES (true, '${nonce}') ON CONFLICT(id) DO UPDATE SET nonce=excluded.nonce;\nCREATE OR REPLACE FUNCTION public.harness_verify_test(reset_nonce text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.harness_test_guard WHERE id=true AND nonce=reset_nonce) THEN RAISE EXCEPTION 'Wrong test project marker'; END IF;
END $$;
REVOKE ALL ON FUNCTION public.harness_verify_test(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.harness_verify_test(text) TO service_role;
CREATE OR REPLACE FUNCTION public.harness_reset_test(reset_nonce text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$\nDECLARE t text;\nBEGIN\n  IF NOT EXISTS (SELECT 1 FROM public.harness_test_guard WHERE id=true AND nonce=reset_nonce) THEN RAISE EXCEPTION 'Wrong test project marker'; END IF;\n  FOR t IN SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname='public' AND tablename <> 'harness_test_guard' LOOP\n    EXECUTE format('TRUNCATE TABLE public.%I RESTART IDENTITY CASCADE',t);\n  END LOOP;\n  TRUNCATE TABLE auth.users CONTINUE IDENTITY CASCADE;\nEND $$;\nREVOKE ALL ON FUNCTION public.harness_reset_test(text) FROM PUBLIC, anon, authenticated;\nGRANT EXECUTE ON FUNCTION public.harness_reset_test(text) TO service_role;\n`;
}

// Reset only an explicitly marked test project using a host-only administrative credential.
export async function resetSupabaseTest(dir: string, request = fetch, secrets = new ConnectionStore(dir)): Promise<void> {
  assertExecution(dir);
  const target = requireSupabase(dir, "test", secrets);
  const key = target.serviceRoleKeyEnv === TEST_SECRET_REF
    ? secrets.read().supabase?.testAdminKey : process.env[target.serviceRoleKeyEnv!];
  if (!key || /[\r\n]/.test(key)) throw new Error(`Set host-only ${target.serviceRoleKeyEnv} before Supabase verification.`);
  const legacyServiceKey = assertSupabaseAdminKey(key);
  const signal = executionFor(dir)?.signal;
  const call = async (path: string, body: unknown, optional = false) => {
    const timeout = AbortSignal.timeout(30_000);
    const response = await request(`${target.url}${path}`, { method: "POST", redirect: "error",
      headers: { apikey: key, ...(legacyServiceKey ? { Authorization: `Bearer ${key}` } : {}), "Content-Type": "application/json" }, body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    await response.body?.cancel();
    const phase = path.endsWith("harness_verify_test") ? "test-marker verification" : path.includes("/storage/") ? "test storage cleanup" : "test data cleanup";
    if (!response.ok && !(optional && response.status === 404)) throw new Error(`Supabase test reset failed (${response.status}) during ${phase}. Check test-only reset SQL, marker and credential; no production fallback is allowed.`);
  };
  // Verify the marker before any storage cleanup; the probe RPC does not change data.
  await call("/rest/v1/rpc/harness_verify_test", { reset_nonce: target.resetNonce });
  if (loadSpec(dir)?.backend?.storage === "supabase") await call("/storage/v1/bucket/uploads/empty", {}, true);
  await call("/rest/v1/rpc/harness_reset_test", { reset_nonce: target.resetNonce });
  assertExecution(dir);
}
