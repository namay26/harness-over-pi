import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { schemaApplied } from "../sandbox/database.ts";
import { DOCKERFILE, releaseCompose, sharedCompose } from "./templates.ts";
import type { DeployArtifact, DeployConfig, DeployExec, DeploymentJournal, DeploymentRecord } from "./types.ts";

export type { DeployArtifact, DeployConfig, DeployExec, DeploymentJournal, DeploymentRecord } from "./types.ts";

interface Options {
  projectDir: string;
  journal: DeploymentJournal;
  exec?: DeployExec;
  authorize?: () => void;
}

// Quote operator configuration as a single remote shell argument.
function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

// Execute fixed transport commands with cancellation and bounded diagnostic output.
const transport: DeployExec = (command, args, options) => new Promise((resolve, reject) => {
  const child = spawn(command, args, { signal: options.signal, timeout: options.timeoutMs, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const collect = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-16_000); };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  child.on("error", reject);
  child.on("close", (code) => resolve({ code: code ?? 1, output }));
});

// Validate the single-host MVP target before starting any external action.
export function validateDeployConfig(config: DeployConfig): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(config.sshHost)) throw new Error("Use an operator-configured SSH host alias.");
  if (!/^[a-z][a-z0-9-]{0,30}$/.test(config.projectName)) throw new Error("Invalid deployment project name.");
  for (const path of [config.directory, config.environmentFile]) {
      if (!/^\/[a-zA-Z0-9_./-]+$/.test(path) || path.split("/").some((part) => part === "." || part === "..") || path.includes("//") || path.endsWith("/")) throw new Error("Use safe absolute remote directory and environment-file paths.");
  }
  if (!Number.isInteger(config.port) || config.port < 1024 || config.port >= 65535) throw new Error("Deployment port must be between 1024 and 65534; the following port is reserved for candidate checks.");
  const url = new URL(config.baseUrl);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash || url.search || url.pathname !== "/") throw new Error("Deployment baseUrl must be an HTTP(S) origin without credentials.");
}

// Hash stable deployment metadata without reading any secret values.
function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
}

// Keep equivalent configuration objects idempotent regardless of property insertion order.
function configHash(config: DeployConfig): string {
  return hash([config.sshHost, config.directory, config.projectName, config.port, config.baseUrl, config.environmentFile]);
}

// Copy verified application source without local secrets, generated outputs, or symlinks.
function stageSource(source: string, destination: string): void {
  let bytes = 0;
  let count = 0;
  const copy = (from: string, to: string) => {
    mkdirSync(to, { recursive: true });
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      if (["node_modules", ".next", ".next-dev", ".git", ".builder"].includes(entry.name) || entry.name === ".env" || entry.name.startsWith(".env.")) continue;
      const path = join(from, entry.name);
      if (entry.isSymbolicLink()) throw new Error("Deployment artifacts must not contain symlinks.");
      if (entry.isDirectory()) { copy(path, join(to, entry.name)); continue; }
      if (!entry.isFile()) throw new Error("Deployment artifacts must contain ordinary source files.");
      const body = readFileSync(path);
      bytes += body.length;
      if (++count > 1000 || bytes > 64_000_000) throw new Error("Deployment artifact exceeds the MVP source limit.");
      writeFileSync(join(to, entry.name), body);
    }
  };
  copy(source, destination);
}

export class DeploymentManager {
  private exec: DeployExec;

  constructor(private options: Options) {
    this.exec = options.exec ?? transport;
  }

