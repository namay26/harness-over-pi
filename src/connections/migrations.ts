import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { listFiles } from "../files.ts";
import { testResetSql } from "../backend/supabase.ts";
import type { Lease, RunStore } from "../runs/store.ts";
import type { ConnectionStore, TargetEnvironment } from "./store.ts";

export interface SqlReview { target: string; environment: TargetEnvironment; hash: string; sql: string }
interface Snapshot { schemaHash: string; files: Record<string, string>; sql: Record<string, string>; helper?: string }
interface Applied { files: Record<string, string>; helperHash?: string; pending?: string }
interface Options {
  projectDir: string;
  secrets: ConnectionStore;
  runs: RunStore;
  lease: () => Lease;
  authorize: () => void;
  confirm: (text: string, signal?: AbortSignal, review?: SqlReview) => Promise<boolean>;
  request: typeof fetch;
  managementToken?: () => Promise<string>;
}
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

// Capture bounded, ordered source SQL without following symlinked roots or files.
function snapshot(projectDir: string, helper?: string): Snapshot {
  const root = join(projectDir, "app", "supabase");
  if (lstatSync(root).isSymbolicLink()) throw new Error("Supabase SQL cannot use a symbolic link root.");
  const files: Record<string, string> = {};
  const sql: Record<string, string> = {};
  let size = 0;
  const schema = createHash("sha256");
  for (const file of listFiles(root).filter((path) => path.endsWith(".sql"))) {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || (size += stat.size) > 256000) throw new Error("Migration SQL must be ordinary files totaling at most 256 KB.");
    const name = relative(root, file);
    const bytes = readFileSync(file);
    sql[name] = bytes.toString("utf8");
    if (!Buffer.from(sql[name]).equals(bytes)) throw new Error("Migration SQL must be valid UTF-8.");
    schema.update(name).update("\0").update(bytes).update("\0");
    files[name] = digest(sql[name]);
  }
  if (!Object.keys(files).length) throw new Error("No Supabase SQL exists yet. Generate the application's SQL first.");
  return { schemaHash: schema.digest("hex"), files, sql, helper };
}

// Apply reviewed append-only SQL through the host-owned Supabase Management API.
export class SupabaseMigrations {
  private active = false;
  constructor(private o: Options) {}

  // Bind migration history to the actual remote project, independently of credential rotations.
  private key(url: string) { return `supabase:migrations:${digest(url)}`; }

  // Record an explicit manual acknowledgement as the baseline for subsequent append-only migrations.
  acknowledge(environment: TargetEnvironment): void {
    const connection = this.o.secrets.read().supabase!;
    const url = connection.targets[environment]!.url;
    const current = snapshot(this.o.projectDir);
    this.o.runs.putEffect(this.key(url), { files: current.files,
      helperHash: environment === "test" ? digest(testResetSql(connection.resetNonce)) : undefined } satisfies Applied, this.o.lease());
  }

  // Detect a reviewed test helper that no longer matches the current host implementation.
  testHelperNeedsUpdate(): boolean {
    const connection = this.o.secrets.read().supabase;
    const target = connection?.targets.test;
    if (!target) return false;
    const applied = this.o.runs.getEffect<Applied>(this.key(target.url));
    return !!applied?.helperHash && applied.helperHash !== digest(testResetSql(connection!.resetNonce));
  }

  // Serialize migration approvals and reject changed SQL, targets or prior migration history.
  async apply(environment: TargetEnvironment, signal?: AbortSignal) {
    if (this.active) throw new Error("A migration is already awaiting approval or running.");
    this.active = true;
    try { return await this.execute(environment, signal); }
    finally { this.active = false; }
  }

