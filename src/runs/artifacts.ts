import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DeployArtifact } from "../deploy/types.ts";
import { captureSource, writeSource, type SourceSnapshot } from "../preview/source.ts";
import type { Result, Spec, State } from "../types.ts";
import { RunStore, type Lease } from "./store.ts";

const LATEST = "verified-artifact:latest";
const GENERATED = new Set(["node_modules", ".next", ".next-dev", "next-env.d.ts", "tsconfig.tsbuildinfo"]);

// Serialize specification objects consistently while preserving meaningful array order.
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value)
    .filter(([, item]) => item !== undefined).sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => [key, canonical(item)]));
  return value;
}

// Fingerprint the approved requirements independently of object property insertion order.
function specHash(spec: Spec): string {
  return createHash("sha256").update(JSON.stringify(canonical(spec))).digest("hex");
}

// Conservatively fingerprint database definitions and migration configuration.
function schemaHash(source: SourceSnapshot): string {
  const hash = createHash("sha256");
  for (const [name, body] of source.files) {
    if (name.startsWith("src/db/") || name.startsWith("drizzle/") || name.startsWith("prisma/") || name.startsWith("migrations/")
      || /\.(?:sql|prisma)$/.test(name) || /^drizzle\.config\.[cm]?[jt]s$/.test(name)) {
      hash.update(name).update("\0").update(body).update("\0");
    }
  }
  return hash.digest("hex");
}

// Reject source secrets and links that source snapshots deliberately skip.
function validateTree(root: string, generatedAllowed: boolean): void {
  if (!existsSync(root) || !lstatSync(root).isDirectory() || lstatSync(root).isSymbolicLink()) throw new Error("Verified source must be an ordinary directory.");
  let entries = 0;
  const visit = (directory: string, depth: number) => {
    if (depth > 64) throw new Error("Verified source directory nesting exceeds the MVP limit.");
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (++entries > 5000) throw new Error("Verified source has too many directory entries.");
      if (entry.name === ".env" || entry.name.startsWith(".env.")) throw new Error("Remove application .env files before freezing; use operator-managed runtime configuration.");
      if (GENERATED.has(entry.name)) {
        if (generatedAllowed) continue;
        throw new Error("Frozen artifact contains unexpected generated files.");
      }
      if (entry.isSymbolicLink()) throw new Error("Verified source must not contain symlinks.");
      if (entry.isDirectory()) visit(join(directory, entry.name), depth + 1);
      else if (!entry.isFile()) throw new Error("Verified source must contain ordinary files only.");
    }
  };
  visit(root, 0);
}

// Require exactly one passing result for every approved deliverable.
function validateResults(spec: Spec, results: Result[]): void {
  const ids = spec.deliverables.map((deliverable) => deliverable.id);
  if (!ids.length || new Set(ids).size !== ids.length || results.length !== ids.length || new Set(results.map((result) => result.id)).size !== results.length
    || ids.some((id) => results.find((result) => result.id === id)?.status !== "pass")) {
    throw new Error("A verified artifact requires every approved deliverable to pass.");
  }
}

// Validate the harness-owned artifact path before reading or writing a frozen release.
function artifactPath(projectDir: string, id: string): string {
  if (!/^[a-f0-9]{24}$/.test(id)) throw new Error("Invalid verified artifact ID.");
  const builder = join(projectDir, ".builder");
  const artifacts = join(builder, "artifacts");
  for (const path of [builder, artifacts, join(artifacts, id)]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error("Unsafe verified artifact directory.");
  }
  return join(artifacts, id, "app");
}

// Verify that a persisted frozen release still contains the exact approved source.
function validateFrozen(projectDir: string, artifact: DeployArtifact): void {
  const sourceDir = artifactPath(projectDir, artifact.id);
  if (resolve(sourceDir) !== resolve(artifact.sourceDir)) throw new Error("Verified artifact source path was changed.");
  validateTree(sourceDir, false);
  const source = captureSource(sourceDir);
  if (!source.files.has("package-lock.json") || source.revision !== artifact.revision || schemaHash(source) !== artifact.schemaHash) throw new Error("Frozen artifact integrity check failed. Verify the app again.");
}

// Freeze a successful verification result only while the worker still owns execution.
export function freezeVerifiedArtifact(
  projectDir: string, store: RunStore, lease: Lease, expectedRevision: string, spec: Spec, results: Result[],
): DeployArtifact {
  store.assertLease(lease);
  validateResults(spec, results);
  const approved = store.getValue<Spec>("spec");
  if (!approved || specHash(approved) !== specHash(spec)) throw new Error("The approved specification changed during verification.");
  const app = join(projectDir, "app");
  validateTree(app, true);
  const source = captureSource(app);
  if (source.revision !== expectedRevision) throw new Error("Application source changed during verification. Run checks again.");
  if (!source.files.has("package-lock.json")) throw new Error("Verified deployment requires package-lock.json.");
  const requirements = specHash(spec);
  const schema = schemaHash(source);
  const id = createHash("sha256").update(JSON.stringify([source.revision, requirements, schema])).digest("hex").slice(0, 24);
  const sourceDir = artifactPath(projectDir, id);
  const artifact: DeployArtifact = { id, revision: source.revision, sourceDir, schemaHash: schema, specHash: requirements, verifiedAt: new Date().toISOString() };
  store.assertLease(lease);
  if (!existsSync(sourceDir)) {
    const parent = join(projectDir, ".builder", "artifacts");
    mkdirSync(parent, { recursive: true });
    const staging = join(parent, `.partial-${randomUUID()}`);
    try {
      writeSource(join(staging, "app"), source);
      if (captureSource(join(staging, "app")).revision !== source.revision) throw new Error("Could not freeze verified source.");
      store.assertLease(lease);
      renameSync(staging, join(parent, id));
    } finally { rmSync(staging, { recursive: true, force: true }); }
  }
  validateFrozen(projectDir, artifact);
  if (captureSource(app).revision !== expectedRevision) throw new Error("Application source changed while freezing. Run checks again.");
  const currentSpec = store.getValue<Spec>("spec");
  if (!currentSpec || specHash(currentSpec) !== requirements) throw new Error("The approved specification changed while freezing.");
  store.setValue(LATEST, artifact, lease);
  return artifact;
}

// Load a deployable artifact only if current requirements, source, and frozen bytes still match.
export function loadVerifiedArtifact(projectDir: string, store: RunStore, options: { allowPlanning?: boolean } = {}): DeployArtifact {
  const artifact = store.getValue<DeployArtifact>(LATEST);
  if (!artifact) throw new Error("No verified deployment artifact is available. Finish a build and verification first.");
  const state = store.getValue<State>("state");
  const spec = store.getValue<Spec>("spec");
  const eligible = state?.stage === "done" || options.allowPlanning && ["spec", "approval"].includes(state?.stage ?? "");
  if (!state || !eligible || !spec) throw new Error("Finish verification of the current application before deploying.");
  validateResults(spec, state.results);
  if (specHash(spec) !== artifact.specHash) throw new Error("Approved requirements changed after verification. Verify the app again.");
  validateTree(join(projectDir, "app"), true);
  if (captureSource(join(projectDir, "app")).revision !== artifact.revision) throw new Error("Application source changed after verification. Verify the app again.");
  validateFrozen(projectDir, artifact);
  return artifact;
}
