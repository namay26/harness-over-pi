# App Builder

A local browser workspace with an optional CLI that builds full-stack web apps from a chat, in the style of Lovable or Bolt. It is built in TypeScript on top of the [pi](https://pi.dev) coding agent.

You describe the app you want. It asks a few questions, agrees a list of deliverables with you, builds a Next.js and Postgres app, and runs it locally.

See [current project status and architecture](docs/project-status-and-architecture.md) for the capability matrix, architecture diagrams, credential boundaries, Lovable workflow comparison and the remaining Supabase/Postgres/Vercel tool work.

The project focuses on two problems:

- **Intent:** working out what the user wants from what they typed.
- **Verification:** checking that what was built works.

## How it works

1. **Spec.** One agent drafts a spec from your message. Each deliverable has a check that can be done in a browser. Anything the agent filled in is marked as assumed.
2. **Questions.** It asks only where your words leave two likely readings that would be built differently. There are at most 3 questions, each with a default.
3. **Approval.** You approve the draft or type a correction. Nothing is built before approval.
4. **Build.** A second agent writes the app inside a Docker sandbox, following ordered plan steps in one persistent session. Each `complete_step` call waits for harness checks before the next step is unlocked. See [builder checkpoints](docs/checkpoints.md).
5. **Checks.** Plain code installs packages, applies the database schema, checks types, builds the app and loads the home page. Failures go back to the builder, up to 3 times.
6. **Verification.** A third agent, which cannot change the app, writes a browser test for each deliverable. TypeScript runs the tests and records each one as pass, fail or untested. Tests run against their own copy of the app, and each test file starts with empty tables, so your preview data is untouched. Failures go back to the builder. If triage changes a test, a separate read-only reviewer must accept the rewrite against the approved requirement before its result counts. Original tests and results remain archived.
7. **Preview.** The app runs at http://localhost:3000.

TypeScript controls the stages and records the results. The agents only draft, build and write tests.

## Status

| Part | State |
|---|---|
| Spec, questions and approval | Working with a real model |
| Build and fix rounds, basic checks, local preview | Real model/Docker runs and direct browser checks exercised; the recent complete workspace demonstration remains incomplete |
| Browser verification | Generated tests executed in Docker; recent agent-authored tests required repairs and did not complete full verification |
| Building a new app from nothing | Confirmed once with a small notes app (3 of 3 deliverables). The run had to be resumed after a stalled model request, which is now timed out |
| Follow-up changes to a built app | Implemented. Not yet run with a real model |
| Durable runs and cancellation | SQLite persistence, fenced worker ownership, explicit resume and cancellation implemented |
| Deployment to production | SSH/Docker and Vercel targets implemented and transport-tested; live hosting validation deferred |
| Supabase backend | Maintained data/auth/private-storage recipe, isolated verification and reviewed SQL acknowledgements |
| Live development preview and review page | Real Docker preview displayed in the browser workspace; question/approval/activity flows smoke-tested |
| Persistent builder/verifier browser tools | Implemented; interactions and origin restrictions smoke-tested in Chromium |
| Backend recommendations and auth/upload recipes | Implemented; production build and auth/upload flows smoke-tested with native PostgreSQL and Chromium |
| Outcome learning | Project-local measurements, evaluated visual-route preferences, version rollback and disabled recipe candidates |
| Task routing and recovery | Discussion, bounded CSS changes and full builds; inspectable capability budgets and failure ownership |
| Test rewrite review | Original/rerun evidence retained; independent review required before rewritten tests count |
| Local document/design references | Implemented; Chromium import flow, PDF extraction, source citations and model image-capability checks tested |

Known limits:

- A weak test can still pass. Independent review reduces silent assertion weakening, but remains model-based and can be wrong.
- The builder could loosen TypeScript settings to get past the type check. The browser tests still apply.
- The file guard has a narrow race: a process left running in the container could swap a link between the check and the read. Do not point the builder at requests you do not trust.

## Setup

You need:

- Node.js 24.11.1 or newer (built-in SQLite)
- Docker with Docker Compose, with the Docker daemon running
- An [OpenRouter](https://openrouter.ai) API key

Harness checks also run on macOS. Application containers require Docker.

1. Install the dependencies:

   ```bash
   npm install
   ```

2. Create a file named `.env` in the project root:

   ```
   OPENROUTER_API_KEY=your-key-here
   ```

   `.env` is ignored by git. The key is not passed into the Docker containers.

3. Start the builder with a project name (lowercase letters, digits and hyphens):

   ```bash
   npm run ui -- habits
   ```

Open the printed workspace URL (default `http://127.0.0.1:3030`). Requests, questions and plan approvals happen in the browser. The server stays running without terminal input; stop it with Ctrl+C. For terminal input alongside the same workspace, use `npm start -- habits`.

For optional web search, add `TAVILY_API_KEY=...` to the harness `.env` and restart. Public documentation fetching works without a search key. Neither key is passed to generated app containers.

The first build downloads the Docker images and the app's packages, so it takes longer than later ones.

## Using it

In the workspace message box, describe your app, for example `build me a habit tracker`. Answer clarification questions in the question panel, then explicitly approve, decline, or correct the plan. The optional CLI also accepts these requests at its `>` prompt.

| Command | What it does |
|---|---|
| `continue` | Resumes a run that stopped, for example at the request limit |
| `/status` | Shows the stage, the result of each deliverable and requests used today |
| `/preview` | Prepares the live development preview and prints the review URL |
| `/import <local path>` | Imports a document or design reference without starting a build |
| `/references` | Lists imported references and their stable IDs |
| `/runs` | Lists recent durable requests, statuses and attempts |
| `/cancel` | Cancels active work and stops project containers while preserving data |
| `/deploy` | Deploys the current verified artifact to the explicitly configured host |
| `/deploy-status` | Checks the recorded release and its live HTTP status |
| `/rollback` | Restores the previous application release when schema hashes match |
| `/supabase status` | Shows the SQL hash, environment acknowledgements and test-helper setup path |
| `/preferences [list\|forget <id>\|clear]` | Inspect or remove user preferences without a model call; clear affects global and this project’s entries |
| `/learning` | Shows project-local outcomes, usage, recurring failures and recipe candidates |
| `/learning policy` | Shows policy versions, evidence and evaluation reports |
| `/learning rollback` | Restores the previous policy/baseline and pauses automatic promotion |
| `/learning baseline` | Restores the Milestone 6 policy and pauses automatic promotion |
| `/learning auto` | Resumes evaluated automatic policy promotion |
| `/accept [run-id]` | Explicitly marks a delivered output accepted; defaults to the latest verified output |
| `/correct [run-id]` | Records an output correction without changing verification evidence |
| `/exit` | Interrupts active work for explicit resume, then quits |

Each project is stored in `workspaces/<name>/`:

| Path | Contents |
|---|---|
| `app/` | The generated app |
| `.builder/harness.sqlite` | Approved/draft specs, stages, runs, attempts, steps, events, feedback, artifact references and deployment journal |
| `.builder/artifacts/` | Frozen verified application source |
| `.builder/sessions/` | Transcripts of the agent sessions |

The preview keeps running after you quit. To stop it:

```bash
cd workspaces/habits
docker compose -p builder-habits down
```

Add `-v` to also delete the app's database.

## Live review and browser feedback

Starting `npm run ui -- <project>` or the CLI prints a workspace URL (default `http://127.0.0.1:3030`). The page shows the live development preview, current activity, changed files, browser screenshots when captured, and preview errors. Spec approval and clarification answers are available in the browser, including when the optional CLI is running.

Builder tool completions trigger source-change detection, including changes made through the shell. Updates are debounced, copied into `.builder/preview/app/`, and served by a separate `web-dev` service on port 3001. Each source revision restarts that development server before readiness is checked; its build output is separate from production/test output. The user page refreshes after readiness. Readiness does not mean deliverables passed verification.

The conversation composer queues a request, tagged with the preview revision when available. Browser and CLI requests use one durable project scheduler. It serializes project changes and allows up to two read-only conversations in other chats. Queued browser feedback is saved in SQLite; it never starts a second application writer.

Use **Restore working source checkpoint** when an update fails. Restoration is disabled during an active task, saves the displaced source under `.builder/before-restore/`, and clears old verification results. Database schema/data are not rolled back or reapplied during restoration. Use **Continue run** (or type `continue` in the CLI) to check the restored source against the currently approved spec. Checkpoints represent development readiness, not independent verification.

Builder and verifier may request `browser.interact` for persistent `browser_open`, `browser_click`, `browser_fill`, `browser_inspect`, and `browser_screenshot` tools. The builder also requests `preview.manage` for `preview_start`. Browser controls use accessible labels or role/name rather than arbitrary scripts. Each role has a separate browser container: builder targets `web-dev`; verifier targets `web-test` with the isolated test database. A fresh role session recreates its browser container, and source revision changes reload the page before further investigation. Browser requests are restricted to that role's app origin; external assets and cross-origin navigation are blocked.

Set `DEV_PORT` and `REVIEW_PORT` if ports 3001/3030 are occupied. Production checks still use `WEB_PORT` (default 3000). On server shutdown the local workspace closes; Docker preview services remain running until stopped with Compose. Full live Docker/Postgres validation of this milestone remains outstanding in the current environment.

## Browser workspace

The frontend centers the conversation and composer, with collapsible tool traces interleaved with messages. A right workspace opens automatically during building or when a preview is available; use Open/Hide workspace to control it. It contains the live preview, Activity, References, Runs, Results and Connections. Pending questions, explicit plan approval and SQL review stay beside the conversation. Import supporting files, cancel a run, continue interrupted work, restore a source checkpoint, and record acceptance/correction from the page. Deployment buttons use the existing configured target and verified-artifact checks; credentials and cloud provisioning remain operator-managed.

Conversation, run history and results survive reload/restart. Question IDs reject stale or duplicate answers. An interrupted question is discarded at restart and reissued when saved work is continued. Empty browser approvals are rejected; CLI Enter-to-approve remains available. New requests can queue while work is active, and typed drafts survive live event updates. Discussion text cannot execute slash commands; explicit workspace controls map to an allowlist of existing actions.

The server binds only to loopback, validates Host/Origin and JSON bounds, and serves one selected project per worker. This is a local workspace, without platform accounts or a multi-project dashboard. Start a different project with a different name (and port if running simultaneously).

## Adaptive routing

The versioned `mvp-routes-v1` policy records a structured task decision, then checks approved changes and actual edited files. Uncertain scope uses the full route. Approval still precedes application changes, and there is one application writer.

| Route | Behavior |
|---|---|
| Discussion | A fresh planner session answers with read-only tools. No approval, application preparation, build, checks or preview refresh |
| Small change | A visual request against a previously verified app gets a focused tool set. At most three changed CSS files under `src/` may skip unchanged dependency installation and development schema setup. Types, production build, preview readiness and full browser regression still run |
| Feature/build | Full planning/approval, backend preparation, install/schema/type/build checks and browser verification |

Authentication, authorization, schema, dependency and deployment risks force full checks. Account/backend changes in the approved spec and actual changes to application code, manifests or protected paths override a visual classification. Missing source baselines or installed dependency caches fall back to the full check path. The source baseline persists with run state for resume.

Each task gives roles an initial capability set and a bounded expansion budget: discussion 2, small change 3, full build 5 additional capability IDs per role. Requests are also attempt-limited and remain subject to role/environment permissions. Discussion cannot regain file writes, shell execution, preview management, browser interactions or spec submission through a hidden tool reference. Browser interaction remains available for build/verification tasks. Selected/requested/denied capabilities and route reasons appear in activity and tool transcripts; `/status` shows the saved build route and recovery owner.

Failures route to application repair, verifier correction, operator environment repair, user scope correction, or provider retry. Environment/provider/unsupported failures stop automatic builder repair; the existing model fallback and three application fix rounds remain bounded. Resume is explicit after the underlying issue is resolved. Unsupported connectors remain deferred.

Before triage, tests and original results are archived under `.builder/verification/<attempt>/`. Actual byte changes trigger deterministic checks and a fresh read-only review against the approved checks. Rejected, unavailable or incomplete review leaves affected deliverables **untested**. Approved rewrites preserve original evidence and reviewer reasoning. Review records remain attached on later reruns, so continuing cannot silently turn an unreviewed rewrite into accepted evidence.

The deterministic policy remains the safety floor. Routing, capability enforcement, recovery ownership and rewrite acceptance are tested with fake models/transports plus actual SDK tool wrappers; live model quality and Docker execution remain separate validation.

## Supabase and Vercel


Use the workspace **Connections** tab to sign in once to Supabase and Vercel, load existing projects, and assign targets. Account authorization is reused across local harness projects; manual credential forms remain available. See [one-time login](docs/provider-login.md). Privileged keys stay in ignored host files under `.harness/connections/`, outside generated source and Docker mounts (0700 directories, 0600 files; local plaintext). Credential fields clear after saving and API metadata omits keys. Supabase SQL can be applied through a host tool after exact SQL review/approval, or manually acknowledged in the panel; account login uses the providers’ CLI browser authorization protocols; project provisioning is deferred.

Agents can inspect connections with `connections_list`, `connections_validate`, `connections_schema`, and request `deployment_status`, `deployment_deploy` or `deployment_rollback`. Deployment mutations require an eligible role/capability and explicit destination/artifact confirmation. UI and CLI use the same host service. Vercel production variables and staging settings still need dashboard setup; tests use mocked cloud transport, not a live release.

Projects can explicitly select the Supabase backend for shared or account-owned data, email/password accounts, and private uploads. Recipes preserve existing implementations instead of forcing provider/user/storage migrations; approved custom migration code can be built, while remote data/schema changes require explicit review and approved host tooling or manual application. The maintained private Supabase upload recipe requires accounts and limits files to 4 MiB; explicitly requested custom auth/storage implementations are handled separately.

Configure Supabase development, disposable test and production targets; development and production may share one project, while tests must use a separate project. Save them in Connections (or legacy `.builder/supabase.json`). Apply reviewed `app/supabase/*.sql` through your migration workflow, then acknowledge the exact hash reported by `/supabase status`. Alternatively, save an environment-specific Supabase personal access token with Database Migrations write permission and use `supabase_apply_migration`; full SQL and target approval is required for every application, including production. Applied SQL files are immutable; add new numbered files for later changes. Uncertain provider outcomes block automatic resubmission until manual reconciliation. A test-only marker-bound RPC and host-only administrative key permit fixture cleanup; no service/secret key reaches generated app containers, browser bundles or agent tools.

For Vercel, save an existing project and token in Connections, or use legacy host-side `VERCEL_TOKEN` and `provider: "vercel"` in `.builder/deploy.json`. Stateless apps do not need Supabase; external services need their own production configuration. Supabase apps retain public production URL/key checks. `/deploy` uploads frozen verified source, stages a production build without assigning domains, smoke-checks it and promotes the same deployment. Status/rollback reuse the durable journal; rollback does not reverse schema/data changes. The SSH target remains for local Postgres/filesystem-backed applications.

See [Supabase/Vercel setup](docs/supabase-vercel.md) and [Vercel adapter details](src/deploy/VERCEL.md). Account/project creation, dedicated hosted OAuth integrations and social-provider provisioning are deferred. Local provider login is available through Connections. Live Supabase/Vercel validation requires operator credentials; local tests do not publish anything.

## Chats and shared preferences

The left sidebar supports multiple chats within one project: create, switch, rename, archive and restore. Source, connections, approved requirements, preview and deployment are shared; messages, planning drafts, role histories and context checkpoints are chat-scoped. Project changes stay serialized; greetings, questions and planning discussions can run concurrently in other chats. Each chat remains ordered. Approvals are visible and answerable only in the originating chat; the sidebar links to background work that needs attention.

Use **Memory & preferences** to save, edit or forget explicit preferences for this project or all local projects. `Remember for all projects: prefer concise explanations` saves a global preference; `Remember for this project: use teal accents` and `Remember that …` save project preferences. Direct general statements such as `I generally prefer minimal interfaces` can also be captured automatically, without a remember command. Project-only requirements, quotes and uncertain statements are excluded. No preferences are inferred from repetition or acceptance, and learned guidance still requires evaluation.

Preferences live in ignored `.harness/memory/preferences.sqlite`, outside generated workspaces. Before each agent prompt, the harness loads bounded relevant preferences, this chat's checkpoint, recent messages and matching earlier excerpts, and records preference identities used by the run. Pi still handles automatic model-history compaction; structured checkpoints are saved before compaction and after run attempts. See [chat and memory details](docs/chats-and-memory.md).

## Learning from outcomes

Each execution attempt records its category, policy/route, exposed and used tools, verification results, repair rounds, runtime, model requests, available token usage, and cost source. Measurements persist in the project SQLite database as events arrive; crash recovery records interrupted attempts without inventing success. Costs are provider-reported when supported or catalog estimates when supplied by Pi. Missing/partial usage stays unknown. These figures cover observed model calls, not an entire hosting or tool-provider bill.

Scope approvals/corrections are separate from delivery acceptance. Use `/accept <run-id>` or `/correct <run-id>` for explicit output feedback; a passing test does not imply the user accepted the result. `/learning` compares observed policy/category/route groups and reports recurring failures. Records are capped at the latest 1,000 attempts per project; policy versions retain the latest 50 snapshots. No cross-project data is pooled or uploaded.

The MVP learns one preference: the existing full route versus the existing bounded visual route. The Milestone 6 policy collects bootstrap observations until at least **five distinct eligible visual requests** exist. Requests must have started from verified source and actually exercised the application path; no-ops, unsupported scope, provider/environment/test failures and risky requirements are excluded from adaptation. Multiple attempts of one request count once, using its latest outcome.

A visual preference needs at least five small-route observations and at least 80% independently verified, uncorrected completion. When five full-route observations are available, their observed success rate must not exceed the small route's rate. Otherwise, the learned preference uses full checks. Unknown user feedback is not acceptance; explicit corrections disqualify successful outcomes. These are observational heuristics, not causal evidence of improvement.

Changed preferences become content-addressed policy versions bound to their evidence, evaluator source and fixture hashes. Before automatic activation, they must pass the held-out routing replay. Current weak or stale evidence falls back to full checks. Learning cannot create new routes, relax approval, grant permissions, change verification success, or bypass the CSS/source-risk guards. `/learning rollback` restores the prior version (or baseline) and pauses automatic re-promotion until `/learning auto` is used.

Run `npm run eval:learning` for the 20-case comparison: eight training and twelve held-out cases cover CRUD, authentication, isolation, visual changes, references, interrupted work, deployment and discussion. Reports label this **routing replay**; it does not run generated apps, measure provider quality, or establish cost/latency gains. Reusable recipe guidance is emitted only as disabled candidates backed by distinct verified project runs. Routing replay cannot enable recipes; held-out runtime validation is still required. These report-generated recipe candidates stay disabled; separately evaluated project guidance follows the gate below.

## Evaluated guidance

Project-local guidance candidates can be imported, evaluated with an operator-installed host suite, retrieved into Pi prompts and tracked by ID/version/hash/role in attempt outcomes. Only enabled versions with current passing held-out application evaluations are injected; retrieval matches role, approved backend, route and risk tags, with a three-entry/3,200-character instruction budget. There are no pre-enabled candidates. This does not change permissions or verification rules.

Use `/guidance list`, `add <JSON path>`, `evaluate <id> <version> <host-suite>`, `usage` and `disable <id>` in the harness terminal. `npm run guidance -- <project> list` and `usage` can inspect a web-only workspace; standalone mutations require its worker to be stopped. The trusted suite interface is provided, but a general live application evaluation runner and automatic guidance extraction are deferred. See [guidance setup and evaluation](docs/guidance.md).

## Durable runs and deployment

One worker owns each project. State lives in `.builder/harness.sqlite` with WAL journaling; legacy state/spec/draft JSON and pending feedback are imported once and retained. Pi transcripts remain under `.builder/sessions/`. Keep the SQLite database and its WAL/SHM files together while the worker is running; stop the worker before copying a workspace backup.

After a crash, startup first stops project-labelled Docker containers, including one-off build processes, then marks active runs interrupted. It refuses to recover if container cleanup fails or the prior process is still alive. `continue` explicitly resumes saved stages; queued requests persist across restarts. A new implementation request supersedes older waiting work in the same chat. Read-only discussions preserve pending plans. Fix rounds retain the existing three-round bound. Checks and interrupted agent stages can replay; arbitrary shell actions are not guaranteed exactly once.

Use `/cancel` or **Cancel active run** in the review page. Model work, rate-limit waits and local subprocesses receive cancellation, then project containers are stopped before the run is marked cancelled. Database and upload volumes are retained. `/exit` marks active work interrupted so it can resume after restart. Local development containers may need `/preview` to start again after cancellation.

Successful verification freezes the exact checked source with its lockfile, approved-spec hash and schema hash. `/deploy` refuses changed source, changed requirements, incomplete verification, altered artifacts, local `.env` files or source symlinks. Deployment uses explicit UI/CLI actions or a confirmed agent tool; feedback cannot execute terminal deployment commands.

The SSH target remains **unconfigured** until an operator supplies a Linux host. See [single-host deployment setup](src/deploy/README.md) for remote environment requirements. Configure `workspaces/<project>/.builder/deploy.json`:

```json
{
  "provider": "ssh",
  "sshHost": "app-host",
  "directory": "/srv/my-app",
  "projectName": "my-app",
  "port": 3000,
  "baseUrl": "https://app.example.com",
  "environmentFile": "/srv/my-app.env"
}
```

An explicit `"provider": "ssh"` selects this target even when Vercel is connected; the saved Vercel connection is retained.

The remote environment file is provisioned separately and never copied from harness credentials. Deployments install locked dependencies, prepare an initial empty database, build a versioned release, smoke-check a loopback candidate, then promote and check the public URL. The journal records completed stages for retry; repeated successful deployment requests reuse their record. Database/uploads persist across releases. Subsequent schema changes are blocked pending operator migration. Rollback changes the application version and does not restore data. Cancellation during remote promotion may require operator reconciliation before retrying.

SQLite/process recovery and deployment transports are tested locally. No live Docker host deployment has been validated in this environment.

## Documents and design references

Use `/import /absolute/path/requirements.md` (paths with spaces may be quoted) or **Documents and designs** on the review page. Supported formats are UTF-8 Markdown/text, text-based PDFs, PNG, JPEG, and WebP. Importing does not start a build or change approved requirements; ask in your next prompt to use the imported material. URL imports, connected services, SVG/GIF, scanned-PDF OCR, and encrypted PDFs are deferred or unsupported.

Each reference is copied under `.builder/references/<id>/` with its original bytes and extracted content. IDs remain stable for identical content of the same format. Limits are 5 MiB per file, 100 references per project, 100 PDF pages/200,000 extracted characters, and 16 megapixels per image. PDF extraction runs locally in a bounded worker. Images receive signature/dimension checks and are retained as original pixels, not fabricated visual descriptions.

The planner gets a bounded catalog and relevant excerpts. Agents can request `references.inspect` for `reference_list`, `reference_search`, and `reference_read`, or `references.image` for `reference_image`. Builder context prioritizes references cited by approved deliverables. Document-derived deliverables cite a stable reference ID, locator (`L1-L40` or `page:1`), and an exact quote checked against stored text. Image citations use locator `image`. Citation-only updates are saved without rebuilding unchanged app behavior.

Image inspection requires an actually image-capable provider/model whose Pi `input` metadata includes `image`. Configure that model through the existing `MODELS_FILE`, `MODEL_SPEC`, or `MODEL_BUILDER` options. Changing metadata alone does not give a text-only model vision. Unsupported models receive an actionable error, including after a fallback/model switch. Reference tools are read-only; imported content supplies no permission to access secrets, grant capabilities, or bypass approval.

Validation includes real Chromium imports of Markdown, a Chrome-generated text PDF, and a design screenshot; scanned-PDF/unsupported-file errors; reference persistence; exact-quote validation; and image delivery/gating in a real Pi session without model requests. A full model-driven design-to-app build was not exercised in this milestone.

## Local Postgres recipes

The spec shows a suggested starter, its reason, assumptions and implementation notes before approval. Recipes provide Postgres/Drizzle with optional email/password accounts and local uploads, or the Supabase starter. They are suggestions, not a feature allowlist. Other databases, realtime behavior, background jobs and external services can proceed to custom implementation without dropping the approved requirements. Missing service credentials, runtime configuration or schema setup must be reported explicitly; the recipe system does not provision those dependencies automatically. Existing saved specs remain readable.

After approval, applicable maintained files from `recipes/` are installed before the builder runs. Auth provides `/sign-up`, `/sign-in`, `/account`, and `/api/auth/*`; uploads provide `/uploads` and `/api/uploads`. Explicitly named authentication and storage providers take precedence over default recipes. If starter installation conflicts with existing files, dependencies or an approved provider change, it is deferred with an explanation so the builder can adapt the implementation. Existing code, SQL and data are preserved; actual remote schema application still requires operator review and approval through the host tool or manual application. Removing features does not automatically delete existing tables or user data.

### Runtime boundaries

Recipes do not limit application features. The following are execution or verification boundaries rather than a feature allowlist:

| Area | Current boundary |
|---|---|
| Framework | Next.js, TypeScript, npm and Docker are the configured runner. Other frameworks need runtime/build adapters, rather than disabling build checks. |
| Database tooling | Drizzle migrations run only for the managed Postgres starter. Custom/database-free backends do not inherit its database container or URL. Configure custom development/test `DATABASE_URL` values in `.builder/runtime/development.env` and `test.env`; custom databases still need their own migration setup. Managed Postgres inspection tools are not presented as custom-database inspection. |
| Test cleanup | Automatic reset covers managed Postgres and configured disposable Supabase projects. Custom backends need isolated test configuration and cleanup; the local reset does not reset an external database. |
| Auth and visibility | Explicit auth/storage providers are preserved. Private versus public/shared behavior and persistence follow the approved requirements. |
| Browser | Agent browser navigation stays on its application origin; configured Supabase API subrequests are supported. Other browser-side API origins and third-party login redirects need browser-policy support. Server-side custom integrations can still be implemented. |
| Deployment | Vercel accepts verified stateless or externally backed Next.js apps, including Supabase. Managed local Postgres and persistent filesystem uploads require the SSH runtime or migration to external services. External production services must be configured separately. |
| Permissions | Agents remain project-scoped; secrets, production schema acknowledgements, verified-artifact deployment and resource budgets remain enforced. |

Custom Prisma, migration-directory and SQL schema files are included in deployment schema fingerprints. That records source changes; it does not apply migrations or prove external database state. New deployment paths are transport-tested; live account-backed validation is still required.

Auth uses a project-specific secret stored under `.builder/runtime/`, mounted read-only into app runtime services rather than the builder shell. Builds do not need the secret. Email verification, password-reset delivery, social OAuth, and external connectors are deferred. Application queries still need server-side ownership checks using `getCurrentUser()` or `requireUser()`.

Uploads accept PNG, JPEG, WebP, PDF, and UTF-8 text up to 5 MB. With accounts, every operation is scoped to the signed-in owner; without accounts, uploads are explicitly shared. Files live outside application source in `.builder/uploads/`, persist across app restarts, and download as attachments. Tests use `.builder/test-uploads/`, which is emptied between test files without touching preview uploads. Runtime origin allowlists include the configured preview/browser addresses.

Validation used a generated production Next.js build, temporary native PostgreSQL 19, and Chromium for registration, login/logout, session persistence, two-user upload isolation, deletion, CSRF rejection, and persistence across restart. Docker Compose with its configured PostgreSQL 16 image still needs a live environment check.

## Tools and capabilities

Each Pi session starts with its role's working tools and `request_capabilities`. Additional tools stay inactive until the agent requests their capability ID for the current task. Backend checks enforce grants independently of tool visibility.

| Capability | Tools | Availability |
|---|---|---|
| `connections.inspect` | `connections_list`, `connections_validate`, `connections_schema` | All roles; verifier restricted to test validation/schema |
| `database.migrate` | `supabase_apply_migration` | Planner/builder build tasks; host token and exact SQL/target approval |
| `deployment.inspect` | `deployment_status` | Planner/builder; configured target |
| `deployment.manage` | `deployment_deploy`, `deployment_rollback` | Planner/builder build tasks; requested grant and explicit confirmation |
| `repository.inspect` | `repo_search` | All roles; searches permitted source with file and result limits |
| `web.fetch` | `web_fetch` | All roles; public HTTP(S) text, readable HTML, bounded downloads |
| `web.search` | `web_search` | All roles; requires operator-configured `TAVILY_API_KEY` |
| `database.inspect` | `db_query`, `db_schema` | Verifier only; isolated test database, reader role, read-only default and server-side timeouts |
| `app.diagnostics` | `app_logs`, verifier `page_snapshot` | Builder/verifier, restricted to their configured app services |
| `app.edit` | `write`, `edit` | Builder only, within the app folder |
| `tests.edit` | `write`, `edit` | Verifier only, within its test folder |
| `sandbox.shell` | `bash` | Builder only, inside the development container |

For example, an agent can call `request_capabilities` with `{"capabilities":["repository.inspect","web.fetch"]}`. Unknown, forbidden, unavailable, and expired grants are rejected. Requests grant all requested capabilities or none. Grants last one hour and are recreated when a role session is opened.

The planner's repository search reads the app rather than harness state. Searches skip symlinks, hidden directory entries, installed packages, binary files, and oversized files. Public page fetching validates DNS and redirects, pins connections to validated addresses, and rejects private/reserved destinations and nonstandard ports. Web results are treated as untrusted reference material.

`.builder/tools.jsonl` records scoped capability decisions and tool start/completion/failure events. These events omit arguments and outputs; Pi's normal session transcripts still contain its tool interactions.

The builder's shell remains a coarse capability: it can run arbitrary commands and use the container's network, including its app database. The tool registry is not a network-egress firewall or a production multi-tenant sandbox. External connectors and connector OAuth remain deferred.

## Requests

Each agent step has its own request cap, and a repeated or refused tool call ends the step. A model request with no reply for 3 minutes (`STALL_SECONDS`) is cancelled and retried once. `DAILY_REQUEST_LIMIT` (default 50) limits the whole day. The count resets at midnight UTC. The default model is a free one, set in `src/config.ts` or with `MODEL_SPEC`, `MODEL_BUILDER` and `MODEL_VERIFIER`.

## Checking the harness

| Command | What it does | Model requests |
|---|---|---|
| `npm run eval:intent` | Shows the questions asked for five sample prompts | About one per prompt |
| `npm run eval:broken -- <project> <file> <text> <replacement> <D-id>` | Breaks a copy of a built app and confirms the tests catch it | None |

## Development

```bash
npm test
npm run typecheck
```

The tests use fake agents and make no model requests.
