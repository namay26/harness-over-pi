import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { recommendBackend, withBackend } from "../src/backend/recommend.ts";
import { prepareBackend } from "../src/backend/recipes.ts";
import { createProject } from "../src/sandbox/project.ts";
import { handleMessage } from "../src/pipeline.ts";
import { diffSpec, isUnchanged } from "../src/spec/diff.ts";
import { fakeAgents, fakeChecks, fakeTests, fakeUI, projectDir } from "./fakes.ts";
import { loadDraft, loadSpec, loadState } from "../src/state.ts";
import { spec } from "./helpers.ts";
import type { BackendRequirements } from "../src/types.ts";

const requirements: BackendRequirements = { dataModel: "relational", transactions: false, uploads: false, realtime: false, backgroundJobs: false, services: [] };

describe("backend recommendations", () => {
  it("recommends relational transactions for bookings and inventory", () => {
    for (const idea of ["booking system", "inventory orders"]) {
      expect(recommendBackend(spec([], { idea }))).toMatchObject({ recipe: "postgres", unsupported: [], reason: expect.stringContaining("transactional") });
    }
  });

  it("makes shared versus private uploads explicit", () => {
    const uploads = { ...requirements, uploads: true };
    const shared = recommendBackend(spec([], { backendRequirements: uploads }));
    expect(shared).toMatchObject({ recipe: "postgres-storage", storage: "local", authentication: "none" });
    expect(shared.assumptions.join()).toContain("shared by all visitors");
    const privateFiles = recommendBackend(spec([], { needsAccounts: true, backendRequirements: uploads }));
    expect(privateFiles.recipe).toBe("postgres-auth-storage");
    expect(privateFiles.assumptions.join()).toContain("private to the signed-in owner");
  });

  it.each([
    { ...requirements, dataModel: "document" as const },
    { ...requirements, database: "SQLite" },
    { ...requirements, backgroundJobs: true },
    { ...requirements, realtime: true },
    { ...requirements, services: ["Google Calendar"] },
  ])("reports unsupported requirements instead of claiming they can be provisioned", (backendRequirements) => {
    expect(recommendBackend(spec([], { backendRequirements })).unsupported.length).toBeGreaterThan(0);
  });

  it("does not trust model-supplied recommendations", () => {
    const original = spec([], { backendRequirements: { ...requirements, services: ["Stripe"] } });
    const forged = { ...original, backend: { ...recommendBackend(original), unsupported: [] } };
    expect(withBackend(forged).backend?.unsupported.join()).toContain("Stripe");
  });

  it("treats backend-only changes as a real change", () => {
    const first = spec([], { backendRequirements: requirements });
    const next = { ...first, backendRequirements: { ...requirements, uploads: true } };
    expect(isUnchanged(diffSpec(first, next))).toBe(false);
  });

  it("shows unsupported choices before approval and never invokes provisioning or builder", async () => {
    const dir = projectDir();
    const fake = fakeAgents([spec([], { backendRequirements: { ...requirements, dataModel: "document" } })]);
    const { ui, said } = fakeUI();
    const prepare = vi.fn();
    await handleMessage({ dir, agents: fake.agents, ui, prepare, checks: fakeChecks().checks, tests: fakeTests() }, "Use a document database");
    expect(said.join()).toContain("NoSQL");
    expect(fake.builds()).toBe(0);
    expect(prepare).not.toHaveBeenCalled();
    expect(loadSpec(dir)).toBeNull();
    expect(loadState(dir).stage).toBe("approval");
    expect(loadDraft(dir)?.backend?.unsupported.length).toBeGreaterThan(0);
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
    await expect(prepareBackend(p.dir, spec([], { backendRequirements: { ...requirements, uploads: true } }))).rejects.toThrow("Recipe conflict");
    expect(readFileSync(join(p.appDir, "src", "lib", "storage.ts"), "utf8")).toBe("existing implementation");
    expect(existsSync(join(p.appDir, "src", "app", "uploads", "page.tsx"))).toBe(false);
  });

  it("rejects unsupported backends before copying recipe files", async () => {
    const p = createProject("unsupported", projectDir());
    await expect(prepareBackend(p.dir, spec([], { backendRequirements: { ...requirements, database: "MongoDB" } })))
      .rejects.toThrow("Unsupported backend");
  });
});
