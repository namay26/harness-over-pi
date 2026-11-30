import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { prepareBackend } from "../src/backend/recipes.ts";
import { recommendBackend } from "../src/backend/recommend.ts";
import { createProject } from "../src/sandbox/project.ts";
import { projectDir } from "./fakes.ts";
import { spec } from "./helpers.ts";
import type { BackendRequirements } from "../src/types.ts";

const requirements: BackendRequirements = { provider: "supabase", dataModel: "relational", transactions: false,
  uploads: false, realtime: false, backgroundJobs: false, services: [] };
const selected = (uploads = false) => spec([], { needsAccounts: true, backendRequirements: { ...requirements, uploads } });

// Run maintained upload handlers with a fake request-scoped client, without remote services.
function uploadModule(createClient: () => Promise<unknown>) {
  const path = join(process.cwd(), "recipes/supabase/files/src/lib/supabase/uploads.ts");
  const source = readFileSync(path, "utf8")
    .replace('import { randomUUID } from "node:crypto";', 'const { randomUUID } = require("node:crypto");')
    .replace('import { createSupabaseServerClient } from "./server";', 'const { createSupabaseServerClient } = require("./server");')
    .replace(/export (async )?function (\w+)/g, "exports.$2 = $1function $2");
  const body = stripTypeScriptTypes(source);
  const module = { exports: {} as Record<string, (...args: any[]) => Promise<any>> };
  const require = createRequire(import.meta.url);
  new Function("require", "module", "exports", body)((name: string) => name === "./server"
    ? { createSupabaseServerClient: createClient } : require(name), module, module.exports);
  return module.exports;
}

