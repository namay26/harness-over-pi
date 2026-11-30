# Evaluated project guidance MVP

Guidance is stored per project in `.builder/harness.sqlite` under `learning:guidance`. It contains manually authored, immutable versions with an instruction, applicability rules, evidence references and host evaluation metadata. No candidate is activated on import, and nothing is seeded as already evaluated.

## Add and evaluate guidance

Create a local JSON file:

```json
{
  "id": "private-notes",
  "version": 1,
  "instruction": "Check authenticated ownership on every private note update and delete, and retain a two-user isolation test.",
  "scope": {
    "roles": ["builder", "verifier"],
    "backends": ["supabase"],
    "routes": ["feature"],
    "risks": ["authorization"]
  },
  "evidence": ["verified-repair-run-id"]
}
```

In the interactive harness terminal:

```text
/guidance add /absolute/path/private-notes.json
/guidance list
/guidance evaluate private-notes 1 notes-isolation
/guidance usage
/guidance disable private-notes
```

The browser chat cannot invoke these administrative commands. For a web-only workspace, read status from another terminal using `npm run guidance -- <project> list` or `usage`. To mutate through that standalone command, stop the workspace worker first; it acquires the normal project lease and refuses concurrent ownership. For example: `npm run guidance -- my-project add /absolute/path/private-notes.json`.

Evaluation requires a trusted host suite installed under `config/guidance-evaluators/<suite>.ts`. See the [suite contract](../config/guidance-evaluators/README.md). The gate requires at least three distinct held-out application cases with independent type, build and browser results, matching guidance hashes, passing guided trials, and no aggregate repair-count regression. A caller-provided accepted flag and the existing routing replay cannot activate guidance. This is a small regression gate, not proof of broad quality improvement.

Failed, cancelled or interrupted reevaluation leaves that version disabled. After success, only that evaluated version of the ID is enabled. Evaluations expire after 30 days and become ineligible if candidate contents, evaluator file, relevant harness code, role prompts or model configuration change. Editing instructions requires a higher version and new evaluation. Automatic extraction, automatic promotion from successful repairs and a general live evaluation runner remain outside this slice.

## Retrieval and agent integration

The Pi `before_agent_start` extension retrieves guidance for every prompt, including repair/resume prompts. It matches:

- Agent role: planner (`spec`), builder or verifier.
- Effective approved backend: Supabase, managed Postgres, custom or database-free.
- Task route and any matching risk tag.

Unknown backend context does not match a backend-specific instruction. Initial planning therefore receives only guidance applicable to what is already known. More specific scope wins; retrieval selects at most three distinct guidance IDs with at most 3,200 instruction characters. Missing, disabled, unevaluated, failed, expired, altered or mismatched records are excluded.

Guidance is appended as advisory context beneath role/tool instructions. It grants no capability, changes no checks and authorizes no migration or deployment. The current prompt is refreshed; historical transcripts remain historical records. The instruction may appear in Pi transcripts because it is model context; do not put secrets or user data in candidate text.

## Usage evidence

Prompt-time injection records `guidanceUsed` entries with ID, version, content hash and role in attempt metrics. Repeated injection of the same identity is deduplicated. Metrics persist through the existing queue snapshot path, flow into completed/failed/interrupted outcome records and survive recovery. Old outcomes without this field remain readable.

`/guidance usage` lists these identities alongside run ID, attempt, verification and user feedback. This records context supplied to the session; it does not prove the model followed the instruction or that the instruction caused an improvement. Evaluation cases and production usage are separate evidence.

## Validation

Tests exercise immutable candidates, activation gates, scope/budget filtering, stale evaluations, disablement, trusted evaluator invocation, actual Pi extension prompt construction without model requests, metadata-only tracking and interrupted-attempt recovery. Evaluation test results are synthetic fixtures. No real guidance candidate has completed fresh model-driven application evaluation or been enabled in the manual-test workspace.
