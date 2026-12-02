import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { config, type Role } from "../../config.ts";
import type { TaskRoute, TaskRisk } from "../../orchestration/policy.ts";
import { RunStore, type Lease } from "../../runs/store.ts";

export const GUIDANCE_GATE = "runtime-guidance-v1";
export const EVALUATOR_ROOT = new URL("../../../config/guidance-evaluators/", import.meta.url);
export interface GuidanceScope { roles: Role[]; backends?: string[]; routes?: TaskRoute[]; risks?: TaskRisk[] }
export interface GuidanceCandidate { id: string; version: number; instruction: string; scope: GuidanceScope; evidence: string[] }
export interface GuidanceUse { id: string; version: number; hash: string; role: Role }
export interface RuntimeResult { runId: string; sourceHash: string; checks: { typecheck: boolean; build: boolean; browser: boolean }; repairs: number }
export interface GuidanceCase { id: string; split: "held-out"; baseline: RuntimeResult; guided: RuntimeResult & { guidanceHash: string } }
export interface GuidanceEvaluation { gate: string; candidateHash: string; evaluator: string; evaluatorHash: string; gateHash: string; at: number; expiresAt: number; cases: GuidanceCase[] }
export interface GuidanceRecord extends GuidanceCandidate { hash: string; enabled: boolean; evaluation?: GuidanceEvaluation }
export interface GuidanceContext { role: Role; backend?: string; route?: TaskRoute; risks: string[] }
const KEY = "learning:guidance";
const ID = /^[a-z][a-z0-9-]{0,63}$/;
const HASH = /^[a-f0-9]{64}$/;
const ROLES = ["spec", "builder", "verifier"];
const ROUTES = ["discussion", "small-change", "feature"];
const RISKS = ["authentication", "authorization", "schema", "dependencies", "deployment"];
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

// Validate and deduplicate guidance exposure identities without retaining instruction text in telemetry.
export function normalizeGuidanceUses(values: GuidanceUse[]): GuidanceUse[] {
  if (!Array.isArray(values) || values.length > 1000) throw new Error("Invalid guidance usage records.");
  const unique = new Map<string, GuidanceUse>();
  for (const value of values) {
    if (!value || typeof value.id !== "string" || !ID.test(value.id) || !Number.isSafeInteger(value.version) || value.version < 1 || !HASH.test(value.hash) || !ROLES.includes(value.role)) throw new Error("Invalid guidance usage identity.");
    const next = { id: value.id, version: value.version, hash: value.hash, role: value.role };
    unique.set(JSON.stringify(next), next);
  }
  if (unique.size > 100) throw new Error("Guidance usage limit exceeded for one attempt.");
  return [...unique.values()];
}

// Bind evaluation evidence to the exact normalized instruction and applicability rules.
export function guidanceHash(candidate: GuidanceCandidate): string {
  return sha(JSON.stringify({ id: candidate.id, version: candidate.version, instruction: candidate.instruction,
    scope: candidate.scope, evidence: candidate.evidence }));
}

// Invalidate accepted reports when the local gate or session injection implementation changes.
export function guidanceGateHash(): string {
  const files = ["./store.ts", "./session.ts", "./evaluate.ts", "../../agents/prompts/spec.md", "../../agents/prompts/builder.md",
    "../../agents/prompts/verifier.md", "../../verify/basic.ts", "../../verify/runner.ts", "../../verify/actors.ts", "../../tools/policy.ts", "../../checkpoints/controller.ts", "../../checkpoints/runner.ts", "../../spec/steps.ts", "../../agents/builder.ts", "../../agents/session.ts", "../../memory/context.ts", "../../memory/capture.ts", "../../memory/store.ts", "../../memory/preferences.ts", "../../agents/spec.ts", "../../runs/context.ts", "../../review/queue.ts", "../../orchestration/policy.ts", "../../state.ts"];
  return sha(files.map(file => readFileSync(new URL(file, import.meta.url)).toString()).join("\0") + JSON.stringify(config));
}

