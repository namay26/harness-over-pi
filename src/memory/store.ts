import { chmodSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export interface Preference { id: string; scope: "global" | "project"; project?: string; text: string; sourceChat?: string; sourceMessage?: string; updatedAt: number }
export const MEMORY_FILE = fileURLToPath(new URL("../../.harness/memory/preferences.sqlite", import.meta.url));

// Persist explicit preferences outside project workspaces; generated agents cannot write this store.
export class PreferenceStore {
  private db: DatabaseSync;
  constructor(file = MEMORY_FILE) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    chmodSync(dirname(file), 0o700);
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS preferences(id TEXT PRIMARY KEY, scope TEXT NOT NULL, project TEXT, text TEXT NOT NULL, source_chat TEXT, source_message TEXT, updated_at INTEGER NOT NULL)");
    chmodSync(file, 0o600);
  }
  close(): void { this.db.close(); }
  list(project: string): Preference[] {
    return this.db.prepare("SELECT * FROM preferences WHERE scope='global' OR project=? ORDER BY updated_at DESC,id").all(resolve(project)).map(row => ({
      id: String(row.id), scope: row.scope as Preference["scope"], project: row.project ? String(row.project) : undefined,
      text: String(row.text), sourceChat: row.source_chat ? String(row.source_chat) : undefined, sourceMessage: row.source_message ? String(row.source_message) : undefined, updatedAt: Number(row.updated_at),
    }));
  }
  save(project: string, input: { id?: string; scope: Preference["scope"]; text: string; sourceChat?: string; sourceMessage?: string }): Preference {
    if (!["global", "project"].includes(input.scope) || typeof input.text !== "string" || !input.text.trim() || input.text.length > 1200) throw new Error("Choose a scope and a preference of 1–1200 characters.");
    if (/\b(?:sb_secret_|sbp_|sk-[A-Za-z0-9]|Bearer\s)|-----BEGIN.*PRIVATE KEY|(?:password|api[_ -]?key|access[_ -]?token)\s*[:=]/i.test(input.text)) throw new Error("Keep credentials in Connections, not memory.");
    if (input.id !== undefined && (typeof input.id !== "string" || !/^[a-f0-9-]{36}$/.test(input.id))) throw new Error("Invalid preference ID.");
    const existing = this.list(project);
    if (input.id && !existing.some(item => item.id === input.id)) throw new Error("Preference not found.");
    const duplicate = existing.find(item => item.scope === input.scope && item.text === input.text.trim());
    if (!input.id && duplicate) return duplicate;
    if (!input.id && existing.length >= 200) throw new Error("The MVP supports up to 200 relevant preferences.");
    const item: Preference = { id: input.id ?? randomUUID(), scope: input.scope, project: input.scope === "project" ? resolve(project) : undefined,
      text: input.text.trim(), sourceChat: input.sourceChat, sourceMessage: input.sourceMessage, updatedAt: Date.now() };
    this.db.prepare("INSERT INTO preferences VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET scope=excluded.scope,project=excluded.project,text=excluded.text,source_chat=excluded.source_chat,source_message=excluded.source_message,updated_at=excluded.updated_at")
      .run(item.id, item.scope, item.project ?? null, item.text, item.sourceChat ?? null, item.sourceMessage ?? null, item.updatedAt);
    return item;
  }
  forget(project: string, id: string): void {
    if (!this.list(project).some(item => item.id === id)) throw new Error("Preference not found.");
    this.db.prepare("DELETE FROM preferences WHERE id=?").run(id);
  }
  retrieve(project: string, query: string): Preference[] {
    const words = query.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
    return this.list(project).sort((a,b) => {
      const score = (p: Preference) => words.filter(word => p.text.toLowerCase().includes(word)).length + (p.scope === "project" ? 1 : 0);
      return score(b)-score(a) || b.updatedAt-a.updatedAt;
    }).slice(0, 6);
  }
}
