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
export async function prepareSupabaseRecipe(dir: string, spec: Spec): Promise<void> {
  const app = join(dir, "app");
  const recordPath = join(dir, ".builder", "recipes.json");
  const existing = readJson<Installed>(recordPath);
  const installed = existing ?? { files: {}, recipes: [] };
  if (existing && installed.provider !== "supabase") throw new Error("Changing an existing Postgres backend to Supabase requires an explicit data/auth/storage migration; use a new project.");
  const auth = spec.needsAccounts;
  const storage = recommendBackend(spec).storage === "supabase";
  const selected = ["supabase", ...(auth ? ["supabase-auth"] : []), ...(storage ? ["supabase-storage"] : [])];
  if (existing && selected.join(",") !== installed.recipes.join(",")) {
    throw new Error("Changing existing Supabase authentication or storage requires an explicit migration; the maintained recipe will not rewrite its policies.");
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
      if (readFileSync(target, "utf8") !== body) throw new Error(`Recipe conflict at ${name}; migrate the existing auth/storage implementation explicitly.`);
    }
    writes.set(name, body);
  }
  const sqlPath = "supabase/schema.sql";
  if (!installed.files[sqlPath]) {
    const data = readFileSync(join(BASE, "sql", auth ? "private-items.sql" : "shared-items.sql"), "utf8");
    const bucket = storage ? readFileSync(join(BASE, "sql", "storage.sql"), "utf8") : "";
    if (existsSync(join(app, sqlPath))) throw new Error("Existing Supabase SQL must be reviewed and migrated explicitly.");
    writes.set(sqlPath, `${data}\n${bucket}`);
  }
  const pkgPath = join(app, "package.json");
  const pkg = readJson<{ dependencies?: Record<string, string>; [key: string]: unknown }>(pkgPath);
  if (!pkg) throw new Error("Application package.json is missing.");
  pkg.dependencies ??= {};
  for (const [name, version] of Object.entries(manifest.dependencies)) {
    if (pkg.dependencies[name] && pkg.dependencies[name] !== version) throw new Error(`Supabase recipe requires ${name}@${version}; migrate this dependency explicitly.`);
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