  async deploy(artifact: DeployArtifact, config: DeployConfig, signal?: AbortSignal): Promise<DeploymentRecord> {
    validateDeployConfig(config);
    if (!/^[a-z0-9][a-z0-9-]{7,63}$/.test(artifact.id) || !artifact.revision || !artifact.schemaHash || !artifact.specHash || !Number.isFinite(Date.parse(artifact.verifiedAt))) throw new Error("Invalid verified deployment artifact.");
    if (!isAbsolute(artifact.sourceDir) || !existsSync(join(artifact.sourceDir, "package-lock.json")) || lstatSync(artifact.sourceDir).isSymbolicLink()) throw new Error("Deployment requires frozen source and package-lock.json.");
    const current = this.options.journal.get(this.currentKey(config));
    const configuration = configHash(config);
    if (current?.id === artifact.id && current.configHash === configuration && current.stage === "deployed") return current;
    const schemaState = current ?? this.options.journal.get(`${this.currentKey(config)}:schema`);
    if (schemaState && schemaState.schemaHash !== artifact.schemaHash) throw new Error("Production schema changes require an operator-reviewed migration. Automatic deployment is blocked.");
    const key = this.key(artifact.id, config);
    let record = this.options.journal.get(key);
    if (record && (record.revision !== artifact.revision || record.schemaHash !== artifact.schemaHash || record.specHash !== artifact.specHash)) throw new Error("Artifact IDs cannot be reused for different verified source.");
    if (!record || record.stage === "failed" || record.stage === "deployed") {
      record = { ...artifact, config: { ...config }, configHash: configuration, stage: "preparing", url: config.baseUrl, previousKey: current ? this.key(current.id, current.config) : undefined, updatedAt: new Date().toISOString() };
    }
    this.save(key, record);
    try {
      if (record.stage === "preparing") {
        await this.upload(record, signal);
        record = this.save(key, { ...record, stage: "uploaded" });
      }
      if (record.stage === "uploaded") {
        await this.build(record, current, signal);
        record = this.save(key, { ...record, stage: "built" });
      }
      if (record.stage === "built") {
        await this.start(record, config.port + 1, false, signal);
        await this.smoke(record, `http://127.0.0.1:${config.port + 1}`, signal);
        record = this.save(key, { ...record, stage: "checked" });
      }
      record = this.save(key, { ...record, stage: "promoting" });
      await this.promote(record, current, signal);
      record = this.save(key, { ...record, stage: "deployed", error: undefined });
      this.save(this.currentKey(config), record);
      return record;
    } catch (error) {
      if (["built", "checked", "promoting"].includes(record.stage)) {
        await this.remote(record.config, `${this.compose(record, config.port + 1)} stop app`, signal).catch(() => {});
      }
      const message = error instanceof Error ? error.message : "Deployment failed.";
      this.save(key, { ...record, stage: "failed", error: message });
      throw error;
    }
  }

  async status(config: DeployConfig, signal?: AbortSignal): Promise<DeploymentRecord | undefined> {
    validateDeployConfig(config);
    const record = this.options.journal.get(this.currentKey(config));
    if (!record) return undefined;
    try {
      await this.remote(record.config, `${this.compose(record, record.config.port)} ps --status running --services | grep -qx app\ncurl --fail --silent --show-error --max-time 5 --output /dev/null ${quote(record.url)}`, signal, false);
      return { ...record, healthy: true };
    } catch { signal?.throwIfAborted(); return { ...record, healthy: false }; }
  }

  async rollback(config: DeployConfig, signal?: AbortSignal): Promise<DeploymentRecord> {
    validateDeployConfig(config);
    const current = this.options.journal.get(this.currentKey(config));
    const previous = current?.previousKey ? this.options.journal.get(current.previousKey) : undefined;
    if (!current || !previous) throw new Error("No previous deployed version is available.");
    if (current.schemaHash !== previous.schemaHash) throw new Error("Rollback across database schema versions requires operator recovery.");
    await this.remote(previous.config, `test -f ${quote(`${this.releaseDir(previous)}/compose.yaml`)} && docker image inspect ${quote(`${previous.config.projectName}:${this.releaseId(previous)}`)} >/dev/null`, signal, false);
    let record: DeploymentRecord = { ...previous, stage: "built", previousKey: this.key(current.id, current.config) };
    const key = this.key(record.id, record.config);
    this.save(key, record);
    try {
      await this.start(record, record.config.port + 1, false, signal);
      await this.smoke(record, `http://127.0.0.1:${record.config.port + 1}`, signal);
      record = this.save(key, { ...record, stage: "promoting" });
      await this.promote(record, current, signal);
      record = this.save(key, { ...record, stage: "deployed", error: undefined });
      this.save(this.currentKey(config), record);
      return record;
    } catch (error) {
      await this.remote(record.config, `${this.compose(record, record.config.port + 1)} stop app`, signal).catch(() => {});
      this.save(key, { ...record, stage: "failed", error: error instanceof Error ? error.message : "Rollback failed." });
      throw error;
    }
  }

