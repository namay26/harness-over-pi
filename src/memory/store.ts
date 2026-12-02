import { chmodSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import type { PreferenceCategory } from "./preferences.ts";
import { DatabaseSync } from "node:sqlite";

export interface Preference {
  id: string;
  scope: "global" | "project";
  project?: string;
  text: string;
  sourceChat?: string;
  sourceMessage?: string;
  sourceKind?: "manual" | "statement";
  sourceQuote?: string;
  category?: PreferenceCategory;
  topic?: string;
  createdAt?: number;
  updatedAt: number;
}
export const MEMORY_FILE = process.env.HARNESS_MEMORY_FILE ? resolve(process.env.HARNESS_MEMORY_FILE)
  : fileURLToPath(new URL("../../.harness/memory/preferences.sqlite", import.meta.url));

// Keep the same bounded text and credential rules for manual and statement capture paths.
export function preferenceTextProblem(text: string): string | undefined {
  if (typeof text !== "string" || !text.trim() || text.length > 1200) return "Choose a preference of 1–1200 characters.";
  if (/\b(?:sb_secret_|sbp_|sk-[A-Za-z0-9]|Bearer\s)|-----BEGIN.*PRIVATE KEY|(?:password|api[_ -]?key|access[_ -]?token)\s*[:=]/i.test(text)) return "Keep credentials in Connections, not memory.";
}

// Persist explicit preferences outside project workspaces; generated agents cannot write this store.
export class PreferenceStore {
  private db: DatabaseSync;
  constructor(file = MEMORY_FILE) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    chmodSync(dirname(file), 0o700);
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS preferences(id TEXT PRIMARY KEY, scope TEXT NOT NULL, project TEXT, text TEXT NOT NULL, source_chat TEXT, source_message TEXT, updated_at INTEGER NOT NULL)");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const columns = new Set(this.db.prepare("PRAGMA table_info(preferences)").all().map(row => row.name));
      for (const [name, type] of [["source_kind", "TEXT"], ["source_quote", "TEXT"], ["category", "TEXT"], ["topic", "TEXT"], ["created_at", "INTEGER"]]) {
        if (!columns.has(name)) this.db.exec(`ALTER TABLE preferences ADD COLUMN ${name} ${type}`);
      }
      this.db.exec("UPDATE preferences SET created_at=updated_at WHERE created_at IS NULL; UPDATE preferences SET source_kind='manual' WHERE source_kind IS NULL");
      this.db.exec("CREATE TABLE IF NOT EXISTS preference_captures(source_key TEXT PRIMARY KEY, captured_at INTEGER NOT NULL)");
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); this.db.close(); throw error; }
    chmodSync(file, 0o600);
  }
  close(): void { this.db.close(); }
  list(project: string): Preference[] {
    return this.db.prepare("SELECT * FROM preferences WHERE scope='global' OR project=? ORDER BY updated_at DESC,id").all(resolve(project)).map(row => ({
      id: String(row.id), scope: row.scope as Preference["scope"], project: row.project ? String(row.project) : undefined,
      text: String(row.text), sourceKind: row.source_kind === "statement" ? "statement" : "manual",
      sourceQuote: row.source_quote ? String(row.source_quote) : undefined,
      category: row.category ? row.category as PreferenceCategory : undefined, topic: row.topic ? String(row.topic) : undefined,
      createdAt: Number(row.created_at ?? row.updated_at), sourceChat: row.source_chat ? String(row.source_chat) : undefined, sourceMessage: row.source_message ? String(row.source_message) : undefined, updatedAt: Number(row.updated_at),
    }));
  }
  save(project: string, input: { id?: string; scope: Preference["scope"]; text: string; sourceChat?: string; sourceMessage?: string; statement?: { category: PreferenceCategory; topic: string } }): Preference {
    if (!["global", "project"].includes(input.scope)) throw new Error("Choose a scope.");
    const problem = preferenceTextProblem(input.text);
    if (problem) throw new Error(problem);
    if (input.id !== undefined && (typeof input.id !== "string" || !/^[a-f0-9-]{36}$/.test(input.id))) throw new Error("Invalid preference ID.");
    const existing = this.list(project);
    if (input.id && !existing.some(item => item.id === input.id)) throw new Error("Preference not found.");
    const duplicate = existing.find(item => item.scope === input.scope && item.text === input.text.trim());
    if (!input.id && duplicate) return duplicate;
    if (!input.id && existing.length >= 200) throw new Error("The MVP supports up to 200 relevant preferences.");
    const previous = existing.find(item => item.id === input.id);
    const item: Preference = { id: input.id ?? randomUUID(), scope: input.scope, project: input.scope === "project" ? resolve(project) : undefined,
      text: input.text.trim(), sourceChat: input.sourceChat, sourceMessage: input.sourceMessage,
      sourceKind: input.statement ? "statement" : "manual", sourceQuote: input.statement ? input.text.trim() : undefined,
      category: input.statement?.category, topic: input.statement?.topic,
      createdAt: previous?.createdAt ?? Date.now(),
      updatedAt: Math.max(Date.now(), (previous?.updatedAt ?? 0) + 1) };
    this.db.prepare(`INSERT INTO preferences(id,scope,project,text,source_chat,source_message,updated_at,source_kind,source_quote,category,topic,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET scope=excluded.scope,project=excluded.project,text=excluded.text,
      source_chat=excluded.source_chat,source_message=excluded.source_message,updated_at=excluded.updated_at,
      source_kind=excluded.source_kind,source_quote=excluded.source_quote,category=excluded.category,topic=excluded.topic`)
      .run(item.id, item.scope, item.project ?? null, item.text, item.sourceChat ?? null, item.sourceMessage ?? null, item.updatedAt,
        item.sourceKind!, item.sourceQuote ?? null, item.category ?? null, item.topic ?? null, item.createdAt!);
    return item;
  }
  forget(project: string, id: string): void {
    if (!this.list(project).some(item => item.id === id)) throw new Error("Preference not found.");
    this.db.prepare("DELETE FROM preferences WHERE id=?").run(id);
  }
  // Apply one message atomically and remember processing even if the user later forgets its preferences.
  capture(project: string, input: { sourceKey: string; sourceChat?: string; sourceMessage?: string; statements: { text: string; category: PreferenceCategory; topic: string }[] }): Preference[] {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.db.prepare("SELECT 1 FROM preference_captures WHERE source_key=?").get(input.sourceKey)) {
        this.db.exec("COMMIT"); return [];
      }
      const saved: Preference[] = [];
      for (const statement of input.statements) {
        const existing = this.list(project).filter(item => item.scope === "global");
        if (existing.some(item => item.text.toLowerCase() === statement.text.toLowerCase())) continue;
        const matching = existing.filter(item => item.topic === statement.topic);
        const replacement = /\b(?:now|instead|no longer|from now on|actually|switch(?:ed)?)\b/i.test(statement.text);
        if (matching.length && (!replacement || matching.length !== 1 || matching[0].sourceKind !== "statement")) continue;
        saved.push(this.save(project, { scope: "global", text: statement.text, id: matching[0]?.id,
          sourceChat: input.sourceChat, sourceMessage: input.sourceMessage, statement }));
      }
      this.db.prepare("INSERT INTO preference_captures VALUES(?,?)").run(input.sourceKey, Date.now());
      this.db.exec("COMMIT");
      return saved;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  // Forget visible preferences without changing other projects' private entries or old capture receipts.
  clear(project: string): void {
    this.db.prepare("DELETE FROM preferences WHERE scope='global' OR project=?").run(resolve(project));
  }

  retrieve(project: string, query: string): Preference[] {
    const words = query.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
    return this.list(project).sort((a,b) => {
      const score = (p: Preference) => words.filter(word => p.text.toLowerCase().includes(word)).length + (p.scope === "project" ? 1 : 0);
      return score(b)-score(a) || b.updatedAt-a.updatedAt;
    }).slice(0, 6);
  }
}
