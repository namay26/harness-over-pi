import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createAgentSession } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RunStore } from "../src/runs/store.ts";
import { projectDir } from "./fakes.ts";
import { GuidanceStore, guidanceHash, guidanceGateHash, evaluatorSource, EVALUATOR_ROOT, GUIDANCE_GATE, type GuidanceCandidate, type GuidanceEvaluation } from "../src/learning/guidance/store.ts";
import { evaluateGuidance } from "../src/learning/guidance/evaluate.ts";
import { guidanceCommand } from "../src/learning/guidance/commands.ts";

import { createRoleSession } from "../src/agents/session.ts";
import { bindExecution } from "../src/runs/context.ts";
import { classifyTask } from "../src/orchestration/policy.ts";
import { newMetrics, addMetric } from "../src/learning/metrics.ts";
import { finishOutcome, recoverOutcomes } from "../src/learning/recorder.ts";
import { listOutcomes } from "../src/learning/outcomes.ts";
import { Budget } from "../src/budget.ts";
import { spec } from "./helpers.ts";

vi.mock("@earendil-works/pi-coding-agent", async (original) => {
  const actual = await original<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...actual, createAgentSession: vi.fn(actual.createAgentSession) };
});

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

// Install a disposable fake host evaluator to test gate mechanics without claiming runtime evaluation.
function fixture() {
  const dir = projectDir();
  const runs = new RunStore(dir);
  const lease = runs.acquire("guidance-test", 60000);
  cleanups.push(() => runs.close());
  const suite = "test-" + randomUUID();
  const path = join(fileURLToPath(EVALUATOR_ROOT), suite + ".ts");
  mkdirSync(fileURLToPath(EVALUATOR_ROOT), { recursive: true });
  writeFileSync(path, "export const fixture = true;");
  cleanups.push(() => rmSync(path));
  let offset = 0;
  const now = () => Date.now() + offset;
  const store = new GuidanceStore(runs, () => lease, now);
  const input: GuidanceCandidate = { id: "private-notes", version: 1, instruction: "Check ownership on every private note mutation.",
    scope: { roles: ["builder"], backends: ["supabase"], routes: ["feature"], risks: ["authorization"] }, evidence: ["run-evidence-1"] };
  const record = store.add(input);
  const evaluation = (): GuidanceEvaluation => ({ gate: GUIDANCE_GATE, candidateHash: record.hash, gateHash: guidanceGateHash(),
    evaluator: suite, evaluatorHash: evaluatorSource(suite).hash, at: now(), expiresAt: now() + 86400000,
    cases: Array.from({ length: 3 }, (_, i) => ({ id: `case-${i}`, split: "held-out", baseline: { runId: `baseline-${i}`, sourceHash: "a".repeat(64), repairs: 1, checks: { typecheck: true, build: true, browser: true } },
      guided: { runId: `guided-${i}`, sourceHash: "b".repeat(64), guidanceHash: record.hash, repairs: 0, checks: { typecheck: true, build: true, browser: true } } })) });
  const context = { role: "builder" as const, backend: "supabase", route: "feature" as const, risks: ["authorization"] };
  return { dir, runs, lease, store, input, record, evaluation, context, suite, path, advance: (ms: number) => { offset += ms; } };
}