  private currentKey(config: DeployConfig): string {
    return `deployment:${hash([config.sshHost, config.directory, config.projectName])}:current`;
  }

  private key(id: string, config: DeployConfig): string {
    return `deployment:${hash([config.sshHost, config.directory, config.projectName])}:${id}:${configHash(config)}`;
  }

  private save(key: string, record: DeploymentRecord): DeploymentRecord {
    this.options.authorize?.();
    const saved = { ...record, updatedAt: new Date().toISOString() };
    this.options.journal.put(key, saved);
    return saved;
  }

  private releaseId(record: DeploymentRecord): string {
    return `${record.id}-${record.configHash.slice(0, 8)}`;
  }

  private releaseDir(record: DeploymentRecord): string {
    return `${record.config.directory}/releases/${this.releaseId(record)}`;
  }

  private compose(record: DeploymentRecord, port: number, bind = "127.0.0.1"): string {
    return `APP_PORT=${port} DEPLOY_BIND=${bind} DEPLOY_ENV_FILE=${quote(record.config.environmentFile)} docker compose --env-file ${quote(record.config.environmentFile)} -p ${quote(`${record.config.projectName}-${this.releaseId(record)}`)} -f ${quote(`${this.releaseDir(record)}/compose.yaml`)}`;
  }

  private async command(command: string, args: string[], signal?: AbortSignal, mutates = true): Promise<string> {
    signal?.throwIfAborted();
    if (mutates) this.options.authorize?.();
    const result = await this.exec(command, args, { signal, timeoutMs: 900_000 });
    signal?.throwIfAborted();
    if (result.code !== 0) throw new Error(`Deployment ${command} action failed (exit ${result.code}). Inspect logs on the configured host.`);
    return result.output;
  }

