import { chmodSync, rmSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { recommendBackend, withBackend } from "../src/backend/recommend.ts";
import { prepareBackend } from "../src/backend/recipes.ts";
import { createProject } from "../src/sandbox/project.ts";
import { handleMessage } from "../src/pipeline.ts";
import { diffSpec, isUnchanged } from "../src/spec/diff.ts";
import { fakeAgents, fakeChecks, fakeTests, fakeUI, projectDir } from "./fakes.ts";
import { loadDraft, loadSpec, loadState, saveState, writeJson } from "../src/state.ts";
import { spec } from "./helpers.ts";
import type { BackendRequirements } from "../src/types.ts";

const requirements: BackendRequirements = { dataModel: "relational", transactions: false, uploads: false, realtime: false, backgroundJobs: false, services: [] };

it.each(["postgres", "supabase"] as const)("does not resurrect removed %s recipe routes during repair preparation", async provider => {
  const project = createProject(`relocated-auth-${provider}`, projectDir());
  const approved = spec([], { needsAccounts: true, backendRequirements: { ...requirements, provider } });
  await prepareBackend(project.dir, approved);
  const original = join(project.appDir, "src/app/sign-in/page.tsx");
  expect(existsSync(original)).toBe(true);
  rmSync(original);
  await prepareBackend(project.dir, approved);
  expect(existsSync(original)).toBe(false);
});

describe("backend recommendations", () => {
  it("recommends relational transactions for bookings and inventory", () => {
    for (const idea of ["booking system", "inventory orders"]) {
      expect(recommendBackend(spec([], { idea }))).toMatchObject({ recipe: "postgres", advisories: [], reason: expect.stringContaining("transactional") });
    }
  });

  it("makes shared versus private uploads explicit", () => {
    const uploads = { ...requirements, uploads: true };
    const shared = recommendBackend(spec([], { backendRequirements: uploads }));
    expect(shared).toMatchObject({ recipe: "postgres-storage", storage: "local", authentication: "none" });
    expect(shared.assumptions.join()).toContain("shared access");
    const privateFiles = recommendBackend(spec([], { needsAccounts: true, backendRequirements: uploads }));
    expect(privateFiles.recipe).toBe("postgres-auth-storage");
    expect(privateFiles.assumptions.join()).toContain("default to private ownership");
  });

  it("preserves explicitly requested auth and storage providers instead of installing defaults", async () => {
    const p = createProject("custom-providers", projectDir());
    const custom = spec([], { needsAccounts: true, backendRequirements: {
      ...requirements, uploads: true, authenticationProvider: "Clerk", storageProvider: "S3",
    } });
    const backend = recommendBackend(custom);
    expect(backend).toMatchObject({ authentication: "none", storage: "none" });
    expect(backend.advisories.join()).toMatch(/Clerk.*S3/);
    await prepareBackend(p.dir, custom);
    expect(existsSync(join(p.appDir, "src/lib/auth.ts"))).toBe(false);
    expect(existsSync(join(p.appDir, "src/lib/storage.ts"))).toBe(false);
  });

  it.each([
    { ...requirements, dataModel: "document" as const },
    { ...requirements, database: "SQLite" },
    { ...requirements, backgroundJobs: true },
    { ...requirements, realtime: true },
    { ...requirements, services: ["Google Calendar"] },
  ])("reports custom implementation needs without rejecting requirements", (backendRequirements) => {
    expect(recommendBackend(spec([], { backendRequirements })).advisories.length).toBeGreaterThan(0);
  });

  it("does not trust model-supplied recommendations", () => {
    const original = spec([], { backendRequirements: { ...requirements, services: ["Stripe"] } });
    const forged = { ...original, backend: { ...recommendBackend(original), advisories: [] } };
    expect(withBackend(forged).backend?.advisories.join()).toContain("Stripe");
  });

  it("treats backend-only changes as a real change", () => {
    const first = spec([], { backendRequirements: requirements });
    const next = { ...first, backendRequirements: { ...requirements, uploads: true } };
    expect(isUnchanged(diffSpec(first, next))).toBe(false);
  });

  it("shows advisory notes and builds approved requirements outside the recipes", async () => {
    const dir = projectDir();
    const fake = fakeAgents([spec([], { backendRequirements: { ...requirements, dataModel: "document" } })]);
    const { ui, said } = fakeUI();
    const prepare = vi.fn();
    await handleMessage({ dir, agents: fake.agents, ui, prepare, checks: fakeChecks().checks, tests: fakeTests() }, "Use a document database");
    expect(said.join()).toContain("NoSQL");
    expect(fake.builds()).toBe(1);
    expect(prepare).toHaveBeenCalledOnce();
    expect(loadSpec(dir)?.backendRequirements?.dataModel).toBe("document");
    expect(loadState(dir).stage).toBe("done");
    expect(loadDraft(dir)?.backend?.advisories.length).toBeGreaterThan(0);
  });

  it("installs recipes only after approval and before building", async () => {
    const calls: string[] = [];
    const dir = projectDir();
    const fake = fakeAgents([spec()]);
    fake.agents.build = async () => { calls.push("build"); };
    await handleMessage({ dir, agents: fake.agents, ui: fakeUI().ui, checks: fakeChecks().checks, tests: fakeTests(),
      prepare: async () => { expect(loadSpec(dir)).not.toBeNull(); calls.push("prepare"); } }, "tracker");
    expect(calls).toEqual(["prepare", "build"]);
    expect(loadSpec(dir)?.backend?.recipe).toBe("postgres");
  });
});

describe("maintained backend recipes", () => {
  it("keeps the runtime secret stable, private and outside application source", () => {
    const root = projectDir();
    const p = createProject("runtime", root);
    const path = join(p.dir, ".builder", "runtime", "auth-secret");
    const secret = readFileSync(path, "utf8");
    expect(secret.length).toBe(64);
    chmodSync(path, 0o644);
    createProject("runtime", root);
    expect(readFileSync(path, "utf8")).toBe(secret);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(p.dir, "compose.yaml"), "utf8")).not.toContain(secret);
    expect(existsSync(join(p.appDir, ".env"))).toBe(false);
  });

  it("installs storage idempotently and preserves customized recipe files", async () => {
    const p = createProject("storage", projectDir());
    const selected = spec([], { backendRequirements: { ...requirements, uploads: true } });
    await prepareBackend(p.dir, selected);
    const path = join(p.appDir, "src", "lib", "storage.ts");
    expect(existsSync(path)).toBe(true);
    writeFileSync(path, "custom storage");
    await prepareBackend(p.dir, selected);
    expect(readFileSync(path, "utf8")).toBe("custom storage");
    expect(readFileSync(join(p.appDir, "src", "lib", "storage-user.ts"), "utf8")).toContain('return "public"');
  });

  it("adds maintained auth tables and upgrades shared uploads to authenticated ownership", async () => {
    const p = createProject("private-files", projectDir());
    const base = spec([], { backendRequirements: { ...requirements, uploads: true } });
    await prepareBackend(p.dir, base);
    await prepareBackend(p.dir, { ...base, needsAccounts: true });
    const pkg = JSON.parse(readFileSync(join(p.appDir, "package.json"), "utf8"));
    expect(pkg.dependencies["better-auth"]).toMatch(/^\d+\.\d+\.\d+$/);
    const adapter = readFileSync(join(p.appDir, "src", "lib", "storage-user.ts"), "utf8");
    expect(adapter).toContain("getCurrentUser");
    expect(adapter).toContain('new Error("Unauthorized")');
    expect(adapter).not.toContain('return "public"');
    const schemaPath = join(p.appDir, "src", "db", "schema.ts");
    writeFileSync(schemaPath, readFileSync(schemaPath, "utf8") + '\nexport const customTable = "keep";\n');
    await prepareBackend(p.dir, { ...base, needsAccounts: true });
    const schema = readFileSync(schemaPath, "utf8");
    expect(schema.match(/export \* from "\.\/auth-schema"/g)).toHaveLength(1);
    expect(schema).toContain("customTable");
    expect(existsSync(join(p.appDir, "src", "app", "account", "page.tsx"))).toBe(true);
  });

  it("does not overwrite unrelated existing files on first install", async () => {
    const p = createProject("conflict", projectDir());
    mkdirSync(join(p.appDir, "src", "lib"), { recursive: true });
    writeFileSync(join(p.appDir, "src", "lib", "storage.ts"), "existing implementation");
    const note = vi.fn();
    await expect(prepareBackend(p.dir, spec([], { backendRequirements: { ...requirements, uploads: true } }), note)).resolves.toBeUndefined();
    expect(note).toHaveBeenCalledWith(expect.stringContaining("Starter installation deferred"));
    expect(readFileSync(join(p.appDir, "src", "lib", "storage.ts"), "utf8")).toBe("existing implementation");
    expect(existsSync(join(p.appDir, "src", "app", "uploads", "page.tsx"))).toBe(false);
  });

  it("does not force maintained dependency versions on custom implementations", async () => {
    const p = createProject("custom-auth", projectDir());
    const pkgPath = join(p.appDir, "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    pkg.dependencies["better-auth"] = "custom-version";
    writeJson(pkgPath, pkg);
    const note = vi.fn();
    await expect(prepareBackend(p.dir, spec([], { needsAccounts: true }), note)).resolves.toBeUndefined();
    expect(note).toHaveBeenCalledWith(expect.stringContaining("custom-version"));
    expect(JSON.parse(readFileSync(pkgPath, "utf8")).dependencies["better-auth"]).toBe("custom-version");
    expect(existsSync(join(p.appDir, "src", "lib", "auth.ts"))).toBe(false);
  });

  it("leaves database-specific recipes to custom implementation for an explicitly named database", async () => {
    const p = createProject("custom", projectDir());
    const custom = spec([], { needsAccounts: true, backendRequirements: { ...requirements, database: "MongoDB", uploads: true } });
    await expect(prepareBackend(p.dir, custom)).resolves.toBeUndefined();
    expect(recommendBackend(custom)).toMatchObject({ authentication: "none", storage: "none" });
    expect(existsSync(join(p.appDir, "src", "lib", "auth.ts"))).toBe(false);
  });

  it("resumes legacy saved specs whose recipe gaps previously blocked building", async () => {
    const dir = projectDir();
    const custom = spec([], { backendRequirements: { ...requirements, realtime: true, services: ["Stripe"] } });
    const { advisories, ...backend } = recommendBackend(custom);
    writeJson(join(dir, ".builder", "spec.json"), { ...custom, backend: { ...backend, unsupported: advisories } });
    saveState(dir, { ...loadState(dir), stage: "build", specVersion: 1 });
    const fake = fakeAgents([custom]);
    await handleMessage({ dir, agents: fake.agents, ui: fakeUI().ui, tests: fakeTests(), checks: fakeChecks().checks }, "continue");
    expect(fake.builds()).toBe(1);
    expect(loadState(dir).stage).toBe("done");
  });
});