// Resolve only operator-installed evaluator modules outside generated workspaces.
export function evaluatorSource(name: string): { path: string; hash: string } {
  if (!ID.test(name)) throw new Error("Invalid guidance evaluator name.");
  const root = realpathSync(EVALUATOR_ROOT);
  const path = realpathSync(join(root, `${name}.ts`));
  if (relative(root, path).startsWith("..") || resolve(root) === path) throw new Error("Guidance evaluator must stay in the host evaluator directory.");
  return { path, hash: sha(readFileSync(path)) };
}

// Normalize a bounded manual candidate without accepting caller-supplied activation or evaluation flags.
function candidate(value: GuidanceCandidate): GuidanceCandidate {
  if (!value || typeof value.id !== "string" || !ID.test(value.id) || !Number.isSafeInteger(value.version) || value.version < 1
    || typeof value.instruction !== "string" || !value.instruction.trim() || value.instruction.length > 1600
    || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value.instruction)) throw new Error("Invalid guidance candidate identity or instruction.");
  const list = (items: unknown, allowed: string[] | undefined, required = false): string[] | undefined => {
    if (items === undefined && !required) return undefined;
    if (!Array.isArray(items) || !items.length || items.length > 20 || items.some(item => typeof item !== "string" || !item || item.length > 100 || allowed && !allowed.includes(item))) throw new Error("Invalid guidance scope or evidence.");
    return [...new Set(items)].sort();
  };
  if (!value.scope || typeof value.scope !== "object") throw new Error("Guidance scope is required.");
  return { id: value.id, version: value.version, instruction: value.instruction.trim(), scope: {
    roles: list(value.scope.roles, ROLES, true) as Role[], backends: list(value.scope.backends, ["postgres", "supabase", "custom", "none"]),
    routes: list(value.scope.routes, ROUTES) as TaskRoute[] | undefined, risks: list(value.scope.risks, RISKS) as TaskRisk[] | undefined,
  }, evidence: list(value.evidence, undefined, true)! };
}

// Require distinct held-out application executions; caller-provided accepted flags have no effect.
function validCases(cases: GuidanceCase[], hash: string): boolean {
  const result = (value: RuntimeResult) => value && typeof value.runId === "string" && value.runId.length > 0 && value.runId.length <= 200
    && HASH.test(value.sourceHash) && value.checks && [value.checks.typecheck, value.checks.build, value.checks.browser].every(item => typeof item === "boolean")
    && Number.isSafeInteger(value.repairs) && value.repairs >= 0;
  if (!Array.isArray(cases) || cases.length < 3 || cases.length > 30) return false;
  const runIds: string[] = [];
  const ids: string[] = [];
  for (const test of cases) {
    if (!test || typeof test.id !== "string" || !ID.test(test.id) || test.split !== "held-out" || !result(test.baseline) || !result(test.guided)
      || test.guided.guidanceHash !== hash || !Object.values(test.guided.checks).every(Boolean)) return false;
    ids.push(test.id); runIds.push(test.baseline.runId, test.guided.runId);
  }
  return new Set(ids).size === ids.length && new Set(runIds).size === runIds.length
    && cases.reduce((sum, item) => sum + item.guided.repairs, 0) <= cases.reduce((sum, item) => sum + item.baseline.repairs, 0);
}

// Store manual candidates and retrieve only current, evaluated project-local guidance.
export class GuidanceStore {
  constructor(private store: RunStore, private lease?: () => Lease, private now = Date.now) {}

  // Return records for host inspection without treating their contents as accepted guidance.
  list(): GuidanceRecord[] {
    const records = this.store.getValue<GuidanceRecord[]>(KEY) ?? [];
    if (!Array.isArray(records) || records.length > 200) throw new Error("Invalid stored guidance records.");
    return records;
  }

  // Create an immutable candidate version; newer versions begin disabled and unevaluated.
  add(input: GuidanceCandidate): GuidanceRecord {
    const value = candidate(input);
    const records = this.list();
    if (records.length >= 200) throw new Error("The MVP guidance store is limited to 200 versions.");
    if (records.some(item => item.id === value.id && item.version >= value.version)) throw new Error("Use a new increasing version for this guidance ID.");
    const record = { ...value, hash: guidanceHash(value), enabled: false };
    this.write([...records, record]);
    return record;
  }

