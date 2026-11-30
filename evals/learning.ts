import { evaluatePolicy, gateCandidate } from "../src/learning/evaluate.ts";
import { LEARNING_CASES } from "./learning-cases.ts";

const baseline = { id: "mvp-routes-v1", visualRoute: "small-change" as const };
const candidate = { id: "conservative-visual-candidate", visualRoute: "feature" as const };
const reports = [baseline, candidate].map((policy) => {
  const evaluation = evaluatePolicy(policy, LEARNING_CASES);
  return { policy, evaluation, gate: gateCandidate({ kind: "policy", candidate: policy, evaluation, cases: LEARNING_CASES }) };
});

console.log(JSON.stringify({
  evaluation: "routing-replay", limitation: reports[0]!.evaluation.limitation,
  reports,
  recipeGate: gateCandidate({ kind: "recipe", candidate: { id: "example-recipe", contentHash: "unvalidated" }, cases: LEARNING_CASES }),
}, null, 2));
