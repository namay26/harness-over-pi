import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface Lease {
  owner: string;
  epoch: number;
  expiresAt: number;
  pid?: number;
}

export type RunStatus = "queued" | "running" | "waiting" | "interrupted" | "complete" | "failed" | "cancelled";

export interface Run {
  chatId?: string;
  id: string;
  message: string;
  source: "cli" | "feedback";
  revision?: string;
  status: RunStatus;
  attempt: number;
  owner?: string;
  epoch?: number;
  createdAt: number;
  updatedAt: number;
  error?: string;
}

export interface RunStep {
  runId: string;
  key: string;
  status: "running" | "complete" | "failed";
  attempt: number;
  owner: string;
  epoch: number;
  runAttempt: number;
  updatedAt: number;
  data?: unknown;
}

export interface RunEvent {
  id: number;
  type: string;
  payload: unknown;
  runId?: string;
  at: number;
  owner?: string;
  epoch?: number;
}

type Row = Record<string, string | number | bigint | Uint8Array | null>;
const FINISHABLE = new Set<RunStatus>(["waiting", "interrupted", "complete", "failed", "cancelled"]);

// Encode durable values consistently and reject values JSON cannot represent.
function encode(value: unknown): string {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error("Durable values must be JSON serializable.");
  return encoded;
}

// Translate nullable SQLite fields to the public run record.
function runRecord(row: Row): Run {
  return {
    chatId: String(row.chat_id ?? "main"), id: String(row.id), message: String(row.message), source: row.source as Run["source"],
    status: row.status as RunStatus, attempt: Number(row.attempt), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
    ...(row.revision === null ? {} : { revision: String(row.revision) }),
    ...(row.owner === null ? {} : { owner: String(row.owner) }),
    ...(row.epoch === null ? {} : { epoch: Number(row.epoch) }),
    ...(row.error === null ? {} : { error: String(row.error) }),
  };
}

// Retry transient WAL/schema locks when two workers open a new project together.
function initialize(db: DatabaseSync, schema: string): void {
  db.exec("PRAGMA busy_timeout = 5000;");
  const deadline = Date.now() + 5000;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try { db.exec(schema); return; }
    catch (error) {
      const code = (error as { errcode?: number }).errcode;
      if ((code !== 5 && code !== 6) || Date.now() >= deadline) { db.close(); throw error; }
      Atomics.wait(pause, 0, 0, 25);
    }
  }
}

export class RunStore {
  private db: DatabaseSync;

  constructor(projectDir: string, private now: () => number = Date.now) {
    const directory = join(projectDir, ".builder");
    mkdirSync(directory, { recursive: true });
    this.db = new DatabaseSync(join(directory, "harness.sqlite"));
    initialize(this.db, `
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS values_store (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS lease (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1), owner TEXT, epoch INTEGER NOT NULL,
        expires_at INTEGER NOT NULL, pid INTEGER
      );
      INSERT OR IGNORE INTO lease(singleton, owner, epoch, expires_at) VALUES(1, NULL, 0, 0);
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, message TEXT NOT NULL, source TEXT NOT NULL CHECK(source IN ('cli', 'feedback')),
        revision TEXT, status TEXT NOT NULL CHECK(status IN ('queued','running','waiting','interrupted','complete','failed','cancelled')),
        attempt INTEGER NOT NULL DEFAULT 0, owner TEXT, epoch INTEGER, created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, error TEXT
      );
      CREATE TABLE IF NOT EXISTS steps (
        run_id TEXT NOT NULL REFERENCES runs(id), key TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('running','complete','failed')), attempt INTEGER NOT NULL,
        owner TEXT NOT NULL, epoch INTEGER NOT NULL, run_attempt INTEGER NOT NULL, data TEXT,
        updated_at INTEGER NOT NULL, PRIMARY KEY(run_id, key)
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, payload TEXT NOT NULL,
        run_id TEXT REFERENCES runs(id), at INTEGER NOT NULL, owner TEXT, epoch INTEGER
      );
      CREATE TABLE IF NOT EXISTS effects (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS runs_pending ON runs(status, created_at);
      CREATE INDEX IF NOT EXISTS events_run ON events(run_id, id);
    `);
    if (!this.db.prepare("PRAGMA table_info(runs)").all().some(row => row.name === "chat_id")) {
      try { this.db.exec("ALTER TABLE runs ADD COLUMN chat_id TEXT NOT NULL DEFAULT 'main'"); }
      catch (error) { if (!this.db.prepare("PRAGMA table_info(runs)").all().some(row => row.name === "chat_id")) throw error; }
    }
  }

