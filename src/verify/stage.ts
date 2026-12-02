import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { Deps } from "../pipeline.ts";
import type { Result, Spec } from "../types.ts";
import { listFiles } from "../files.ts";
import { captureSource } from "../preview/source.ts";
import { assertExecution, executionFor } from "../runs/context.ts";
import { readJson, writeJson } from "../state.ts";
import { lintTests } from "./runner.ts";
import { classifyFailure } from "../orchestration/failures.ts";

interface TestSnapshot { hash: string; files: Map<string, Buffer> }
interface TestChange { name: string; before: string; after: string }
interface Review { approved: boolean; reason: string }
interface RewriteRecord {
  specHash: string;
  attempt: string;
  affected: string[];
  originalResults: Result[];
  review: Review;
}

// Capture exact test bytes without silently truncating oversized evidence.
function testSnapshot(root: string): TestSnapshot {
  const files = new Map<string, Buffer>();
  const hash = createHash("sha256");
  let bytes = 0;
  for (const path of listFiles(root)) {
    const body = readFileSync(path);
    bytes += body.length;
    if (files.size >= 100 || bytes > 2_000_000) throw new Error("Test rewrite not accepted: evidence exceeds the archive limit (100 files / 2 MB).");
    const name = relative(root, path);
    files.set(name, body);
    hash.update(name).update("\0").update(body).update("\0");
  }
  return { hash: hash.digest("hex"), files };
}

// Store immutable source snapshots under a unique verification attempt.
function archive(dir: string, phase: string, snapshot: TestSnapshot): void {
  mkdirSync(join(dir, phase), { recursive: true });
  for (const [name, body] of snapshot.files) {
    const path = join(dir, phase, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body, { flag: "wx" });
  }
}

// Detect rewrites from actual bytes rather than trusting the triage agent's claim.
function testChanges(before: TestSnapshot, after: TestSnapshot): TestChange[] {
  const changes: TestChange[] = [];
  for (const name of new Set([...before.files.keys(), ...after.files.keys()])) {
    const old = before.files.get(name) ?? Buffer.alloc(0);
    const next = after.files.get(name) ?? Buffer.alloc(0);
    if (!old.equals(next)) changes.push({ name, before: old.toString("utf8"), after: next.toString("utf8") });
  }
  return changes;
}