  // Clear the exact version before reevaluation so failed or interrupted suites cannot leave it active.
  beginEvaluation(id: string, version: number): void {
    const records = this.list();
    const record = records.find(item => item.id === id && item.version === version);
    if (!record) throw new Error("Guidance version not found.");
    record.enabled = false;
    delete record.evaluation;
    this.write(records);
  }

  // Attach the measured results produced by a trusted host evaluator and enable only a passing version.
  recordEvaluation(id: string, version: number, evaluation: GuidanceEvaluation): GuidanceRecord {
    const records = this.list();
    const record = records.find(item => item.id === id && item.version === version);
    if (!record) throw new Error("Guidance version not found.");
    if (!this.accepted(record, evaluation)) throw new Error("Guidance evaluation failed, is stale, or lacks three distinct passing held-out application cases.");
    for (const item of records) if (item.id === id) item.enabled = false;
    record.evaluation = structuredClone(evaluation);
    record.enabled = true;
    this.write(records);
    return record;
  }

  // Report whether a version is currently enabled and passes its evaluation gate.
  eligible(record: GuidanceRecord): boolean { return record.enabled && this.accepted(record, record.evaluation); }

  // Disable guidance without deleting its evaluation or historical usage identity.
  disable(id: string): void {
    const records = this.list();
    if (!records.some(item => item.id === id)) throw new Error("Guidance ID not found.");
    for (const item of records) if (item.id === id) item.enabled = false;
    this.write(records);
  }

  // Select specific role/backend/task matches within a fixed count and prompt-size budget.
  retrieve(context: GuidanceContext): GuidanceRecord[] {
    const eligible = this.list().filter(record => {
      try {
        const scope = record.scope;
        return record.enabled && this.accepted(record, record.evaluation) && scope.roles.includes(context.role)
          && (!scope.backends || !!context.backend && scope.backends.includes(context.backend))
          && (!scope.routes || !!context.route && scope.routes.includes(context.route))
          && (!scope.risks || scope.risks.some(risk => context.risks.includes(risk)));
      } catch { return false; }
    });
    const specificity = (record: GuidanceRecord) => Number(!!record.scope.backends) + Number(!!record.scope.routes) + Number(!!record.scope.risks);
    eligible.sort((a, b) => specificity(b) - specificity(a) || b.version - a.version || a.id.localeCompare(b.id));
    const selected: GuidanceRecord[] = [];
    let length = 0;
    for (const record of eligible) {
      if (selected.some(item => item.id === record.id) || length + record.instruction.length > 3200) continue;
      selected.push(structuredClone(record)); length += record.instruction.length;
      if (selected.length === 3) break;
    }
    return selected;
  }

  // Recheck content, evaluator source, gate version, expiry and measured case results on every retrieval.
  private accepted(record: GuidanceRecord, evaluation?: GuidanceEvaluation): boolean {
    try {
      const normalized = candidate(record);
      if (guidanceHash(normalized) !== record.hash || !evaluation || evaluation.gate !== GUIDANCE_GATE || evaluation.candidateHash !== record.hash
        || evaluation.gateHash !== guidanceGateHash() || !Number.isSafeInteger(evaluation.at) || evaluation.at > this.now()
        || !Number.isSafeInteger(evaluation.expiresAt) || evaluation.expiresAt <= this.now() || evaluation.expiresAt <= evaluation.at
        || evaluation.expiresAt - evaluation.at > 30 * 86400000) return false;
      return evaluatorSource(evaluation.evaluator).hash === evaluation.evaluatorHash && validCases(evaluation.cases, record.hash);
    } catch { return false; }
  }

  // Require the active host worker lease for every guidance mutation.
  private write(records: GuidanceRecord[]): void {
    if (!this.lease) throw new Error("Guidance changes require the host worker lease.");
    this.store.setValue(KEY, records, this.lease());
  }
}
