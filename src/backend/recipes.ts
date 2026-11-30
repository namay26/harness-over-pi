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
export async function prepareBackend(dir: string, spec: Spec, onNote: (note: string) => void = () => {}): Promise<void> {
  const backend = recommendBackend(spec);
  if (backend.provider === "supabase") return prepareSupabaseRecipe(dir, spec, onNote);
  ensureBackendRuntime(dir);
  const selected = [
    ...(backend.authentication === "email-password" ? ["auth"] : []),
    ...(backend.storage === "local" ? ["storage"] : []),
  ];
  const app = join(dir, "app");
  const recordPath = join(dir, ".builder", "recipes.json");
  const installed = readJson<Installed>(recordPath) ?? { files: {}, recipes: [] };
  if (installed.provider === "supabase") {
    onNote("Starter installation deferred: preserve the existing Supabase implementation and implement the approved data/auth/storage migration explicitly.");
    return;
  }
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
        if (readFileSync(target, "utf8") !== body) {
          onNote(`Starter installation deferred at ${name}: preserve the existing implementation and adapt it to the approved requirements.`);
          return;
        }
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
      if (backend.authentication === "email-password" && !installed.recipes.includes("auth")) {
        onNote("Starter installation deferred: adapt the custom storage ownership implementation when adding accounts.");
        return;
      }
    } else writes.set(adapter, body);
  }
  const pkgPath = join(app, "package.json");
  const pkg = readJson<{ dependencies?: Record<string, string>; [key: string]: unknown }>(pkgPath);
  if (!pkg) throw new Error("Application package.json is missing.");
  pkg.dependencies ??= {};
  for (const [name, version] of Object.entries(dependencies)) {
    if (pkg.dependencies[name] && pkg.dependencies[name] !== version && !installed.recipes.includes("auth")) {
      onNote(`Starter installation deferred: preserve ${name}@${pkg.dependencies[name]} and adapt the integration rather than forcing the recipe version ${version}.`);
      return;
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
