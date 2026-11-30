import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const recipe = fileURLToPath(new URL("../recipes/auth/", import.meta.url));
const root = join(recipe, "files");
const manifest = JSON.parse(readFileSync(join(recipe, "manifest.json"), "utf8")) as { dependencies: Record<string, string>; files: string[] };

// Enumerate the shipped overlay so an omitted route cannot silently disappear during materialization.
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(path) : [path];
  });
}

describe("maintained authentication recipe", () => {
  it("ships every overlay file exactly once with a pinned runtime dependency", () => {
    expect(manifest.dependencies["better-auth"]).toMatch(/^\d+\.\d+\.\d+$/);
    expect(new Set(manifest.files).size).toBe(manifest.files.length);
    const declared = manifest.files.map((name) => {
      const path = resolve(root, name);
      expect(path.startsWith(`${root}/`)).toBe(true);
      expect(existsSync(path)).toBe(true);
      return path;
    });
    expect(declared.sort()).toEqual(files(root).sort());
    expect(manifest.files).toContain("src/app/api/auth/[...all]/route.ts");
    expect(manifest.files).toContain("src/app/account/page.tsx");
  });

  it("keeps runtime secrets and server authentication out of every client dependency graph", () => {
    const all = files(root);
    const clients = all.filter((file) => /^['"]use client['"];/.test(readFileSync(file, "utf8")));
    expect(clients.length).toBeGreaterThan(0);
    const pending = [...clients];
    const visited = new Set<string>();
    while (pending.length) {
      const file = pending.pop()!;
      if (visited.has(file)) continue;
      visited.add(file);
      const source = readFileSync(file, "utf8");
      expect(source).not.toMatch(/BETTER_AUTH_SECRET|node:fs|@\/lib\/auth["']|@\/db/);
      for (const match of source.matchAll(/from\s+["']([^"']+)["']/g)) {
        const specifier = match[1]!;
        if (!specifier.startsWith("@/") && !specifier.startsWith(".")) continue;
        const base = specifier.startsWith("@/") ? join(root, "src", specifier.slice(2)) : resolve(dirname(file), specifier);
        const dependency = [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")].find((path) => existsSync(path));
        if (dependency) pending.push(dependency);
      }
    }
  });
});
