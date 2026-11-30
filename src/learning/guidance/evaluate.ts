import { pathToFileURL } from "node:url";
import { evaluatorSource, GUIDANCE_GATE, guidanceGateHash, GuidanceStore, type GuidanceCase, type GuidanceCandidate } from "./store.ts";

export interface HostGuidanceEvaluator {
  evaluate(candidate: GuidanceCandidate, context: { signal?: AbortSignal }): Promise<GuidanceCase[]>;
}

// Execute an explicitly selected operator-installed suite; never accept an imported passed flag.
export async function evaluateGuidance(store: GuidanceStore, id: string, version: number, evaluator: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const record = store.list().find(item => item.id === id && item.version === version);
  if (!record) throw new Error("Guidance version not found.");
  const source = evaluatorSource(evaluator);
  const gateHash = guidanceGateHash();
  store.beginEvaluation(id, version);
  const module = await import(`${pathToFileURL(source.path).href}?source=${source.hash}`) as HostGuidanceEvaluator;
  if (typeof module.evaluate !== "function") throw new Error("Host evaluator must export evaluate(candidate).");
  const cases = await module.evaluate(structuredClone({ id: record.id, version: record.version, instruction: record.instruction, scope: record.scope, evidence: record.evidence }), { signal });
  signal?.throwIfAborted();
  if (evaluatorSource(evaluator).hash !== source.hash || guidanceGateHash() !== gateHash) throw new Error("Guidance evaluator changed while running.");
  const at = Date.now();
  store.recordEvaluation(id, version, { gate: GUIDANCE_GATE, candidateHash: record.hash, evaluator, evaluatorHash: source.hash, gateHash,
    at, expiresAt: at + 30 * 86400000, cases });
}
