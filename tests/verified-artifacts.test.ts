import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { captureSource } from "../src/preview/source.ts";
import { freezeVerifiedArtifact, loadVerifiedArtifact } from "../src/runs/artifacts.ts";
import { RunStore } from "../src/runs/store.ts";
import type { Result, State } from "../src/types.ts";
import { projectDir } from "./fakes.ts";
import { spec } from "./helpers.ts";

const stores: RunStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); vi.restoreAllMocks(); });

// Prepare an approved specification and its passing verification result.
function setup() {
  const dir = projectDir();
  const app = join(dir, "app");
  mkdirSync(join(app, "src", "db"), { recursive: true });
  writeFileSync(join(app, "package.json"), '{"name":"app"}');
  writeFileSync(join(app, "package-lock.json"), '{"lockfileVersion":3}');
  writeFileSync(join(app, "src", "db", "schema.ts"), "export const schema = 'one';");
  writeFileSync(join(app, "src", "page.tsx"), "verified application");
  const store = new RunStore(dir);
  stores.push(store);
  const lease = store.acquire("worker", 60_000);
  const approved = spec();
  const results: Result[] = approved.deliverables.map(({ id }) => ({ id, status: "pass", evidence: "browser evidence" }));
  const state: State = { stage: "verify", round: 0, specVersion: 1, results, sessions: {}, messages: [], lastFailure: null, changes: null };
  store.setValue("spec", approved, lease);
  store.setValue("state", state, lease);
  const revision = captureSource(app).revision;
  const freeze = () => freezeVerifiedArtifact(dir, store, lease, revision, approved, results);
  const done = () => store.setValue("state", { ...state, stage: "done" }, lease);
  return { dir, app, store, lease, approved, results, state, revision, freeze, done };
}

