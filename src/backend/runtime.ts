import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Keep runtime secrets and upload data outside agent-editable application source.
export function ensureBackendRuntime(dir: string): void {
  const runtime = join(dir, ".builder", "runtime");
  mkdirSync(runtime, { recursive: true, mode: 0o700 });
  chmodSync(runtime, 0o700);
  for (const name of ["development.env", "test.env"]) {
    const file = join(runtime, name);
    if (!existsSync(file)) writeFileSync(file, "", { flag: "wx", mode: 0o600 });
  }
  const secret = join(runtime, "auth-secret");
  if (!existsSync(secret)) writeFileSync(secret, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
  chmodSync(secret, 0o600);
  for (const folder of ["uploads", "test-uploads"]) mkdirSync(join(dir, ".builder", folder), { recursive: true, mode: 0o700 });
}