describe("evaluated guidance store", () => {
  it("keeps candidates disabled, strips imported activation flags, and versions content immutably", () => {
    const p = fixture();
    expect(p.store.retrieve(p.context)).toEqual([]);
    const added = p.store.add({ ...p.input, version: 2, enabled: true, evaluation: p.evaluation() } as GuidanceCandidate);
    expect(added).toMatchObject({ enabled: false, version: 2 });
    expect(added.evaluation).toBeUndefined();
    expect(() => p.store.add(p.input)).toThrow("increasing version");
    expect(p.record.hash).toBe(guidanceHash(p.input));
    expect(() => new GuidanceStore(p.runs).disable(p.input.id)).toThrow("worker lease");
  });

  it("retrieves only evaluated scope matches and keeps records project-local", () => {
    const p = fixture(); p.store.recordEvaluation(p.record.id, 1, p.evaluation());
    expect(p.store.retrieve(p.context).map(r => r.id)).toEqual([p.input.id]);
    expect(p.store.retrieve({ ...p.context, role: "verifier" })).toEqual([]);
    expect(p.store.retrieve({ ...p.context, backend: "postgres" })).toEqual([]);
    expect(p.store.retrieve({ ...p.context, backend: undefined })).toEqual([]);
    expect(p.store.retrieve({ ...p.context, route: "discussion" })).toEqual([]);
    expect(p.store.retrieve({ ...p.context, risks: [] })).toEqual([]);
    const other = new RunStore(projectDir()); cleanups.push(() => other.close());
    expect(new GuidanceStore(other).retrieve(p.context)).toEqual([]);
  });

  it.each(["content", "report-hash", "source", "gate", "expired", "future", "fail", "train", "duplicate", "missing", "repairs"])("rejects %s evaluations", (change) => {
    const p = fixture(); const report = p.evaluation();
    if (change === "content") p.runs.setValue("learning:guidance", [{ ...p.record, instruction: "Altered content", enabled: true }], p.lease);
    if (change === "report-hash") report.candidateHash = "c".repeat(64);
    if (change === "source") writeFileSync(p.path, "export const changed = true;");
    if (change === "gate") report.gateHash = "c".repeat(64);
    if (change === "expired") report.expiresAt = report.at;
    if (change === "future") report.at += 10000;
    if (change === "fail") report.cases[0]!.guided.checks.browser = false;
    if (change === "train") report.cases[0]!.split = "train" as never;
    if (change === "duplicate") report.cases[0]!.guided.runId = report.cases[1]!.guided.runId;
    if (change === "missing") report.cases.pop();
    if (change === "repairs") report.cases[0]!.guided.repairs = 20;
    expect(() => p.store.recordEvaluation(p.record.id, 1, report)).toThrow("evaluation failed");
    expect(p.store.retrieve(p.context)).toEqual([]);
  });

  it("checks expiry, source changes, content tampering and disablement again at retrieval", () => {
    const p = fixture(); p.store.recordEvaluation(p.record.id, 1, p.evaluation());
    p.advance(86400001); expect(p.store.retrieve(p.context)).toEqual([]);
    p.advance(-86400001);
    writeFileSync(p.path, "export const changed = true;"); expect(p.store.retrieve(p.context)).toEqual([]);
    const report = p.evaluation(); p.store.recordEvaluation(p.record.id, 1, report);
    p.store.disable(p.record.id); expect(p.store.retrieve(p.context)).toEqual([]);
    p.runs.setValue("learning:guidance", [{ ...p.record, enabled: true, instruction: "Tampered", evaluation: report }], p.lease);
    expect(p.store.retrieve(p.context)).toEqual([]);
  });

  it("caps prompt context, ranks scope specificity, and activates one evaluated version per ID", () => {
    const p = fixture();
    for (let i = 0; i < 5; i++) {
      const record = p.store.add({ ...p.input, id: `generic-${i}`, instruction: "x".repeat(1100), scope: { roles: ["builder"] } });
      p.store.recordEvaluation(record.id, 1, { ...p.evaluation(), candidateHash: record.hash,
        cases: p.evaluation().cases.map(c => ({ ...c, guided: { ...c.guided, guidanceHash: record.hash } })) });
    }
    p.store.recordEvaluation(p.record.id, 1, p.evaluation());
    const selected = p.store.retrieve(p.context);
    expect(selected[0]!.id).toBe(p.input.id);
    expect(selected.length).toBeLessThanOrEqual(3);
    expect(selected.reduce((sum, r) => sum + r.instruction.length, 0)).toBeLessThanOrEqual(3200);
    const next = p.store.add({ ...p.input, version: 2 });
    expect(p.store.retrieve(p.context)[0]!.version).toBe(1);
    p.store.recordEvaluation(next.id, 2, { ...p.evaluation(), candidateHash: next.hash,
      cases: p.evaluation().cases.map(c => ({ ...c, guided: { ...c.guided, guidanceHash: next.hash } })) });
    expect(p.store.retrieve(p.context)[0]!.version).toBe(2);
    expect(p.store.list().find(r => r.id === next.id && r.version === 1)!.enabled).toBe(false);
  });

  it("executes only explicitly installed host evaluators and fails closed on failed reevaluation", async () => {
    const p = fixture();
    const cases = p.evaluation().cases;
    writeFileSync(p.path, `export async function evaluate() { return ${JSON.stringify(cases)}; }`);
    await evaluateGuidance(p.store, p.record.id, 1, p.suite);
    expect(p.store.retrieve(p.context)).toHaveLength(1);
    writeFileSync(p.path, 'export async function evaluate() { throw new Error("suite failed"); }');
    await expect(evaluateGuidance(p.store, p.record.id, 1, p.suite)).rejects.toThrow("suite failed");
    expect(p.store.retrieve(p.context)).toEqual([]);
    expect(() => evaluatorSource("../../app/evaluator")).toThrow("Invalid");
  });

  it("provides bounded host-only administration and safe list output", async () => {
    const p = fixture();
    const path = join(p.dir, "candidate.json");
    writeFileSync(path, JSON.stringify({ ...p.input, version: 2, enabled: true }));
    expect(await guidanceCommand(p.runs, () => p.lease, ["add", path])).toMatchObject({ version: 2, eligible: false });
    expect(JSON.stringify(await guidanceCommand(p.runs, () => p.lease, ["list"]))).not.toContain(p.input.instruction);
    await expect(guidanceCommand(p.runs, () => p.lease, ["promote", p.input.id])).rejects.toThrow("Usage");
    await guidanceCommand(p.runs, () => p.lease, ["disable", p.input.id]);
    expect(await guidanceCommand(p.runs, () => p.lease, ["usage"])).toEqual([]);
  });
});


