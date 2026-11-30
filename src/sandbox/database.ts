import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadSpec } from "../state.ts";
import { recommendBackend } from "../backend/recommend.ts";

// drizzle-kit exits 0 even when the database rejects the change, so look for what success prints.
export const PUSH_SCHEMA = ["npx", "--no-install", "drizzle-kit", "push", "--force"];
export const schemaApplied = (output: string) => /Changes applied|No changes detected/.test(output);

// Apply managed Postgres tooling only when the approved app uses that starter database.
export function usesManagedPostgres(dir: string): boolean {
  if (!existsSync(join(dir, ".builder", "harness.sqlite")) && !existsSync(join(dir, ".builder", "spec.json"))) return true;
  const spec = loadSpec(dir);
  const requirements = spec?.backendRequirements;
  if ((requirements?.provider ?? spec?.backend?.provider) === "supabase") return false;
  if (requirements?.externalDatabase) return false;
  if (requirements?.database && !/^postgres(?:ql)?$/i.test(requirements.database)) return false;
  return requirements?.dataModel !== "none" || !!spec && recommendBackend(spec).authentication === "email-password";
}
