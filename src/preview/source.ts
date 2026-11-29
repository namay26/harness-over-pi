import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { listFiles } from "../files.ts";
import { isAllowed } from "../sandbox/guard.ts";

const GENERATED = ["node_modules", ".next", ".next-dev", "next-env.d.ts", "tsconfig.tsbuildinfo"];

export interface SourceSnapshot {
  revision: string;
  files: Map<string, Buffer>;
}

// Capture source bytes and a revision independent of build outputs.
export function captureSource(root: string): SourceSnapshot {
  const files = new Map<string, Buffer>();
  const hash = createHash("sha256");
  let bytes = 0;
  for (const file of listFiles(root, GENERATED)) {
    if (!isAllowed(file, root) || lstatSync(file).isSymbolicLink()) throw new Error("Source links outside the app cannot be previewed.");
    const body = readFileSync(file);
    bytes += body.length;
    if (files.size >= 1000 || bytes > 64_000_000) throw new Error("Preview source exceeds the MVP limit (1000 files / 64 MB).");
    const name = relative(root, file);
    files.set(name, body);
    hash.update(name).update("\0").update(body).update("\0");
  }
  return { revision: hash.digest("hex").slice(0, 16), files };
}

// Replace source files while preserving installed packages and build caches.
export function writeSource(root: string, source: SourceSnapshot): void {
  mkdirSync(root, { recursive: true });
  for (const file of listFiles(root, GENERATED)) {
    if (!isAllowed(file, root)) throw new Error("Unsafe preview source path.");
    if (!source.files.has(relative(root, file))) rmSync(file);
  }
  for (const [name, body] of source.files) {
    const target = join(root, name);
    if (!isAllowed(target, root)) throw new Error("Unsafe preview source path.");
    mkdirSync(dirname(target), { recursive: true });
    if (!existsSync(target) || !readFileSync(target).equals(body)) writeFileSync(target, body);
  }
}