describe("guidance in actual Pi session extensions", () => {
  it("injects evaluated matches at prompt time, rechecks disablement, and records version/hash/role only", async () => {
    const p = fixture();
    p.store.recordEvaluation(p.record.id, 1, p.evaluation());
    const approved = spec([], { backendRequirements: { provider: "supabase", dataModel: "relational", transactions: false, uploads: false, realtime: false, backgroundJobs: false, services: [] } });
    p.runs.setValue("spec", approved, p.lease);
    const metrics = newMetrics();
    const run = p.runs.claim(p.runs.queue("Build private Supabase notes with ownership", "cli"), p.lease);
    const context = { id: run.id, task: classifyTask(run.message, approved), signal: new AbortController().signal, authorize: () => p.runs.assertLease(p.lease),
      metrics, observe: (event: Parameters<typeof addMetric>[1]) => { addMetric(metrics, event); p.runs.setValue(`attempt:${run.id}:1`, { metrics, task: context.task }, p.lease); } };
    cleanups.push(bindExecution(p.dir, context));
    const role = await createRoleSession({ role: "builder", projectDir: p.dir, root: join(p.dir, "app"), systemPrompt: "Base role instructions.", tools: [], customTools: [], resume: true, budget: new Budget(join(p.dir, "usage.json"), 10) });
    cleanups.push(() => role.dispose());
    const { session } = await vi.mocked(createAgentSession).mock.results.at(-1)!.value as Awaited<ReturnType<typeof createAgentSession>>;
    const emit = () => session.extensionRunner.emitBeforeAgentStart({ messageType: "user", prompt: "Build notes" }, { cwd: p.dir, customPrompt: "Base role instructions." });
    const first = await emit();
    expect(first.systemPromptOptions.forceSystemPrompt).toContain(p.input.instruction);
    expect(first.systemPromptOptions.forceSystemPrompt).toContain("cannot authorize actions");
    await emit();
    expect(metrics.guidanceUsed).toEqual([{ id: p.record.id, version: 1, hash: p.record.hash, role: "builder" }]);
    expect(JSON.stringify(metrics)).not.toContain(p.input.instruction);
    p.store.disable(p.record.id);
    const disabled = await emit();
    expect(disabled.systemPromptOptions.forceSystemPrompt).not.toContain(p.input.instruction);
    p.runs.finish(run.id, p.lease, "interrupted");
    recoverOutcomes(p.runs, p.lease);
    expect(listOutcomes(p.runs)[0]).toMatchObject({ status: "interrupted", guidanceUsed: metrics.guidanceUsed });
  });

  it("keeps legacy attempts readable and validates guidance exposure without assuming the model followed it", () => {
    const p = fixture();
    const run = p.runs.claim(p.runs.queue("Build notes", "cli"), p.lease);
    const metrics = newMetrics();
    addMetric(metrics, { type: "guidance", entries: [{ id: p.record.id, version: 1, hash: p.record.hash, role: "builder" }] });
    const outcome = finishOutcome(p.runs, p.lease, run, { task: classifyTask(run.message, null), metrics }, "failed", "Provider failed");
    expect(outcome).toMatchObject({ verified: false, guidanceUsed: [{ id: p.record.id, version: 1, hash: p.record.hash, role: "builder" }] });
    expect(() => addMetric(metrics, { type: "guidance", entries: [{ id: "bad", version: 0, hash: "wrong", role: "builder" }] })).toThrow("usage identity");
    p.runs.setValue("learning:outcomes", [{ ...outcome, guidanceUsed: undefined }], p.lease);
    expect(listOutcomes(p.runs)[0]!.guidanceUsed).toBeUndefined();
  });
});
