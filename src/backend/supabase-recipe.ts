import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Spec } from "../types.ts";
import { readJson, writeJson } from "../state.ts";
import { isAllowed } from "../sandbox/guard.ts";
import { recommendBackend } from "./recommend.ts";

const BASE = fileURLToPath(new URL("../../recipes/supabase", import.meta.url));
interface Manifest { dependencies: Record<string, string>; files: string[]; authFiles: string[]; storageFiles: string[] }
interface Installed { provider?: "postgres" | "supabase"; files: Record<string, string>; recipes: string[] }
const digest = (body: string) => createHash("sha256").update(body).digest("hex");

// Install the reviewed Supabase source recipe without credentials or remote SQL execution.
export async function prepareSupabaseRecipe(dir: string, spec: Spec, onNote: (note: string) => void = () => {}): Promise<void> {
  const app = join(dir, "app");
  const recordPath = join(dir, ".builder", "recipes.json");
  const existing = readJson<Installed>(recordPath);
  const installed = existing ?? { files: {}, recipes: [] };
  if (existing && installed.provider !== "supabase") {
    onNote("Starter installation deferred: preserve the existing backend and implement the approved data/auth/storage migration explicitly.");
    return;
  }
  const auth = recommendBackend(spec).authentication === "email-password";
  const storage = recommendBackend(spec).storage === "supabase";
  const selected = ["supabase", ...(auth ? ["supabase-auth"] : []), ...(storage ? ["supabase-storage"] : [])];
  if (existing && selected.join(",") !== installed.recipes.join(",")) {
    onNote("Starter installation deferred: implement the approved Supabase auth/storage changes with reviewed migrations, preserving existing policies until then.");
    return;
  }
  const manifest = readJson<Manifest>(join(BASE, "manifest.json"));
  if (!manifest) throw new Error("Maintained Supabase recipe is missing.");
  const files = [...manifest.files, ...(auth ? manifest.authFiles : []), ...(storage ? manifest.storageFiles : [])];
  const writes = new Map<string, string>();
  for (const name of files) {
    if (!isAllowed(name, app) || !isAllowed(name, join(BASE, "files"))) throw new Error("Invalid Supabase recipe path.");
    const body = readFileSync(join(BASE, "files", name), "utf8");
    const target = join(app, name);
    if (existsSync(target)) {
      if (installed.files[name]) continue;
      if (readFileSync(target, "utf8") !== body) {
        onNote(`Starter installation deferred at ${name}: adapt the existing implementation to the approved requirements.`);
        return;
      }
    }
    writes.set(name, body);
  }
  const sqlPath = "supabase/schema.sql";
  if (!installed.files[sqlPath]) {
    const data = readFileSync(join(BASE, "sql", spec.needsAccounts ? "private-items.sql" : "shared-items.sql"), "utf8");
    const bucket = storage ? readFileSync(join(BASE, "sql", "storage.sql"), "utf8") : "";
    if (existsSync(join(app, sqlPath))) {
      onNote("Starter installation deferred: preserve existing Supabase SQL and implement reviewed migrations for the approved requirements.");
      return;
    }
    writes.set(sqlPath, `${data}\n${bucket}`);
  }
  const pkgPath = join(app, "package.json");
  const pkg = readJson<{ dependencies?: Record<string, string>; [key: string]: unknown }>(pkgPath);
  if (!pkg) throw new Error("Application package.json is missing.");
  pkg.dependencies ??= {};
  for (const [name, version] of Object.entries(manifest.dependencies)) {
    if (pkg.dependencies[name] && pkg.dependencies[name] !== version) {
      onNote(`Starter installation deferred: adapt to existing ${name}@${pkg.dependencies[name]} instead of forcing ${version}.`);
      return;
    }
    pkg.dependencies[name] = version;
  }
  for (const [name, body] of writes) {
    const target = join(app, name);
    if (!isAllowed(target, app)) throw new Error(`Unsafe recipe path: ${name}`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
    installed.files[name] = digest(body);
  }
  writeJson(pkgPath, pkg);
  writeJson(recordPath, { ...installed, provider: "supabase", recipes: selected });
}