describe("verified deployment artifacts", () => {
  it("allows unchanged verified source during planning only when explicitly requested", () => {
    const p = setup(); p.freeze();
    p.store.setValue("state", { ...p.state, stage: "spec" }, p.lease);
    expect(() => loadVerifiedArtifact(p.dir, p.store)).toThrow("Finish verification");
    expect(loadVerifiedArtifact(p.dir, p.store, { allowPlanning: true }).revision).toBe(p.revision);
    writeFileSync(join(p.app, "src", "page.tsx"), "unverified change");
    expect(() => loadVerifiedArtifact(p.dir, p.store, { allowPlanning: true })).toThrow("source changed");
  });
  it.each(["prisma/schema.prisma", "migrations/001.sql", "custom/schema.sql"])("fingerprints custom schema definitions: %s", (name) => {
    const p = setup();
    const first = p.freeze();
    const file = join(p.app, name);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "custom schema");
    const next = freezeVerifiedArtifact(p.dir, p.store, p.lease, captureSource(p.app).revision, p.approved, p.results);
    expect(next.schemaHash).not.toBe(first.schemaHash);
  });
  it("freezes the checked bytes independently of the editable app and persists metadata", () => {
    const p = setup();
    const artifact = p.freeze();
    expect(artifact.revision).toBe(p.revision);
    expect(artifact.sourceDir).not.toBe(p.app);
    expect(readFileSync(join(artifact.sourceDir, "src", "page.tsx"), "utf8")).toBe("verified application");
    expect(artifact.schemaHash).toMatch(/^[a-f0-9]{64}$/);
    expect(artifact.specHash).toMatch(/^[a-f0-9]{64}$/);
    expect(p.store.getValue("verified-artifact:latest")).toEqual(artifact);
    p.done();
    expect(loadVerifiedArtifact(p.dir, p.store)).toEqual(artifact);
  });

  it("requires a passing result for every deliverable without duplicates", () => {
    const p = setup();
    for (const results of [[], [{ ...p.results[0]!, status: "fail" as const }], [...p.results, ...p.results]]) {
      expect(() => freezeVerifiedArtifact(p.dir, p.store, p.lease, p.revision, p.approved, results)).toThrow("every approved deliverable");
    }
    expect(p.store.getValue("verified-artifact:latest")).toBeUndefined();
  });

  it("rejects changes made after the verified revision or while copying source", () => {
    const p = setup();
    writeFileSync(join(p.app, "src", "page.tsx"), "unverified");
    expect(p.freeze).toThrow("changed during verification");
    writeFileSync(join(p.app, "src", "page.tsx"), "verified application");
    const assertLease = p.store.assertLease.bind(p.store);
    let calls = 0;
    vi.spyOn(p.store, "assertLease").mockImplementation((lease) => {
      assertLease(lease);
      if (++calls === 2) writeFileSync(join(p.app, "src", "page.tsx"), "changed during freeze");
    });
    expect(p.freeze).toThrow("changed while freezing");
    expect(p.store.getValue("verified-artifact:latest")).toBeUndefined();
  });

  it("requires package-lock.json and rejects application secrets and source symlinks", () => {
    const missing = setup();
    rmSync(join(missing.app, "package-lock.json"));
    expect(() => freezeVerifiedArtifact(missing.dir, missing.store, missing.lease, captureSource(missing.app).revision, missing.approved, missing.results)).toThrow("package-lock");
    const secret = setup();
    writeFileSync(join(secret.app, ".env.production"), "SECRET=must-not-copy");
    expect(secret.freeze).toThrow(".env");
    const linked = setup();
    symlinkSync(join(linked.dir, ".builder"), join(linked.app, "escape"));
    expect(linked.freeze).toThrow("symlinks");
  });

  it("fences artifact creation and metadata publication with the execution lease", () => {
    const p = setup();
    p.store.release(p.lease);
    expect(p.freeze).toThrow("lease");
    expect(existsSync(join(p.dir, ".builder", "artifacts"))).toBe(false);
  });

  it("requires current completed verification before deployment", () => {
    const p = setup();
    expect(() => loadVerifiedArtifact(p.dir, p.store)).toThrow("No verified");
    p.freeze();
    expect(() => loadVerifiedArtifact(p.dir, p.store)).toThrow("Finish verification");
    p.done();
    p.store.setValue("state", { ...p.state, stage: "done", results: [] }, p.lease);
    expect(() => loadVerifiedArtifact(p.dir, p.store)).toThrow("every approved deliverable");
  });

  it("rejects current application or approved-spec drift before deployment", () => {
    const p = setup();
    p.freeze();
    p.done();
    writeFileSync(join(p.app, "src", "page.tsx"), "later edit");
    expect(() => loadVerifiedArtifact(p.dir, p.store)).toThrow("source changed");
    writeFileSync(join(p.app, "src", "page.tsx"), "verified application");
    p.store.setValue("spec", { ...p.approved, idea: "a different app" }, p.lease);
    expect(() => loadVerifiedArtifact(p.dir, p.store)).toThrow("requirements changed");
  });

  it("rejects frozen-source tampering, inserted files and metadata path substitution", () => {
    const p = setup();
    const artifact = p.freeze();
    p.done();
    writeFileSync(join(artifact.sourceDir, "extra.ts"), "unverified bytes");
    expect(() => loadVerifiedArtifact(p.dir, p.store)).toThrow("integrity");
    rmSync(join(artifact.sourceDir, "extra.ts"));
    symlinkSync(p.app, join(artifact.sourceDir, "escape"));
    expect(() => loadVerifiedArtifact(p.dir, p.store)).toThrow("symlinks");
    unlinkSync(join(artifact.sourceDir, "escape"));
    p.store.setValue("verified-artifact:latest", { ...artifact, sourceDir: p.app }, p.lease);
    expect(() => loadVerifiedArtifact(p.dir, p.store)).toThrow("source path");
  });

  it("excludes generated build state from verification identity and frozen releases", () => {
    const p = setup();
    mkdirSync(join(p.app, ".next"));
    writeFileSync(join(p.app, ".next", "build.log"), "generated");
    const artifact = p.freeze();
    expect(existsSync(join(artifact.sourceDir, ".next"))).toBe(false);
    p.done();
    writeFileSync(join(p.app, ".next", "build.log"), "new output");
    expect(loadVerifiedArtifact(p.dir, p.store).id).toBe(artifact.id);
  });

  it("keeps identical source/spec IDs stable and includes database files in the schema fingerprint", () => {
    const p = setup();
    const first = p.freeze();
    expect(p.freeze().id).toBe(first.id);
    writeFileSync(join(p.app, "src", "db", "auth-schema.ts"), "new auth schema");
    const next = freezeVerifiedArtifact(p.dir, p.store, p.lease, captureSource(p.app).revision, p.approved, p.results);
    expect(next.schemaHash).not.toBe(first.schemaHash);
    expect(next.id).not.toBe(first.id);
  });
});