  // Capture exactly what will be applied, confirm it, journal intent, and acknowledge only provider success.
  private async execute(environment: TargetEnvironment, signal?: AbortSignal) {
    signal?.throwIfAborted();
    this.o.authorize();
    const connection = this.o.secrets.read().supabase;
    const target = connection?.targets[environment];
    if (!target) throw new Error("Save the selected Supabase environment in Connections first.");
    const managementToken = target.authorization === "account" ? await this.o.managementToken?.() : target.managementToken;
    const accountRevision = target.authorization === "account" ? this.o.secrets.accounts().revision() : undefined;
    if (!managementToken) throw new Error("Sign in to Supabase or save a personal access token for this environment in Connections to apply migrations.");
    const revision = this.o.secrets.revision();
    const helper = environment === "test" ? testResetSql(connection!.resetNonce) : undefined;
    const current = snapshot(this.o.projectDir, helper);
    const key = this.key(target.url);
    const applied = this.o.runs.getEffect<Applied>(key) ?? { files: {} };
    if (applied.pending) throw new Error("A previous migration has an uncertain outcome. Inspect Supabase migration history before retrying. After confirming the current SQL is fully applied, use manual acknowledgement in Connections to reconcile it.");
    if (!Object.keys(applied.files).length && target.schemaHash === current.schemaHash) throw new Error("This schema was previously acknowledged without a migration baseline. Review and manually acknowledge it again before adding migrations.");
    for (const [file, hash] of Object.entries(applied.files)) {
      if (current.files[file] !== hash) throw new Error(`Previously applied SQL changed or was removed: ${file}. Restore it and add a new numbered SQL file instead.`);
    }
    const pending = Object.keys(current.files).filter((file) => !Object.hasOwn(applied.files, file));
    const lastApplied = Object.keys(applied.files).sort().at(-1);
    if (lastApplied && pending.some((file) => file < lastApplied)) throw new Error("New migration files must sort after previously applied files. Use an increasing numbered filename.");
    const includeHelper = helper && applied.helperHash !== digest(helper);
    const sql = pending.map((file) => `-- File: ${file}\n${current.sql[file]}`).join("\n\n") + (includeHelper ? `\n\n-- DISPOSABLE TEST PROJECT ONLY: reset helper\n${helper}` : "");
    if (!sql.trim()) {
      const saved = this.o.secrets.read();
      saved.supabase!.targets[environment]!.schemaHash = current.schemaHash;
      this.o.secrets.write(saved);
      return { environment, url: target.url, schemaHash: current.schemaHash, applied: false, message: "No pending migrations." };
    }
    const hash = digest(sql);
    const history = JSON.stringify(applied);
    const shared = (["development", "production"] as const).filter(name => connection?.targets[name]?.url === target.url);
    const sharedNotice = shared.length === 2 ? "Development and production share this project: this migration affects both, including deployed data. " : "";
    if (!await this.o.confirm(`Apply reviewed SQL to Supabase ${environment} at ${target.url}?\nMigration SHA256: ${hash}\nFiles: ${pending.join(", ").slice(0, 1000) || "test reset helper"}\n${sharedNotice}${environment === "production" ? "This changes the production database. " : ""}Review the complete SQL below before approving. Data and schema changes are not automatically rolled back.`, signal,
      { target: target.url, environment, hash, sql })) return { cancelled: true };
    signal?.throwIfAborted();
    this.o.authorize();
    if (revision !== this.o.secrets.revision() || current.schemaHash !== snapshot(this.o.projectDir).schemaHash
      || accountRevision && accountRevision !== this.o.secrets.accounts().revision()
      || JSON.stringify(this.o.runs.getEffect<Applied>(key) ?? { files: {} }) !== history) throw new Error("SQL, connection or migration history changed during approval. Review the migration again.");
    const ref = new URL(target.url).hostname.split(".")[0]!;
    this.o.runs.putEffect(key, { ...applied, pending: hash }, this.o.lease());
    let response: Response;
    try {
      response = await this.o.request(`https://api.supabase.com/v1/projects/${encodeURIComponent(ref)}/database/migrations`, {
        method: "POST", redirect: "error", headers: { Authorization: `Bearer ${managementToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ name: `harness_${hash}`, query: sql }),
        signal: AbortSignal.any([signal ?? new AbortController().signal, AbortSignal.timeout(180000)]),
      });
      await response.body?.cancel();
    } catch { throw new Error("Migration outcome is uncertain. Inspect Supabase migration history; automatic resubmission is blocked. No schema acknowledgement was recorded."); }
    if (response.status !== 200) throw new Error(`Migration was not acknowledged (HTTP ${response.status}). Check token migration permissions and Supabase logs. Inspect remote state before manual reconciliation; automatic resubmission is blocked.`);
    this.o.authorize();
    this.o.runs.putEffect(key, { files: current.files, helperHash: helper ? digest(helper) : undefined } satisfies Applied, this.o.lease());
    const latest = this.o.secrets.read();
    if (revision !== this.o.secrets.revision() || current.schemaHash !== snapshot(this.o.projectDir).schemaHash) throw new Error("Migration applied, but local SQL or connection changed. Review the current target before acknowledging it.");
    latest.supabase!.targets[environment]!.schemaHash = current.schemaHash;
    this.o.secrets.write(latest);
    return { environment, url: target.url, schemaHash: current.schemaHash, migrationHash: hash, files: pending, applied: true };
  }
}
