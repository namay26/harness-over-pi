import { cpSync, existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBackendRuntime } from "../backend/runtime.ts";

const TEMPLATE = fileURLToPath(new URL("../../template", import.meta.url));
const HARNESS_OWNED = [
  "compose.yaml", "e2e/package.json", "e2e/playwright.config.ts", "e2e/fixtures.ts", "e2e/snapshot.mjs",
  "e2e/browser-server.mjs", "e2e/browser-client.mjs",
];

export interface Project {
  dir: string;
  appDir: string;
  e2eDir: string;
}

// Resolve a project without mutating it before the worker acquires ownership.
export function projectPath(name: string, root = "workspaces"): string {
  if (!/^[a-z0-9-]{1,40}$/.test(name)) throw new Error(`Project name must be lowercase letters, digits or "-", up to 40 characters: ${name}`);
  return resolve(root, name);
}

export function createProject(name: string, root = "workspaces"): Project {
  const dir = projectPath(name, root);
  if (!existsSync(join(dir, "app"))) {
    cpSync(TEMPLATE, dir, { recursive: true, filter: (src) => !["node_modules", ".next"].includes(basename(src)) });
  }
  for (const file of HARNESS_OWNED) cpSync(join(TEMPLATE, file), join(dir, file));
  ensureBackendRuntime(dir);
  return { dir, appDir: join(dir, "app"), e2eDir: join(dir, "e2e") };
}
