# Trusted guidance evaluation suites

This directory is for operator-installed host code. There is deliberately no passing demonstration suite or enabled guidance shipped with the MVP. The harness tests use disposable fake suites to verify gating; they are not application-quality evidence.

A suite named `notes-isolation.ts` must export this interface:

```ts
import type { GuidanceCandidate, GuidanceCase } from "../../src/learning/guidance/store.ts";

export async function evaluate(
  candidate: GuidanceCandidate,
  context: { signal?: AbortSignal },
): Promise<GuidanceCase[]>;
```

The function must actually run baseline and guided trials on at least three fresh held-out application tasks, in disposable workspaces. Supply the candidate's instruction to the guided trial only, outside normal production retrieval. Use independent harness type/build/browser checks, not an agent's assertion that it succeeded. Return measured results in this shape for each task:

```ts
type RuntimeResult = {
  runId: string;
  sourceHash: string; // SHA256 of the tested source
  checks: { typecheck: boolean; build: boolean; browser: boolean };
  repairs: number;
};
type GuidanceCase = {
  id: string;
  split: "held-out";
  baseline: RuntimeResult;
  guided: RuntimeResult & { guidanceHash: string };
};
```

Use the exported `guidanceHash(candidate)` for the exact normalized candidate hash. IDs for all baseline/guided executions must be distinct. Every guided trial must pass all three checks, and its aggregate repair count must not exceed the baseline's. Use comparable models, budgets and fixtures. Three cases are an MVP regression gate, not statistical proof that the guidance improves general performance.

Respect the cancellation signal, stop disposable containers on exit, and never use production connections or data. The suite owns its fixture isolation, trial injection, test assertions and evidence retention. This slice provides the evaluator interface and gate; it does not provide a general application evaluation runner or execute paid model trials automatically.

Run through the host CLI:

```text
/guidance evaluate private-notes 1 notes-isolation
```

Alternatively, with the workspace worker stopped:

```sh
npm run guidance -- my-project evaluate private-notes 1 notes-isolation
```

The harness executes this module rather than importing a report with `accepted: true`. It binds reports to the candidate content, evaluator file, current guidance gate, role prompts, core verification/tool policy and model configuration. Changed code/configuration or expiry stops future injection. Reevaluating a version disables that version until it passes again. A new candidate version does not replace the old active version until evaluation succeeds.

This is trusted host code, not a sandbox or independent proof of the suite's honesty. Never install modules produced by an application agent without reviewing them. Only the named module's bytes are hashed; keep suites self-contained or update the module whenever imported fixture/evaluator dependencies change. Candidate JSON files cannot activate guidance or supply evaluation results.