  getValue<T>(key: string): T | undefined {
    const row = this.db.prepare("SELECT value FROM values_store WHERE key = ?").get(key);
    return row ? JSON.parse(String(row.value)) as T : undefined;
  }

  setValue(key: string, value: unknown, lease?: Lease): void {
    const encoded = encode(value);
    this.transaction(() => {
      if (lease) this.assertLease(lease);
      this.db.prepare("INSERT INTO values_store(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, encoded);
    });
  }

  acquire(owner: string, ttlMs: number, pid = process.pid): Lease {
    if (!owner || owner.length > 200 || !Number.isSafeInteger(pid) || pid < 1) throw new Error("Invalid lease owner or process ID.");
    return this.transaction(() => {
      const expiresAt = this.expiry(ttlMs);
      const current = this.currentLease();
      if (current && current.expiresAt > this.now()) throw new Error(`Project is already owned by ${current.owner}.`);
      const row = this.db.prepare("SELECT epoch FROM lease WHERE singleton=1").get()!;
      const lease: Lease = { owner, epoch: Number(row.epoch) + 1, expiresAt, pid };
      this.db.prepare("UPDATE lease SET owner=?,epoch=?,expires_at=?,pid=? WHERE singleton=1")
        .run(owner, lease.epoch, expiresAt, pid);
      return lease;
    });
  }

  heartbeat(lease: Lease, ttlMs: number): Lease {
    return this.transaction(() => {
      this.assertLease(lease);
      const expiresAt = this.expiry(ttlMs);
      this.db.prepare("UPDATE lease SET expires_at=? WHERE singleton=1").run(expiresAt);
      return { ...lease, expiresAt };
    });
  }

  // Renew this process's ownership after sleep only if no newer owner has acquired it.
  renewOwnedLease(lease: Lease, ttlMs: number): Lease {
    return this.transaction(() => {
      const current = this.currentLease();
      if (!current || lease.pid !== process.pid || current.pid !== process.pid || current.owner !== lease.owner || current.epoch !== lease.epoch) {
        throw new Error("Execution lease was lost or expired.");
      }
      const expiresAt = this.expiry(ttlMs);
      this.db.prepare("UPDATE lease SET expires_at=? WHERE singleton=1").run(expiresAt);
      return { ...lease, expiresAt };
    });
  }

  assertLease(lease: Lease): void {
    const current = this.currentLease();
    if (!current || current.owner !== lease.owner || current.epoch !== lease.epoch || current.expiresAt <= this.now()) {
      throw new Error("Execution lease was lost or expired.");
    }
  }

  release(lease: Lease): void {
    this.transaction(() => {
      this.assertLease(lease);
      this.db.prepare("UPDATE lease SET owner=NULL,expires_at=0,pid=NULL WHERE singleton=1").run();
    });
  }

  currentLease(): Lease | undefined {
    const row = this.db.prepare("SELECT owner,epoch,expires_at,pid FROM lease WHERE singleton=1").get()!;
    return row.owner === null ? undefined : {
      owner: String(row.owner), epoch: Number(row.epoch), expiresAt: Number(row.expires_at),
      ...(row.pid === null ? {} : { pid: Number(row.pid) }),
    };
  }

  isAvailable(): boolean {
    const lease = this.currentLease();
    return !lease || lease.expiresAt <= this.now();
  }

  queue(message: string, source: Run["source"], revision?: string, id: string = randomUUID(), chatId = "main"): string {
    if (!/^(main|[a-f0-9-]{36})$/.test(chatId)) throw new Error("Invalid chat ID.");
    if (!message.trim() || message.length > 64_000 || !["cli", "feedback"].includes(source) || !id || id.length > 200) {
      throw new Error("Invalid queued request.");
    }
    return this.transaction(() => {
      const existing = this.getRun(id);
      if (existing) {
        if (existing.message !== message || existing.source !== source || existing.revision !== revision || existing.chatId !== chatId) {
          throw new Error("Run ID already belongs to another request.");
        }
        return id;
      }
      const now = this.now();
      this.db.prepare("INSERT INTO runs(id,message,source,revision,status,created_at,updated_at,chat_id) VALUES(?,?,?,?,'queued',?,?,?)")
        .run(id, message, source, revision ?? null, now, now, chatId);
      return id;
    });
  }

  pending(): Run[] {
    return this.db.prepare("SELECT * FROM runs WHERE status IN ('queued','interrupted','waiting','running') ORDER BY created_at,rowid")
      .all().map((row) => runRecord(row));
  }

  getRun(id: string): Run | undefined {
    const row = this.db.prepare("SELECT * FROM runs WHERE id=?").get(id);
    return row ? runRecord(row) : undefined;
  }

  listRuns(limit = 20): Run[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error("Run limit must be between 1 and 500.");
    return this.db.prepare("SELECT * FROM runs ORDER BY created_at DESC,rowid DESC LIMIT ?").all(limit).map((row) => runRecord(row));
  }

  cancelPending(id: string, lease: Lease, error?: string): void {
    this.transaction(() => {
      this.assertLease(lease);
      const run = this.getRun(id);
      if (!run) throw new Error("Run not found.");
      if (run.status === "cancelled") return;
      if (!["queued", "waiting", "interrupted"].includes(run.status)) throw new Error(`Cannot cancel a ${run.status} run without stopping its execution.`);
      this.db.prepare("UPDATE runs SET status='cancelled',updated_at=?,error=? WHERE id=?").run(this.now(), error ?? null, id);
    });
  }

  claim(id: string, lease: Lease): Run {
    return this.transaction(() => {
      this.assertLease(lease);
      const run = this.getRun(id);
      if (!run) throw new Error("Run not found.");
      if (run.status === "running" && run.owner === lease.owner && run.epoch === lease.epoch) return run;
      if (!["queued", "interrupted", "waiting"].includes(run.status)) throw new Error(`Cannot claim a ${run.status} run.`);
      this.db.prepare("UPDATE runs SET status='running',attempt=attempt+1,owner=?,epoch=?,updated_at=?,error=NULL WHERE id=?")
        .run(lease.owner, lease.epoch, this.now(), id);
      return this.getRun(id)!;
    });
  }

  finish(id: string, lease: Lease, status: RunStatus, error?: string): void {
    if (!FINISHABLE.has(status)) throw new Error("Invalid finishing status.");
    this.transaction(() => {
      this.assertRun(id, lease);
      this.db.prepare("UPDATE runs SET status=?,updated_at=?,error=? WHERE id=?").run(status, this.now(), error ?? null, id);
    });
  }

  recover(lease: Lease): void {
    this.transaction(() => {
      this.assertLease(lease);
      this.db.prepare("UPDATE runs SET status='interrupted',updated_at=?,error='Previous execution was interrupted.' "
        + "WHERE status='running' AND (owner IS NULL OR owner!=? OR epoch IS NULL OR epoch!=?)")
        .run(this.now(), lease.owner, lease.epoch);
    });
  }

  step(runId: string, lease: Lease, key: string, status: RunStep["status"], data?: unknown): void {
    if (!key || key.length > 200 || !["running", "complete", "failed"].includes(status)) throw new Error("Invalid run step.");
    const encoded = data === undefined ? null : encode(data);
    this.transaction(() => {
      const run = this.assertRun(runId, lease);
      const prior = this.db.prepare("SELECT * FROM steps WHERE run_id=? AND key=?").get(runId, key);
      if (prior?.status === "complete" && (status !== "running" || Number(prior.run_attempt) === run.attempt)) return;
      const repeated = prior?.status === "running" && prior.owner === lease.owner && Number(prior.epoch) === lease.epoch
        && Number(prior.run_attempt) === run.attempt;
      const attempt = Number(prior?.attempt ?? 0) + (status === "running" && !repeated ? 1 : prior ? 0 : 1);
      const nextData = status === "running" && !repeated ? encoded : encoded ?? prior?.data ?? null;
      this.db.prepare("INSERT INTO steps(run_id,key,status,attempt,owner,epoch,run_attempt,data,updated_at) VALUES(?,?,?,?,?,?,?,?,?) "
        + "ON CONFLICT(run_id,key) DO UPDATE SET status=excluded.status,attempt=excluded.attempt,owner=excluded.owner,epoch=excluded.epoch,"
        + "run_attempt=excluded.run_attempt,data=excluded.data,updated_at=excluded.updated_at")
        .run(runId, key, status, attempt, lease.owner, lease.epoch, run.attempt, nextData, this.now());
      if (!repeated || status !== prior?.status || encoded !== null) {
        this.db.prepare("INSERT INTO events(type,payload,run_id,at,owner,epoch) VALUES(?,?,?,?,?,?)")
          .run(`step.${status}`, encode({ key, status, attempt, runAttempt: run.attempt, ...(data === undefined ? {} : { data }) }),
            runId, this.now(), lease.owner, lease.epoch);
      }
    });
  }

  steps(runId: string): RunStep[] {
    return this.db.prepare("SELECT * FROM steps WHERE run_id=? ORDER BY key").all(runId).map((row) => ({
      runId: String(row.run_id), key: String(row.key), status: row.status as RunStep["status"], attempt: Number(row.attempt),
      owner: String(row.owner), epoch: Number(row.epoch), runAttempt: Number(row.run_attempt), updatedAt: Number(row.updated_at),
      ...(row.data === null ? {} : { data: JSON.parse(String(row.data)) as unknown }),
    }));
  }

  appendEvent(type: string, payload: unknown, runId?: string, lease?: Lease): void {
    const encoded = encode(payload);
    this.transaction(() => {
      if (lease) this.assertLease(lease);
      this.db.prepare("INSERT INTO events(type,payload,run_id,at,owner,epoch) VALUES(?,?,?,?,?,?)")
        .run(type, encoded, runId ?? null, this.now(), lease?.owner ?? null, lease?.epoch ?? null);
    });
  }

  events(runId?: string): RunEvent[] {
    return this.readEvents(runId === undefined
      ? this.db.prepare("SELECT * FROM events ORDER BY id DESC LIMIT 500").all()
      : this.db.prepare("SELECT * FROM events WHERE run_id=? ORDER BY id DESC LIMIT 500").all(runId));
  }

  lastEvents(limit = 100): RunEvent[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error("Event limit must be between 1 and 500.");
    return this.readEvents(this.db.prepare("SELECT * FROM events ORDER BY id DESC LIMIT ?").all(limit));
  }

  getEffect<T>(key: string): T | undefined {
    const row = this.db.prepare("SELECT value FROM effects WHERE key=?").get(key);
    return row ? JSON.parse(String(row.value)) as T : undefined;
  }

  putEffect(key: string, value: unknown, lease?: Lease): void {
    const encoded = encode(value);
    this.transaction(() => {
      if (lease) this.assertLease(lease);
      this.db.prepare("INSERT INTO effects(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, encoded);
    });
  }

  close(): void {
    this.db.close();
  }

  private expiry(ttlMs: number): number {
    const expiry = this.now() + ttlMs;
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || !Number.isSafeInteger(expiry)) throw new Error("Invalid lease lifetime.");
    return expiry;
  }

  private assertRun(id: string, lease: Lease): Run {
    this.assertLease(lease);
    const run = this.getRun(id);
    if (!run || run.status !== "running" || run.owner !== lease.owner || run.epoch !== lease.epoch) {
      throw new Error("Run is not owned by this execution lease.");
    }
    return run;
  }

  private readEvents(rows: Row[]): RunEvent[] {
    return rows.reverse().map((row) => ({
      id: Number(row.id), type: String(row.type), payload: JSON.parse(String(row.payload)) as unknown, at: Number(row.at),
      ...(row.run_id === null ? {} : { runId: String(row.run_id) }),
      ...(row.owner === null ? {} : { owner: String(row.owner) }),
      ...(row.epoch === null ? {} : { epoch: Number(row.epoch) }),
    }));
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
