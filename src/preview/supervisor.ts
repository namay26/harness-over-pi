import { usesSupabase, requireSupabase, writeSupabaseRuntime, readSupabaseConfig } from "../backend/supabase.ts";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compose } from "../sandbox/docker.ts";
import { PUSH_SCHEMA, schemaApplied, usesManagedPostgres } from "../sandbox/database.ts";
import { ProjectActivity } from "../review/activity.ts";
import { captureSource, writeSource, type SourceSnapshot } from "./source.ts";
import { assertExecution, executionFor, delay } from "../runs/context.ts";
import { loadState, saveState } from "../state.ts";

interface PreviewOptions {
  dir: string;
  activity: ProjectActivity;
  exec?: typeof compose;
  probe?: (url: string) => Promise<boolean>;
  debounceMs?: number;
}

// Include imported database modules when deciding whether development schema changed.
function schemaSource(source: SourceSnapshot): string {
  return [...source.files].filter(([name]) => name === "drizzle.config.ts" || /^src\/db\/.*\.ts$/.test(name))
    .map(([name, body]) => `${name}\n${body.toString()}`).join("\n");
}

// Wait for a healthy app response without following redirects outside the preview.
async function probePreview(url: string, signal?: AbortSignal): Promise<boolean> {
  for (let attempt = 0; attempt < 40; attempt++) {
    signal?.throwIfAborted();
    try {
      const timeout = AbortSignal.timeout(2000);
      const response = await fetch(url, { redirect: "manual", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      await response.body?.cancel();
      if (response.status >= 200 && response.status < 400) return true;
    } catch {}
    await delay(500, signal);
  }
  return false;
}

export class PreviewSupervisor {
  readonly url: string;
  private source?: SourceSnapshot;
  private working?: SourceSnapshot;
  private timer?: NodeJS.Timeout;
  private pending?: Promise<void>;
  private packages?: string;
  private runtimeConfig?: string;
  private schema?: string;
  private closed = false;
  private observationError?: Error;
  private exec: typeof compose;

  constructor(private o: PreviewOptions) {
    const port = Number(process.env.DEV_PORT ?? 3001);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("DEV_PORT must be between 1024 and 65535.");
    this.url = `http://127.0.0.1:${port}`;
    this.exec = o.exec ?? compose;
    o.activity.onRestore(() => this.restore());
    try {
      const revision = readFileSync(join(o.dir, ".builder", "checkpoint"), "utf8").trim();
      if (/^[a-f0-9]{16}$/.test(revision)) {
        this.working = captureSource(join(o.dir, ".builder", "checkpoints", revision));
        if (this.working.revision === revision) o.activity.setCheckpoint(revision);
        else this.working = undefined;
      }
    } catch {}
  }

  revision(): string {
    return this.source?.revision ?? "unavailable";
  }

  observe(): void {
    if (this.closed || executionFor(this.o.dir)?.signal.aborted) return;
    try {
      const next = captureSource(join(this.o.dir, "app"));
      this.observationError = undefined;
      if (next.revision === this.source?.revision) return;
      const before = this.source?.files ?? new Map<string, Buffer>();
      const names = new Set([...before.keys(), ...next.files.keys()]);
      const files = [...names].filter((name) => !before.get(name)?.equals(next.files.get(name) ?? Buffer.alloc(0)) || !next.files.has(name));
      this.source = next;
      this.o.activity.publish({ type: "files.changed", revision: next.revision, files });
      clearTimeout(this.timer);
      this.timer = setTimeout(() => { void this.refresh().catch(() => {}); }, this.o.debounceMs ?? 700);
    } catch (error) {
      this.observationError = error as Error;
      this.fail(error);
    }
  }

  async refresh(): Promise<void> {
    if (this.closed) throw new Error("Preview supervisor is closed.");
    assertExecution(this.o.dir);
    clearTimeout(this.timer);
    this.observe();
    clearTimeout(this.timer);
    if (this.observationError) throw this.observationError;
    if (!this.pending) {
      this.pending = this.reconcile().finally(() => { this.pending = undefined; });
    }
    return this.pending;
  }

  async quiesce(): Promise<void> {
    clearTimeout(this.timer);
    await this.pending?.catch(() => {});
    clearTimeout(this.timer);
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    await this.pending?.catch(() => {});
  }

  tools() {
    return [defineTool({
      name: "preview_start", label: "Prepare live preview",
      description: "Install changed dependencies, apply the development schema, and wait for the live preview. Does not verify deliverables.",
      parameters: Type.Object({}),
      execute: async () => {
        await this.refresh();
        return { content: [{ type: "text" as const, text: `Development preview ready: ${this.url}; revision ${this.revision()}` }], details: {} };
      },
    })];
  }

  private async command(args: string[]): Promise<string> {
    const result = await this.exec(this.o.dir, args, { timeoutMs: 180_000 });
    if (result.code !== 0) throw new Error(`Preview preparation failed:\n${result.output.slice(-3000)}`);
    return result.output;
  }

  private async reconcile(): Promise<void> {
    try {
      for (;;) {
        const supabase = usesSupabase(this.o.dir);
        if (supabase) { requireSupabase(this.o.dir, "development"); writeSupabaseRuntime(this.o.dir); }
        const source = this.source;
        if (!source?.files.has("package.json")) throw new Error("Preview needs an application package.json.");
        const runtimeConfig = supabase ? JSON.stringify(readSupabaseConfig(this.o.dir).development) : "postgres";
        const state = this.o.activity.snapshot().preview;
        if (state?.status === "ready" && state.revision === source.revision && this.runtimeConfig === runtimeConfig) return;
        this.o.activity.setPreview({ url: this.url, revision: source.revision, status: "building" });
        if (usesManagedPostgres(this.o.dir)) await this.command(["up", "-d", "--wait", "db"]);
        const packages = ["package.json", "package-lock.json"].map((name) => source.files.get(name)?.toString() ?? "").join("\n");
        if (packages !== this.packages) {
          await this.command(["run", "--rm", "-T", "shell", "npm", "install"]);
          this.packages = packages;
        }
        const schema = schemaSource(source);
        if (usesManagedPostgres(this.o.dir) && schema !== this.schema) {
          const output = await this.command(["run", "--rm", "-T", "shell", ...PUSH_SCHEMA]);
          if (!schemaApplied(output)) throw new Error(`Development schema failed:\n${output.slice(-3000)}`);
          this.schema = schema;
        }
        this.observe();
        clearTimeout(this.timer);
        if (this.observationError) throw this.observationError;
        if (source.revision !== this.source?.revision) continue;
        assertExecution(this.o.dir);
        writeSource(join(this.o.dir, ".builder", "preview", "app"), source);
        await this.command(["up", "-d", "--wait", "--force-recreate", "web-dev"]);
        const ready = await (this.o.probe ?? probePreview)(this.url, executionFor(this.o.dir)?.signal);
        assertExecution(this.o.dir);
        this.observe();
        clearTimeout(this.timer);
        if (this.observationError) throw this.observationError;
        if (source.revision !== this.source?.revision) continue;
        if (!ready) {
          const logs = await this.command(["logs", "--no-color", "--tail", "40", "web-dev"]);
          throw new Error(`Development preview did not become ready.\n${logs.slice(-3000)}`);
        }
        this.runtimeConfig = runtimeConfig;
        this.checkpoint(source);
        this.o.activity.setPreview({ url: this.url, revision: source.revision, status: "ready" });
        return;
      }
    } catch (error) {
      this.fail(error);
      throw error;
    }
  }

  private checkpoint(source: SourceSnapshot): void {
    assertExecution(this.o.dir);
    if (this.working?.revision === source.revision) return;
    const base = join(this.o.dir, ".builder", "checkpoints");
    writeSource(join(base, source.revision), source);
    writeFileSync(join(this.o.dir, ".builder", "checkpoint"), source.revision);
    this.working = source;
    this.o.activity.setCheckpoint(source.revision);
    const older = readdirSync(base).filter((name) => /^[a-f0-9]{16}$/.test(name) && name !== source.revision);
    for (const name of older.slice(0, -1)) rmSync(join(base, name), { recursive: true, force: true });
  }

  private async restore(): Promise<void> {
    assertExecution(this.o.dir);
    if (!this.working) throw new Error("No working source checkpoint is available.");
    const base = join(this.o.dir, ".builder", "before-restore");
    mkdirSync(base, { recursive: true });
    writeSource(base, captureSource(join(this.o.dir, "app")));
    writeSource(join(this.o.dir, "app"), this.working);
    const state = loadState(this.o.dir);
    if (state.specVersion > 0) {
      saveState(this.o.dir, { ...state, stage: "checks", results: [], lastFailure: null, round: 0 });
    }
    this.observe();
    this.o.activity.publish({ type: "source.restored", revision: this.working.revision, message: "Source restored. Database contents were not restored; verification is required." });
    this.schema = schemaSource(this.working);
    await this.refresh();
  }

  private fail(error: unknown): void {
    this.o.activity.setPreview({ url: this.url, revision: this.revision(), status: "failed", error: (error as Error).message.slice(-4000) });
  }
}
