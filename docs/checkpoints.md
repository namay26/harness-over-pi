# Builder plan-step checkpoints

The builder remains the only application writer. It uses one persistent Pi session and calls `complete_step(step_id, summary)` for each approved implementation step. There are no ephemeral explorer or critic agents, no continuous critic hook, and no ablation runner in this implementation.

## Plans and execution

The planner supplies ordered `steps` with an ID (`S1`, `S2`, ...), objective, deliverable IDs, earlier-step dependencies, expected behavior, and one check category (`code`, `behavior`, `schema`, `dependencies`). Validation rejects duplicate IDs, forward dependencies, unknown deliverables, and incomplete deliverable coverage. Legacy specs without steps receive one behavior step per deliverable. Initial approvals show that fallback plan; follow-up approvals show explicitly supplied steps alongside the requested changes.

Steps execute sequentially even when dependencies permit parallelism. The harness prompts only the active step, retaining the complete approved spec as context. A successful tool call ends that builder invocation; the harness prompts the next step in the same session. File tools do not enforce a step-specific path allowlist: step order and completion are enforced, while the builder is instructed to limit edits to the active working slice.

The tool rejects attempts to complete a later or unknown step. On failure it returns bounded diagnostics and keeps the active step locked for repair. Three failed check attempts in one builder invocation block the step. Environment, provider, or incorrect-test failures block immediately instead of inviting application changes. Explicit resume refreshes the attempt budget while retaining history. A builder that ignores the checkpoint tool receives one reminder per unfinished step and cannot return a successful build with incomplete or stale checkpoints.

## Checks and evidence

The host chooses commands; the model cannot supply arbitrary checkpoint commands. Checks include:

- Dependency installation when manifests change or installed packages are absent.
- A direct `npx --no-install tsc --noEmit` invocation.
- Managed Postgres schema application when schema files change or a completed step calls for schema checks. Supabase continues to require reviewed schema acknowledgements; custom schema runtime coverage is explicitly reported as untested.
- Existing independent browser tests tagged with completed deliverable IDs. The local production app is freshly built before those tests; Supabase uses its existing isolated test build. Tests use the existing isolated application/database path, with a title filter for shared test files.

Each later checkpoint checks the completed prefix, including existing browser tests for earlier steps. This conservatively catches regressions from shared-file edits without inferring a file dependency graph. Full installation/schema/type/build checks and final independent verification remain in the outer pipeline.

**A checkpoint pass is provisional.** Missing independent browser tests are reported as untested and do not prevent a typechecked slice from advancing. New applications therefore receive mainly type/setup feedback until final verification creates behavioral tests. Builder-authored application unit tests are not discovered or executed automatically in this version. A summary, a claimed test pass, or a checkpoint pass never marks a deliverable independently verified.

## Persistence and revisions

Checkpoint state is stored under the SQLite `checkpoints` key using the worker's existing fenced state connection. It records pending/active/checking/passed/failed/blocked status, source hashes, summaries, changed file names, bounded check history, failure categories, and check durations. Existing run metrics still record model requests, tokens, and cost; checkpoint history supplies attempts and durations rather than attributing model cost to individual steps.

Passes bind to the checked source revision. Dependency setup may generate a lockfile; checks bind to the revision after that host-controlled setup. Other source changes during setup, or source changes during verification, fail the gate. Final completion checks the current source against the last tested revision. A resumed `checking` step is retried, never treated as passed. Outer verification repairs reopen the plan while preserving its evidence; a different request starts a new checkpoint record.

The workspace Results panel shows step status, attempt count, cumulative check duration, and tested revision under **Implementation checkpoints**. Tool output and the Results panel contain failure diagnostics; activity reports checkpoint progress. Up to 100 recent attempts are retained per step. The next request replaces the active checkpoint record; this is not a permanent cross-run experiment archive.

## Validation

Run `npm test` and `npm run typecheck` for orchestration, recovery, scope filtering, revision stability, and compatibility checks.

Run `node --import tsx scripts/checkpoint-check.ts` for a disposable Docker smoke check. It creates a browser-local notes fixture, intentionally fails a typecheck, proves the next step stays locked, repairs the source, runs a focused browser test, then adds persistence and reruns both deliverables. It uses real TypeScript/Next.js/Playwright execution with scripted source changes, without paid model calls. Its containers, volumes, and temporary files are removed afterward. This validates checkpoint mechanics, not model adherence or a measured improvement over the previous pipeline.
