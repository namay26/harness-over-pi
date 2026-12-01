import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type Provider = "supabase" | "vercel";
export type TargetEnvironment = "development" | "test" | "production";
export const ENVIRONMENTS: TargetEnvironment[] = ["development", "test", "production"];
export const TEST_SECRET_REF = "HARNESS_CONNECTION_SUPABASE_TEST";
export interface SupabaseConnection {
  targets: Partial<Record<TargetEnvironment, { url: string; publishableKey: string; schemaHash: string; managementToken?: string; authorization?: "account" }>>;
  testAdminKey?: string;
  resetNonce: string;
}
export interface VercelConnection { projectId: string; teamId?: string; productionUrl?: string; token?: string; authorization?: "account" }
export interface ProviderAuthorization { accessToken: string; refreshToken?: string; expiresAt?: number }
export interface Connections { supabase?: SupabaseConnection; vercel?: VercelConnection; disabled?: Provider[]; authorizations?: Partial<Record<Provider, ProviderAuthorization>> }
const ROOT = fileURLToPath(new URL("../../.harness/connections/", import.meta.url));

// Keep project credentials in host-only files outside every generated application workspace.
export class ConnectionStore {
  private file: string;
  private directory: string;

  constructor(projectDir: string, root = ROOT) {
    const requested = resolve(root);
    const parent = dirname(requested);
    if (existsSync(parent) && lstatSync(parent).isSymbolicLink()) throw new Error("Connection storage cannot use symbolic links.");
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const directory = join(realpathSync(parent), basename(requested));
    if (existsSync(directory) && lstatSync(directory).isSymbolicLink()) throw new Error("Connection storage cannot use symbolic links.");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    this.directory = directory;
    const id = createHash("sha256").update(resolve(projectDir)).digest("hex");
    this.file = join(directory, `${id}.json`);
  }

  // Read only a bounded ordinary credentials file; callers must never return this object to agents.
  read(): Connections {
    if (lstatSync(this.directory).isSymbolicLink()) throw new Error("Connection storage cannot use symbolic links.");
    if (!existsSync(this.file)) return {};
    const stat = lstatSync(this.file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536) throw new Error("Invalid connection storage file.");
    try {
      const value = JSON.parse(readFileSync(this.file, "utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid credentials object.");
      return value;
    }
    catch { throw new Error("Could not read local connection storage."); }
  }

  // Atomically replace local credentials without recording them in harness events or application files.
  write(value: Connections): void {
    this.read();
    const serialized = JSON.stringify(value);
    if (Buffer.byteLength(serialized) > 65536) throw new Error("Connection storage exceeds its local size limit.");
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, serialized, { mode: 0o600, flag: "wx" });
      renameSync(temporary, this.file);
      chmodSync(this.file, 0o600);
    } finally { if (existsSync(temporary)) unlinkSync(temporary); }
  }

  // Bind confirmations and validation results to the exact credential version without exposing it.
  revision(): string {
    return createHash("sha256").update(JSON.stringify(this.read())).digest("hex");
  }

  // Share account authorization across local projects without sharing their environment assignments.
  accounts(): ConnectionStore {
    return new ConnectionStore(join(this.directory, "provider-accounts"), this.directory);
  }
}
