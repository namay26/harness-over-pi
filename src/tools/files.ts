import { defineTool } from "@earendil-works/pi-coding-agent";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { Type } from "typebox";
import { isAllowed } from "../sandbox/guard.ts";

export interface FileAccess {
  root: string;
  readable?: string[];
  writable?: string[];
  containerRoot?: string;
}

// Normalize container paths and reject file operations outside their assigned folders.
export function fileRefusal(o: FileAccess, toolName: string, input: { path?: unknown }): string | undefined {
  if (!["read", "write", "edit", "grep", "find", "ls", "repo_search"].includes(toolName)) return;
  if (input.path === undefined && !["read", "write", "edit"].includes(toolName)) return;
  if (o.containerRoot && typeof input.path === "string"
    && (input.path === o.containerRoot || input.path.startsWith(`${o.containerRoot}/`))) {
    input.path = `.${input.path.slice(o.containerRoot.length)}`;
  }
  const folders = ["write", "edit"].includes(toolName) ? o.writable : o.readable;
  if (typeof input.path !== "string" || !isAllowed(input.path, o.root, folders)) {
    return `Refused: ${String(input.path)} is outside the project folder you may use.`;
  }
}

// Search bounded source files without following directory or file symlinks.
export function repositoryTool(access: FileAccess) {
  return defineTool({
    name: "repo_search", label: "Repository search",
    description: "Search a literal string in permitted project files; returns file paths and matching line numbers.",
    parameters: Type.Object({
      query: Type.String({ minLength: 1, maxLength: 500 }),
      path: Type.Optional(Type.String()),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
    }),
    async execute(_id, { query, path, limit = 30 }, signal) {
      const input = { path };
      const refusal = fileRefusal(access, "repo_search", input);
      if (refusal) throw new Error(refusal);
      const roots = input.path ? [resolve(access.root, input.path)] : (access.readable ?? [access.root]);
      const pending = [...roots];
      const matches: string[] = [];
      let files = 0;
      let entries = 0;
      while (pending.length && files < 500 && entries++ < 5000 && matches.length < limit) {
        signal?.throwIfAborted();
        const current = pending.pop()!;
        if (!isAllowed(current, access.root, access.readable)) continue;
        if (relative(access.root, current).split(sep).some((part) => part.startsWith("."))) continue;
        const stat = lstatSync(current);
        if (stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) {
          const names = readdirSync(current).filter((name) => !name.startsWith(".") && name !== "node_modules").sort();
          pending.push(...names.slice(0, 5000 - entries).reverse().map((name) => join(current, name)));
          continue;
        }
        if (!stat.isFile() || stat.size > 256_000 || /(?:^|\/)\.env(?:\.|$)/.test(current)) continue;
        files++;
        const body = readFileSync(current, "utf8");
        if (body.includes("\0")) continue;
        for (const [index, line] of body.split("\n").entries()) {
          if (!line.includes(query)) continue;
          matches.push(`${relative(access.root, current)}:${index + 1}: ${line.slice(0, 400)}`);
          if (matches.length >= limit) break;
        }
      }
      const text = matches.join("\n") || "No matches in the bounded source search.";
      return { content: [{ type: "text" as const, text }], details: { filesScanned: files, bounded: true } };
    },
  });
}
