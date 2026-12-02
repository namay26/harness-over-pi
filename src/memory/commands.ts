import { PreferenceStore } from "./store.ts";

// Manage the existing preference lane without model calls or application mutations.
export function preferenceCommand(projectDir: string, args: string[], memoryFile?: string): unknown {
  const [action = "list", id, ...extra] = args;
  if (extra.length || !["list", "forget", "clear"].includes(action) || action === "forget" && !id || action !== "forget" && id) {
    throw new Error("Usage: /preferences [list|forget <id>|clear]. Clear removes global and this project's preferences.");
  }
  const memory = new PreferenceStore(memoryFile);
  try {
    if (action === "forget") { memory.forget(projectDir, id!); return { forgotten: id }; }
    if (action === "clear") { memory.clear(projectDir); return { cleared: true }; }
    return { preferences: memory.list(projectDir) };
  } finally { memory.close(); }
}