// Reject clear assertion removal, missing deliverables, and test bypasses deterministically.
function rewriteProblems(dir: string, spec: Spec, changes: TestChange[], after: TestSnapshot, affected: string[]): string[] {
  const problems = lintTests(join(dir, "e2e"));
  for (const change of changes) {
    if (!change.after) problems.push(`${change.name}: test source was removed`);
    if (change.before.includes("\0") || change.after.includes("\0")) problems.push(`${change.name}: binary changes require manual review`);
    const assertions = (source: string) => (source.match(/\bexpect\s*[(.]/g) ?? []).length;
    if (assertions(change.after) < assertions(change.before)) problems.push(`${change.name}: assertion count decreased`);
    if (/\bexpect\s*\(\s*(?:true|false|\d+|["'][^"']*["'])\s*\)/.test(change.after)) {
      problems.push(`${change.name}: constant assertions cannot prove application behavior`);
    }
  }
  const bodies = [...after.files.values()].map((body) => body.toString("utf8"));
  for (const id of affected) {
    if (spec.deliverables.some((item) => item.id === id) && !bodies.some((body) => body.includes(`[${id}]`))) {
      problems.push(`${id}: deliverable coverage was removed`);
    }
  }
  return problems;
}

// Identify all approved deliverables touched by test or shared-helper changes.
function affectedDeliverables(spec: Spec, changes: TestChange[]): string[] {
  return [...new Set(changes.flatMap(change => {
    const ids = spec.deliverables.filter(item => `${change.before}\n${change.after}`.includes(`[${item.id}]`)).map(item => item.id);
    return ids.length ? ids : spec.deliverables.map(item => item.id);
  }))];
}

// Require an independent reviewer, failing closed when evidence or review is unavailable.
async function reviewRewrite(deps: Deps, spec: Spec, changes: TestChange[], results: Result[], problems: string[]): Promise<Review> {
  if (problems.length) return { approved: false, reason: problems.join("; ") };
  if (JSON.stringify({ spec, changes, results }).length > 160_000) return { approved: false, reason: "Test evidence exceeds the independent review limit; manual review is required." };
  if (!deps.agents.reviewTests) return { approved: false, reason: "Independent test review is unavailable." };
  try {
    const review = await deps.agents.reviewTests({ spec, changes, results });
    if (typeof review.approved !== "boolean" || !review.reason?.trim()) return { approved: false, reason: "Independent review returned no valid decision." };
    return { approved: review.approved, reason: review.reason.slice(0, 2000) };
  } catch (error) {
    assertExecution(deps.dir);
    return { approved: false, reason: `Independent review could not finish: ${(error as Error).message.slice(0, 1000)}` };
  }
}

// Attach original evidence and reject passes obtained from unaccepted rewritten tests.
function reviewedResults(results: Result[], record: RewriteRecord): Result[] {
  return results.map((result) => {
    if (!record.affected.includes(result.id)) return result;
    const original = record.originalResults.find((entry) => entry.id === result.id);
    const audit = `Evidence: .builder/verification/${record.attempt}/report.json`;
    const history = `Original result: ${original?.status ?? "untested"}${original?.evidence ? ` — ${original.evidence}` : ""}`;
    if (!record.review.approved) {
      return { ...result, status: "untested", evidence: `Test rewrite not accepted: ${record.review.reason}\n${history}\nRerun result: ${result.status}${result.evidence ? ` — ${result.evidence}` : ""}\n${audit}` };
    }
    return { ...result, evidence: [result.status === "pass" ? "Test rewrite accepted after independent review." : result.evidence,
      record.review.reason, history, audit].filter(Boolean).join("\n") };
  });
}

// Audit operator repairs through the same independent review gate used for verifier rewrites.
export async function reviewExternalTestChanges(
  deps: Deps, spec: Spec, originalTests: string, originalResults: Result[], supportingEvidence: TestChange[] = [],
): Promise<Review> {
  assertExecution(deps.dir);
  const before = testSnapshot(originalTests);
  const root = join(deps.dir, "e2e", "tests");
  const after = testSnapshot(root);
  const changes = testChanges(before, after);
  if (!changes.length) return { approved: true, reason: "No test source changed." };
  const sourceRevision = captureSource(join(deps.dir, "app")).revision;
  const specHash = createHash("sha256").update(JSON.stringify(spec)).digest("hex");
  const base = join(deps.dir, ".builder", "verification");
  const ledgerPath = join(base, "reviews.json");
  const existing = readJson<Record<string, RewriteRecord>>(ledgerPath) ?? {};
  const prior = existing[after.hash];
  const priorReport = prior ? readJson<{ originalSuiteHash?: string; sourceRevision?: string; supportingEvidence?: TestChange[] }>(join(base, prior.attempt, "report.json")) : null;
  if (prior?.review.approved && prior.specHash === specHash && priorReport?.originalSuiteHash === before.hash
    && priorReport.sourceRevision === sourceRevision && JSON.stringify(priorReport.supportingEvidence ?? []) === JSON.stringify(supportingEvidence)) return prior.review;
  const attempt = randomUUID();
  const evidenceDir = join(base, attempt);
  archive(evidenceDir, "before", before);
  archive(evidenceDir, "after", after);
  const affected = affectedDeliverables(spec, changes);
  const problems = rewriteProblems(deps.dir, spec, changes, after, affected);
  const review = await reviewRewrite(deps, spec, [...changes, ...supportingEvidence], originalResults, problems);
  const current = testSnapshot(root);
  if (current.hash !== after.hash || captureSource(join(deps.dir, "app")).revision !== sourceRevision) {
    review.approved = false;
    review.reason = "Application or test source changed during independent review.";
  }
  const record: RewriteRecord = { specHash, attempt, affected, originalResults, review };
  existing[after.hash] = record;
  if (current.hash !== after.hash) {
    record.affected = spec.deliverables.map(item => item.id);
    existing[current.hash] = record;
    archive(evidenceDir, "observed-final", current);
  }
  assertExecution(deps.dir);
  writeJson(ledgerPath, existing);
  writeJson(join(evidenceDir, "report.json"), { ...record, sourceRevision, spec, originalSuiteHash: before.hash,
    finalSuiteHash: after.hash, changed: changes.map(change => change.name), supportingEvidence });
  return review;
}

// Preserve test evidence before triage and independently review actual rewrites before acceptance.
export async function verifyDeliverables(deps: Deps, spec: Spec): Promise<Result[]> {
  const ids = deps.tests.missing(deps.dir, spec);
  if (ids.length > 0) {
    deps.ui.say(`Writing browser tests for ${ids.join(", ")}.`);
    await deps.agents.writeTests({ spec, ids });
  }
  assertExecution(deps.dir);
  const testsRoot = join(deps.dir, "e2e", "tests");
  const before = testSnapshot(testsRoot);
  const specHash = createHash("sha256").update(JSON.stringify(spec)).digest("hex");
  const base = join(deps.dir, ".builder", "verification");
  const ledgerPath = join(base, "reviews.json");
  const ledger = readJson<Record<string, RewriteRecord>>(ledgerPath) ?? {};
  deps.ui.say("Running browser tests.");
  const results = await deps.tests.run(deps.dir, spec);
  assertExecution(deps.dir);
  const prior = ledger[before.hash];
  if (results.every((result) => result.status === "pass") && testSnapshot(testsRoot).hash === before.hash) {
    if (!prior) return results;
    if (!prior.review.approved || prior.specHash !== specHash) {
      const changes = testChanges(testSnapshot(join(base, prior.attempt, "before")), before);
      prior.review = await reviewRewrite(deps, spec, changes, prior.originalResults, rewriteProblems(deps.dir, spec, changes, before, prior.affected));
      const current = testSnapshot(testsRoot);
      if (current.hash !== before.hash) {
        prior.review = { approved: false, reason: "Test source changed during independent review." };
        prior.affected = spec.deliverables.map((item) => item.id);
        ledger[current.hash] = prior;
      }
      prior.specHash = specHash;
      assertExecution(deps.dir);
      const accepted = reviewedResults(results, prior);
      const path = join(base, prior.attempt, "report.json");
      writeJson(path, { ...readJson<Record<string, unknown>>(path), review: prior.review, reviewedSpec: spec,
        reviewedSpecHash: specHash, finalSourceRevision: captureSource(join(deps.dir, "app")).revision, finalResults: accepted });
      writeJson(ledgerPath, ledger);
      return accepted;
    }
    return reviewedResults(results, prior);
  }

  const attempt = randomUUID();
  const evidenceDir = join(base, attempt);
  mkdirSync(evidenceDir, { recursive: true });
  archive(evidenceDir, "before", before);
  const report = {
    runId: executionFor(deps.dir)?.id, sourceRevision: captureSource(join(deps.dir, "app")).revision,
    spec, specHash, originalSuiteHash: before.hash, originalResults: results,
  };
  writeJson(join(evidenceDir, "report.json"), report);
  const changedDuringRun = testSnapshot(testsRoot).hash !== before.hash;
  const blocked = results.filter((result) => result.status !== "pass").map((result) => classifyFailure(result.evidence, "verify"))
    .filter((decision) => ["environment", "provider", "unsupported"].includes(decision.kind));
  if (!changedDuringRun && blocked.length) {
    archive(evidenceDir, "after", before);
    writeJson(join(evidenceDir, "report.json"), { ...report, finalResults: results, triageSkipped: blocked });
    return results;
  }
  let notes = "";
  if (!changedDuringRun) {
    const triage = await deps.agents.triage({ spec, failures: results.filter((result) => result.status !== "pass") });
    notes = triage.notes;
    if (notes) deps.ui.say(`Verifier: ${notes}`);
  }
  assertExecution(deps.dir);
  const after = testSnapshot(testsRoot);
  const changes = testChanges(before, after);
  if (!changes.length) {
    const finalResults = prior ? reviewedResults(results, prior) : results;
    archive(evidenceDir, "after", after);
    writeJson(join(evidenceDir, "report.json"), { ...report, finalSuiteHash: after.hash, triageNotes: notes, finalResults });
    return finalResults;
  }
  archive(evidenceDir, "after", after);
  const affected = affectedDeliverables(spec, changes);
  const record: RewriteRecord = { specHash, attempt, affected, originalResults: results,
    review: { approved: false, reason: "Independent review has not completed." } };
  ledger[after.hash] = record;
  writeJson(ledgerPath, ledger);
  const rerun = changedDuringRun ? results : await deps.tests.run(deps.dir, spec);
  const problems = rewriteProblems(deps.dir, spec, changes, after, affected);
  if (changedDuringRun || testSnapshot(testsRoot).hash !== after.hash) problems.push("Test source changed during execution.");
  record.review = await reviewRewrite(deps, spec, changes, results, problems);
  assertExecution(deps.dir);
  const current = testSnapshot(testsRoot);
  if (current.hash !== after.hash) {
    record.review = { approved: false, reason: "Test source changed during execution or independent review." };
    record.affected = spec.deliverables.map((item) => item.id);
    ledger[current.hash] = record;
    archive(evidenceDir, "observed-final", current);
  }
  const accepted = reviewedResults(rerun, record);
  writeJson(join(evidenceDir, "report.json"), { ...report, finalSuiteHash: after.hash, changed: changes.map((change) => change.name),
    finalSourceRevision: captureSource(join(deps.dir, "app")).revision,
    triageNotes: notes, review: record.review, rerunResults: rerun, finalResults: accepted });
  writeJson(ledgerPath, ledger);
  return accepted;
}

export function renderResults(spec: Spec, results: Result[]): string {
  return spec.deliverables.map((d) => {
    const result = results.find((r) => r.id === d.id);
    const line = `  ${d.id}. ${d.does}: ${result?.status ?? "untested"}`;
    return result?.evidence ? `${line}\n      ${result.evidence.split("\n")[0]!.slice(0, 200)}` : line;
  }).join("\n");
}