  private remote(config: DeployConfig, script: string, signal?: AbortSignal, mutates = true): Promise<string> {
    const operation = mutates
      ? `mkdir -p ${quote(config.directory)}\nflock -w 30 ${quote(`${config.directory}/.deploy.lock`)} sh -c ${quote(`set -eu\n${script}`)}`
      : script;
    return this.command("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", config.sshHost, `set -eu\n${operation}`], signal, mutates);
  }

  private async upload(record: DeploymentRecord, signal?: AbortSignal): Promise<void> {
    this.options.authorize?.();
    const staging = join(this.options.projectDir, ".builder", "deploy", this.releaseId(record));
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    stageSource(record.sourceDir, join(staging, "app"));
    writeFileSync(join(staging, "Dockerfile"), DOCKERFILE);
    writeFileSync(join(staging, "compose.yaml"), releaseCompose(record.config, this.releaseId(record)));
    writeFileSync(join(staging, "shared-compose.yaml"), sharedCompose(record.config));
    const archive = `${staging}.tar.gz`;
    await this.command("tar", ["-czf", archive, "-C", staging, "."], signal);
    const dir = this.releaseDir(record);
    const uploaded = `${dir}.${randomUUID()}.tar.gz`;
    await this.remote(record.config, `test -f ${quote(record.config.environmentFile)}\nmkdir -p ${quote(dir)}`, signal);
    await this.command("scp", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", archive, `${record.config.sshHost}:${uploaded}`], signal);
    await this.remote(record.config, `tar --no-same-owner -xzf ${quote(uploaded)} -C ${quote(dir)}\ncp ${quote(`${dir}/shared-compose.yaml`)} ${quote(`${record.config.directory}/shared-compose.yaml`)}\nrm -f ${quote(uploaded)}`, signal);
  }

  private async build(record: DeploymentRecord, current: DeploymentRecord | undefined, signal?: AbortSignal): Promise<void> {
    const config = record.config;
    const provisioned = current ?? this.options.journal.get(`${this.currentKey(config)}:schema`);
    const shared = `docker compose --env-file ${quote(config.environmentFile)} -p ${quote(`${config.projectName}-data`)} -f ${quote(`${config.directory}/shared-compose.yaml`)}`;
    await this.remote(config, `${shared} up -d --wait db`, signal);
    if (!provisioned) {
      const countSql = "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'";
      const query = `PGPASSWORD="$POSTGRES_PASSWORD" psql -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc ${quote(countSql)}`;
      const count = await this.remote(config, `${shared} exec -T db sh -c ${quote(query)}`, signal, false);
      if (count.trim() !== "0") throw new Error("Production database is not empty. Initial schema setup requires operator-reviewed migration; no automatic changes were applied.");
    }
    const compose = this.compose(record, config.port + 1);
    await this.remote(config, `${compose} build app`, signal);
    const validateDatabase = 'const u=new URL(process.env.DATABASE_URL||"invalid");if(!["postgres:","postgresql:"].includes(u.protocol)||u.hostname!=="db"||(u.port&&u.port!=="5432")||decodeURIComponent(u.username)!==(process.env.POSTGRES_USER||"app")||decodeURIComponent(u.password)!==process.env.POSTGRES_PASSWORD||decodeURIComponent(u.pathname)!=="/"+(process.env.POSTGRES_DB||"app"))throw Error("DATABASE_URL must target the configured managed deployment database")';
    await this.remote(config, `${compose} run --rm --no-deps app node -e ${quote(validateDatabase)}`, signal);
    if (!provisioned) {
      const applied = await this.remote(config, `${compose} run --rm --no-deps app node node_modules/drizzle-kit/bin.cjs push --config drizzle.config.ts`, signal);
      if (!schemaApplied(applied)) throw new Error("Initial production schema was not confirmed. Inspect the database and apply an operator-reviewed migration before retrying.");
      this.save(`${this.currentKey(config)}:schema`, record);
    }
    await this.remote(config, `${compose} run --rm --no-deps app node node_modules/next/dist/bin/next build`, signal);
  }

  private start(record: DeploymentRecord, port: number, publicPort: boolean, signal?: AbortSignal): Promise<string> {
    return this.remote(record.config, `${this.compose(record, port, publicPort ? "0.0.0.0" : "127.0.0.1")} up -d --no-build --force-recreate app`, signal);
  }

  private smoke(record: DeploymentRecord, url: string, signal?: AbortSignal): Promise<string> {
    return this.remote(record.config, `attempt=0\nuntil curl --fail --silent --show-error --max-time 5 --output /dev/null ${quote(url)}; do\n  attempt=$((attempt + 1))\n  [ "$attempt" -lt 20 ] || exit 1\n  sleep 1\ndone`, signal, false);
  }

  private async promote(record: DeploymentRecord, previous: DeploymentRecord | undefined, signal?: AbortSignal): Promise<void> {
    try {
      if (previous && this.releaseId(previous) !== this.releaseId(record)) await this.remote(previous.config, `${this.compose(previous, previous.config.port)} stop app`, signal);
      await this.start(record, record.config.port, true, signal);
      await this.smoke(record, record.url, signal);
    } catch (error) {
      if (previous) {
        try {
          await this.remote(record.config, `${this.compose(record, record.config.port)} stop app`, signal);
          await this.start(previous, previous.config.port, true, signal);
          await this.smoke(previous, previous.url, signal);
        } catch {
          signal?.throwIfAborted();
          throw new Error("Promotion failed and the previous application could not be confirmed healthy. Inspect the configured host before retrying.");
        }
      }
      throw error;
    }
  }
}
