import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import type { Spec } from "../types.ts";
import { readJson, writeJson } from "../state.ts";
import { isAllowed } from "../sandbox/guard.ts";
import { recommendBackend } from "./recommend.ts";
import { ensureBackendRuntime } from "./runtime.ts";
import { prepareSupabaseRecipe } from "./supabase-recipe.ts";

const RECIPES = fileURLToPath(new URL("../../recipes", import.meta.url));
interface Manifest { dependencies: Record<string, string>; files: string[] }
interface Installed { provider?: "postgres" | "supabase"; files: Record<string, string>; recipes: string[] }
const digest = (body: string) => createHash("sha256").update(body).digest("hex");

// Materialize selected recipes after approval without overwriting existing app customizations.
export async function prepareBackend(dir: string, spec: Spec): Promise<void> {
  const backend = recommendBackend(spec);
  if (backend.unsupported.length) throw new Error(`Unsupported backend requirements:\n${backend.unsupported.join("\n")}`);
  if (backend.provider === "supabase") return prepareSupabaseRecipe(dir, spec);
  ensureBackendRuntime(dir);
  const selected = [
    ...(backend.authentication === "email-password" ? ["auth"] : []),
    ...(backend.storage === "local" ? ["storage"] : []),
  ];
  const app = join(dir, "app");
  const recordPath = join(dir, ".builder", "recipes.json");
  const installed = readJson<Installed>(recordPath) ?? { files: {}, recipes: [] };
  if (installed.provider === "supabase") throw new Error("Changing an existing Supabase backend to Postgres requires an explicit data/auth/storage migration; use a new project.");
  const writes = new Map<string, string>();
  const dependencies: Record<string, string> = {};
  for (const recipe of selected) {
    const base = join(RECIPES, recipe);
    const manifest = readJson<Manifest>(join(base, "manifest.json"));
    if (!manifest) throw new Error(`Missing maintained recipe: ${recipe}`);
    Object.assign(dependencies, manifest.dependencies);
    for (const name of manifest.files) {
      if (!isAllowed(name, app) || !isAllowed(name, join(base, "files"))) throw new Error("Invalid recipe path.");
      const body = readFileSync(join(base, "files", name), "utf8");
      const target = join(app, name);
      if (existsSync(target)) {
        if (installed.files[name]) continue;
        if (readFileSync(target, "utf8") !== body) throw new Error(`Recipe conflict at ${name}. Preserve or migrate the existing implementation before installing ${recipe}.`);
      }
      writes.set(name, body);
    }
  }
  if (backend.storage === "local") {
    const adapter = "src/lib/storage-user.ts";
    const body = backend.authentication === "email-password"
      ? 'import { getCurrentUser } from "./require-user";\n\nexport async function getStorageOwner(): Promise<string> {\n  const user = await getCurrentUser();\n  if (!user) throw Object.assign(new Error("Unauthorized"), { status: 401 });\n  return user.id;\n}\n'
      : 'export async function getStorageOwner(): Promise<string> {\n  return "public";\n}\n';
    const target = join(app, adapter);
    if (existsSync(target) && installed.files[adapter] && digest(readFileSync(target, "utf8")) !== installed.files[adapter]) {
      if (backend.authentication === "email-password" && !installed.recipes.includes("auth")) throw new Error("Custom storage ownership adapter must be migrated before adding accounts.");
    } else writes.set(adapter, body);
  }
  const pkgPath = join(app, "package.json");
  const pkg = readJson<{ dependencies?: Record<string, string>; [key: string]: unknown }>(pkgPath);
  if (!pkg) throw new Error("Application package.json is missing.");
  pkg.dependencies ??= {};
  for (const [name, version] of Object.entries(dependencies)) {
    if (pkg.dependencies[name] && pkg.dependencies[name] !== version && !installed.recipes.includes("auth")) {
      throw new Error(`Recipe requires ${name}@${version}; migrate the existing dependency explicitly.`);
    }
    pkg.dependencies[name] ??= version;
  }
  if (selected.includes("auth")) {
    const path = "src/db/schema.ts";
    const body = existsSync(join(app, path)) ? readFileSync(join(app, path), "utf8") : "";
    if (!/export\s+\*\s+from\s+["']\.\/auth-schema["']/.test(body)) writes.set(path, `${body.trimEnd()}\nexport * from "./auth-schema";\n`);
  }
  for (const [name, body] of writes) {
    const target = join(app, name);
    if (!isAllowed(target, app)) throw new Error(`Unsafe recipe path: ${name}`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
    installed.files[name] = digest(body);
  }
  writeJson(pkgPath, pkg);
  installed.recipes = [...new Set([...installed.recipes, ...selected])];
  installed.provider = "postgres";
  writeJson(recordPath, installed);
}