describe("maintained Supabase provider", () => {
  it("selects Supabase explicitly while preserving the Postgres default", () => {
    expect(recommendBackend(spec()).provider).toBe("postgres");
    expect(recommendBackend(selected())).toMatchObject({ provider: "supabase", recipe: "supabase-auth", authentication: "email-password", advisories: [] });
    expect(recommendBackend(spec([], { idea: "A notes app using Supabase" }))).toMatchObject({ provider: "supabase", recipe: "supabase", advisories: [] });
    expect(recommendBackend(spec([], { backendRequirements: { ...requirements, services: ["Supabase"] } })).advisories).toEqual([]);
  });

  it("keeps recipe gaps advisory and leaves shared uploads to custom implementation", () => {
    const shared = recommendBackend(spec([], { backendRequirements: { ...requirements, uploads: true } }));
    expect(shared.advisories.join()).toContain("assumes signed-in accounts");
    expect(shared).toMatchObject({ recipe: "supabase", storage: "none" });
    expect(recommendBackend(selected(true))).toMatchObject({ recipe: "supabase-auth-storage", storage: "supabase", advisories: [] });
    expect(recommendBackend(spec([], { backendRequirements: { ...requirements, services: ["Stripe"] } })).advisories.join()).toContain("Stripe");
  });

  it("installs request-scoped auth clients and reviewed RLS SQL without app credentials", async () => {
    const p = createProject("supabase-auth", projectDir());
    await prepareBackend(p.dir, selected());
    const pkg = JSON.parse(readFileSync(join(p.appDir, "package.json"), "utf8"));
    expect(pkg.dependencies["@supabase/ssr"]).toBe("0.12.7");
    expect(pkg.dependencies["@supabase/supabase-js"]).toBe("2.119.2");
    const server = readFileSync(join(p.appDir, "src/lib/supabase/server.ts"), "utf8");
    expect(server).toContain("await cookies()");
    expect(server).toContain("return createServerClient");
    const config = readFileSync(join(p.appDir, "src/lib/supabase/config.ts"), "utf8");
    expect(config).toContain("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY");
    expect(config).toContain("NEXT_PUBLIC_SUPABASE_ANON_KEY");
    expect(config).not.toContain("SERVICE_ROLE");
    const sql = readFileSync(join(p.appDir, "supabase/schema.sql"), "utf8");
    expect(sql).toContain("ENABLE ROW LEVEL SECURITY");
    expect(sql).toContain("owner_id = (SELECT auth.uid())");
    expect(existsSync(join(p.appDir, "src/app/sign-in/page.tsx"))).toBe(true);
    expect(existsSync(join(p.appDir, "src/db/auth-schema.ts"))).toBe(false);
    expect(existsSync(join(p.appDir, ".env"))).toBe(false);
  });

  it("installs private storage metadata, owner-folder policies and usable upload pages", async () => {
    const p = createProject("supabase-storage", projectDir());
    await prepareBackend(p.dir, selected(true));
    const sql = readFileSync(join(p.appDir, "supabase/schema.sql"), "utf8");
    expect(sql).toContain("public.app_uploads ENABLE ROW LEVEL SECURITY");
    expect(sql).toContain("'uploads', 'uploads', false");
    expect(sql).toContain("(storage.foldername(name))[1]=(SELECT auth.uid()::text)");
    expect(sql).toContain("must be private");
    expect(existsSync(join(p.appDir, "src/app/api/uploads/[id]/route.ts"))).toBe(true);
    expect(readFileSync(join(p.appDir, "src/components/supabase-uploads.tsx"), "utf8")).toContain("private to your signed-in account");
    expect(readFileSync(join(p.appDir, "src/app/uploads/page.tsx"), "utf8")).toContain('redirect("/sign-in")');
  });

  it("uses an explicit shared RLS policy only when no accounts were requested", async () => {
    const p = createProject("supabase-shared", projectDir());
    await prepareBackend(p.dir, spec([], { backendRequirements: requirements }));
    expect(readFileSync(join(p.appDir, "supabase/schema.sql"), "utf8")).toContain("TO anon, authenticated USING (true)");
    expect(existsSync(join(p.appDir, "src/app/sign-in/page.tsx"))).toBe(false);
  });

  it("preserves customized recipe source on repeat preparation", async () => {
    const p = createProject("supabase-repeat", projectDir());
    await prepareBackend(p.dir, selected());
    const path = join(p.appDir, "src/lib/supabase/items.ts");
    writeFileSync(path, "custom application data operations");
    await prepareBackend(p.dir, selected());
    expect(readFileSync(path, "utf8")).toBe("custom application data operations");
  });

  it("defers starter installation without blocking custom provider and ownership migrations", async () => {
    const note = vi.fn();
    const local = createProject("local-existing", projectDir());
    await prepareBackend(local.dir, spec());
    const localRecord = readFileSync(join(local.dir, ".builder", "recipes.json"), "utf8");
    await expect(prepareBackend(local.dir, selected(), note)).resolves.toBeUndefined();
    expect(readFileSync(join(local.dir, ".builder", "recipes.json"), "utf8")).toBe(localRecord);
    const remote = createProject("remote-existing", projectDir());
    await prepareBackend(remote.dir, selected());
    const sql = readFileSync(join(remote.appDir, "supabase", "schema.sql"), "utf8");
    await expect(prepareBackend(remote.dir, spec(), note)).resolves.toBeUndefined();
    await expect(prepareBackend(remote.dir, selected(true), note)).resolves.toBeUndefined();
    expect(readFileSync(join(remote.appDir, "supabase", "schema.sql"), "utf8")).toBe(sql);
    expect(note).toHaveBeenCalledTimes(3);
  });

  it("resolves a new authenticated client for each upload listing", async () => {
    let owner = "alice";
    const createClient = vi.fn(async () => ({ auth: { getUser: async () => ({ data: { user: { id: owner } }, error: null }) },
      from: () => ({ select: () => ({ order: () => ({ limit: async () => ({ data: [{ id: owner }], error: null }) }) }) }) }));
    const uploads = uploadModule(createClient);
    expect(await uploads.listUploads!()).toEqual([{ id: "alice" }]);
    owner = "bob";
    expect(await uploads.listUploads!()).toEqual([{ id: "bob" }]);
    expect(createClient).toHaveBeenCalledTimes(2);
  });

  it("rejects private upload reads without a user or with another owner's metadata", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const anonymous = uploadModule(async () => ({ auth: { getUser: async () => ({ data: { user: null }, error: null }) } }));
    await expect(anonymous.listUploads!()).rejects.toMatchObject({ status: 401 });
    const download = vi.fn();
    const uploads = uploadModule(async () => ({ auth: { getUser: async () => ({ data: { user: { id: "alice" } }, error: null }) },
      from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { id, owner_id: "bob", object_path: `bob/${id}` }, error: null }) }) }) }),
      storage: { from: () => ({ download }) } }));
    await expect(uploads.downloadUpload!(id)).rejects.toMatchObject({ status: 404 });
    expect(download).not.toHaveBeenCalled();
  });
});
