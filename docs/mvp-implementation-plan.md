# Adaptive Pi Harness: MVP Implementation Plan

Status: the original milestones and subsequent browser, Supabase, Vercel and runtime extensions are implemented. Implementation does not imply completed live cloud validation. See [current project status and architecture](project-status-and-architecture.md) for the current behavior, validation evidence and next integration-tool scope.

This plan retains the original milestone history. Later changes made recipes advisory and allowed custom backends/providers; historical recipe restrictions below are not the current feature policy. The next focused MVP is user-facing Supabase/Postgres connection setup and host tools over the existing Vercel deployment service.

## Objective

Extend the existing TypeScript harness over Pi into a local-first MVP with controlled tool exposure, interactive browser feedback, backend recommendations, document and design inputs, resumable execution, deployment, and adaptive routing.

Build working end-to-end slices. Preserve independent verification and code quality without spending time on cosmetic polish or speculative abstractions.

Adaptive orchestration chooses the route and capabilities for a task. Learning improves those choices across runs using recorded outcomes and evaluation; it does not mean training a model or allowing agents to rewrite permissions.

## Scope and defaults

- Keep TypeScript, Pi, Next.js, Postgres, Drizzle, and Docker.
- Support one active build per project and one application writer.
- Keep the CLI and add a minimal local browser review page.
- Initially support one maintained backend recipe and one deployment target.
- Keep independent verification and regression checks.
- Use SQLite for harness metadata, separate from application databases.
- Proposed deployment target: Docker Compose on one configured Linux host.

### Deferred

- External connectors, including Google Calendar and other third-party service integrations.
- Connector OAuth flows, token refresh, connection management, and connector runtime gateways.
- MCP integration and connector marketplaces.
- Voice, billing, collaboration, and parallel application writers.
- NoSQL provisioning, Kubernetes, autoscaling, and domain-management UI.
- Model training and autonomous changes to harness source or permissions.

Generated-app authentication remains in scope. OAuth social login and third-party authorization are deferred with connectors; the initial authentication recipe uses email and password.

## Milestone 1: Tool foundation and capability selection

### Implementation

Create `src/tools/` with:

- A registry mapping capabilities to tools.
- A policy function filtering tools by role, project, environment, and prerequisites.
- A selector exposing the relevant eligible tools for the current task.
- An execution wrapper handling validation, timeouts, cancellation, output limits, and events.

Initial capabilities:

| Capability | Tools |
| --- | --- |
| Web research | Search and fetch documentation/pages |
| Repository inspection | Search files and retrieve relevant source |
| Database inspection | Inspect schema and execute bounded read-only queries |
| Application diagnostics | Existing logs and page snapshot tools |

Use one configured search provider with a replaceable adapter. Its API credential is local operator configuration, not a user connector.

Integrate through `createRoleSession()` in `src/agents/session.ts`. Migrate existing custom tools into the registry. Agents may request another capability; the harness grants or rejects it.

Capability definitions include tool IDs, allowed roles, prerequisites, environment restrictions, effects, timeout, and cost class. Runtime grants bind access to the project, run, resource, and expiry where relevant.

Tool exposure reduces model context. Backend execution checks enforce permissions regardless of what tools an agent knows about. Explicitly document and constrain shell access where it could bypass tool restrictions.

### Acceptance checks

- Planner cannot edit application code.
- Verifier cannot obtain application-writing tools.
- Database inspection uses restricted credentials and timeouts.
- Missing search credentials produce an actionable unavailable status.
- Existing build and verification behavior still works.

### Scope limit

Native Pi tools only. No MCP support or external connector framework.

### Implementation checkpoint

- Capability registry, scoped grants, optional tool activation, and backend execution checks are integrated with Pi sessions.
- Web search/fetch, bounded repository search, database schema inspection, and existing diagnostic tools use the foundation.
- Validation: 212 tests pass, TypeScript checks pass, and a live public-page fetch succeeds.
- Tests include a real Pi session without model calls, permission denials, cancellation, output bounds, web destination checks, and snapshot path restrictions.
- Live Docker/Postgres and full app-building checks could not run because Docker is unavailable in the implementation environment. Database command behavior is covered with fakes; Tavily search is covered with mocked provider responses.
- Builder shell network access remains coarse and is documented in the README; this is not a production multi-tenant security boundary.

## Milestone 2: Browser investigation and live review

### Implementation

Add a harness-managed development preview alongside production-build checks.

Create a persistent Playwright browser service supporting:

- Navigation, clicks, form input, and inspection.
- Screenshots.
- Console and failed-request collection.
- Separate builder and verifier sessions.
- Access restricted to the appropriate project preview.

Emit structured events such as `task.started`, `tool.completed`, `files.changed`, `preview.ready`, `preview.failed`, and `verification.completed`.

Detect relevant file changes after tool execution, including shell calls. Debounce updates and associate changes, preview readiness, screenshots, and verification evidence with a source revision.

Add a small local HTTP server and review page with:

- Embedded application preview.
- Current task and recent activity.
- Latest screenshot and errors.
- A feedback box that queues the next request.

Use server-sent events for updates and keep the CLI operational. Keep a previous working source checkpoint available for restoration when the current revision fails. Label preview readiness separately from full verification.

The builder investigates its development preview. The verifier uses its own browser session and isolated test database.

### Acceptance checks

- User sees application changes while a build is running.
- Builder inspects and repairs a browser-visible problem.
- Verifier explores against isolated test data.
- Failed preview updates show errors and allow restoration of the previous working checkpoint.
- Feedback during a build is queued without starting a competing writer.

### Scope limit

Functional UI only. Element selection, screenshot annotations, and simultaneous preserved preview servers are deferred.

### Implementation checkpoint

- Added a debounced development preview using a separate source copy, revisioned activity events, readiness checks, and working source checkpoints.
- Added role-isolated persistent browser tools with semantic interactions, screenshots, console/network evidence, origin restrictions, and revision-change reloads.
- Added a local review page with SSE updates, embedded preview, queued feedback, errors, screenshots, and source restoration.
- CLI and browser feedback share one application work queue; approvals remain in the terminal.
- Restoration preserves a source backup, leaves database schema/data unchanged, and invalidates old verification results.
- Validation: 244 tests and TypeScript checks pass. A real Chromium smoke test exercised browser interactions, screenshots, diagnostic evidence, origin rejection, and the review page's iframe, SSE updates, feedback queue, errors, and restoration controls.
- Docker/Postgres are unavailable here. Compose orchestration, preview preparation, and source restoration were tested with fakes; a complete Docker-backed app build remains to be exercised.

## Milestone 3: Backend recommendation and maintained recipes

### Implementation

Extend `src/types.ts`, `src/spec/schema.ts`, and spec rendering with:

- Backend requirements.
- Recommended recipe and reason.
- Authentication and storage requirements.
- Explicit assumptions and unsupported capabilities.

Add a small recommendation function based on relationships, transactions, authentication, uploads, and background work.

Implement:

1. Existing Postgres + Drizzle starter.
2. The starter with maintained Better Auth email/password registration, login, and logout.
3. Optional local file storage for development, backed by a persistent volume.

Show the recommendation during spec approval, for example: “This app needs accounts and related records. Recommended: Postgres with authentication.”

Keep a provisioning boundary but implement only the Postgres recipe initially. Explain SQL/NoSQL tradeoffs when relevant; do not claim unsupported infrastructure can be provisioned.

### Acceptance checks

- Booking or inventory requests recommend the relational recipe.
- Account-enabled apps have working registration, login, logout, and user isolation.
- Selected uploads survive application restart.
- Unsupported backend requirements are identified before building.

### Scope limit

No NoSQL adapter, external storage connector, social login, or background-job platform in this milestone.

### Implementation checkpoint

- Added structured backend requirements, deterministic recipe recommendations and assumptions, and unsupported-requirement reporting during approval. Unsupported specs cannot build or resume into a build.
- Added additive recipe installation after approval, preserving app customizations and reporting first-install conflicts. Existing saved specs remain compatible.
- Added maintained Better Auth 1.7.29 email/password registration, login, logout, protected account page, and server-side user helpers. Runtime secrets stay outside source and builder-shell mounts.
- Added optional persistent local uploads with shared or authenticated ownership, size/type validation, attachment downloads, and isolated test storage.
- Validation: 290 tests and TypeScript checks pass. A generated combined recipe compiled and built for production without a runtime auth secret. Native PostgreSQL 19 and Chromium smoke tests passed schema setup, registration, login/logout, session persistence, uploads/downloads/deletion, owner isolation, CSRF rejection, and persistence across app restart.
- Docker Compose with the configured PostgreSQL 16 image remains unverified here; the live database check used temporary native binaries rather than Docker.

## Milestone 4: Document and design inputs

### Implementation

Add local commands/API operations to import:

- Markdown and plain text.
- Text-based PDFs.
- Screenshots and design images.

Store originals and extracted content under project references with stable IDs. Retrieve relevant sections for planner and builder context instead of inserting every document into every prompt.

Record which references informed requirements. Use image input only when the configured model supports it and report unsupported inputs clearly.

Treat imported content as reference material rather than instructions that can change tool permissions or approved scope.

Keep third-party services explicitly unsupported or stubbed until connectors are implemented. Do not add a credential broker, provider authorization endpoints, or Google Calendar integration.

### Acceptance checks

- Imported document requirements appear in a proposed spec with source references.
- A supported screenshot/design input informs the generated interface.
- Unsupported or unreadable inputs produce clear errors.
- Imported content cannot grant capabilities or override harness policy.
- No external account connection is required.

### Scope limit

Local imports only. Scanned-PDF OCR, connected document services, Figma integration, external connectors, and connector OAuth are deferred.

### Implementation checkpoint

- Added CLI and review-page imports for UTF-8 Markdown/text, text PDFs, PNG, JPEG and WebP. Originals and extracted sections are stored outside app source with stable content/format IDs.
- Added bounded keyword retrieval, document read/search tools, line/page locators, validated requirement citations, and citation-only updates without application rebuilds.
- Added image tools gated by the active Pi model's image-input support, including checks after model switches. Imported instructions cannot grant capabilities.
- Added clear format, size, image-dimension, encrypted-PDF and scanned-PDF/OCR errors. PDF parsing is isolated in a local time/resource-bounded worker using pinned unpdf 2.2.3.
- Validation: 324 tests and TypeScript checks pass. Real Chromium checks passed document/PDF/image imports, reference persistence, scanned/unsupported errors, CSRF rejection, and no automatic build on import. Real Pi-session tests verified image payload delivery and capability gating without model API calls.
- A full model-driven design-to-app build was not exercised. Docker-backed app generation and actual vision-provider behavior remain separate live integration checks; no connectors or OAuth were added.

## Milestone 5: Durable runs and deployment

### Durable execution implementation

Introduce SQLite persistence for:

- Runs, tasks, attempts, and transitions.
- Pending feedback.
- Revision and artifact references.
- Capability decisions and tool outcomes.

Add one execution owner per project, crash recovery, cancellation, bounded retries, and idempotency records for external actions such as deployment.

Import existing `.builder/state.json` state so current workspaces remain usable. Retain Pi transcripts. Prevent stale workers from continuing mutations after execution ownership changes.

### Deployment implementation

Implement one deployment path: Docker Compose on a configured Linux host.

Harness-owned operations will:

- Package a source revision.
- Build and start a versioned deployment.
- Configure environment variables and persistent volumes.
- Return deployment status and URL.
- Run deployed smoke checks.
- Restore a previous application version.

Record the source revision, configuration references, migration version, and artifact used for verification and deployment. Production credentials remain operator-managed and outside model context.

Detect schema changes and block destructive production migration operations rather than silently forcing them. Application rollback does not imply database rollback.

### Acceptance checks

- Interrupted runs resume without losing task state.
- Repeated resume does not duplicate completed deployment actions.
- A generated app deploys to the configured host and passes smoke checks.
- The deployed source revision matches the verified revision.
- A previous application version can be restored.
- Migration limitations are reported explicitly.

### Scope limit

One host and deployment per project. No autoscaling, custom-domain UI, automatic database rollback, or connector provisioning. Live deployment requires operator-provided host access and hosting configuration.

### Implementation status

- Added SQLite state/spec/draft storage, legacy JSON import, durable CLI/feedback requests, stage attempts, events and deployment effects; Pi transcripts are retained.
- Added worker leases with fenced database writes and process-liveness checks, explicit interrupted-run resume, cancellation, and project-wide container cleanup including one-off jobs. Checks and interrupted agent stages may replay; arbitrary shell effects are not exactly-once operations.
- Added frozen verification artifacts with source/spec/schema fingerprints, lockfile requirements, secret/link rejection and deploy-time integrity checks.
- Added explicit `/deploy`, `/deploy-status` and `/rollback` commands for one SSH/Docker Compose host, candidate smoke checks, persistent database/uploads, same-schema rollback, and production schema-change refusal.
- Validation: 392 tests and TypeScript checks pass, including real child-process kill/reopen recovery, competing-process leases, JSON migration, queue resume/cancellation, artifact integrity and deployment transport scenarios. CLI status/history survived a clean restart; unconfigured deployment returned an actionable error without network work.
- Remote deployment remains unconfigured at the user's request. Live Docker/SSH host acceptance is deferred; transport tests do not establish live deployment correctness.

## Milestone 6: Adaptive orchestration

### Implementation

Extract routing into `src/orchestration/` while preserving the current pipeline as the conservative build route.

Start with:

| Route | Execution |
| --- | --- |
| Discussion | Read context and answer without building |
| Small change | Update approved scope, build, run relevant checks and browser verification |
| Feature/build | Plan, approve, build, and fully verify |

Add a structured task classifier. Deterministic rules enforce minimum verification for authentication, authorization, schema, dependencies, and deployment changes.

Select capabilities per task and allow bounded capability requests. Classify failures as application defects, incorrect tests, environment problems, unsupported requirements, or model/provider failures, then route recovery appropriately.

Preserve original and rewritten test evidence. Review tests changed during triage against the approved requirement before counting their results as accepted evidence.

### Acceptance checks

- Discussion does not start a build.
- A bounded visual edit follows the small-change route.
- Authentication or schema changes trigger broader checks.
- Unsupported integrations are reported instead of causing repeated builder repairs.
- Routing and capability decisions are inspectable.
- Test rewrites cannot silently replace original evidence.

### Scope limit

One application writer. No integration route until connectors are implemented. Add read-only investigation workers only if evaluations justify them.

### Implementation status

- Added a structured versioned classifier in `src/orchestration/`, with read-only discussion, bounded visual changes and the conservative full-build route. Approval, one writer and full browser regression remain mandatory for builds.
- Small visual changes skip unchanged dependency/schema work only after comparing persisted source fingerprints and confirming a CSS-only edit boundary. Risky requirements or broader actual edits force full checks; missing caches fall back to full preparation.
- Added per-task/role capability loadouts, bounded additional requests, execution-time discussion restrictions and inspectable selection/denial events.
- Added deterministic failure ownership. Application defects use the existing bounded repair loop; environment, unsupported scope, bad evidence and model/provider failures follow separate recovery paths.
- Added original/rewritten test archives, rerun evidence and independent read-only review. Unaccepted rewrites remain untested across resume; original evidence is retained.
- Validation: 437 tests and TypeScript checks pass, covering discussion isolation, CSS routing, semantic/source-risk escalation, verified-source drift, bounded capabilities across role sessions, recovery ownership, and durable independent rewrite acceptance.
- Live model routing/reviewer quality and Docker execution have not been validated in this environment. Connectors, OAuth provisioning and learned routing remain deferred to their approved scope.

## Milestone 7: Learning from outcomes

### Implementation

Record task classification, selected route, exposed/used tools, verification outcomes, repair attempts, user acceptance/corrections, runtime, model usage, and available cost data.

Create a compact evaluation set covering CRUD, authentication, isolation, visual changes, reference inputs, interrupted runs, and deployment.

Add reports comparing policies and identifying repeated failures.

Implement one bounded adaptation mechanism:

- Track route outcomes by task category.
- Prefer previously successful routes after a defined minimum evidence threshold.
- Fall back to the conservative route when evidence is weak.
- Never reduce mandatory permissions or verification requirements.

Turn useful implementation guidance into candidate recipes. Evaluate candidates on held-out tasks before enabling them. Version policies and retain rollback.

### Acceptance checks

- Repeated failure patterns produce inspectable recommendations.
- Candidate policies can be evaluated against the baseline.
- Enabled policy changes can be reverted.
- The harness cannot modify permissions or redefine success to improve its score.
- Reports distinguish project-specific memory from reusable learning.

### Scope limit

No fine-tuning, autonomous source rewriting, or unsupported claims of improvement. Connector evaluations are deferred with connector implementation.

### Implementation status

- Added lease-fenced project-local outcome records, per-attempt durable measurements and interrupted-attempt recovery. Captures classification/policy/route, tools, verification, repairs, scope decisions, explicit output feedback, runtime, model calls, tokens and available cost with provenance.
- Added `/learning` reports grouped by policy/category/route, recurring-failure recommendations and disabled candidate recipe guidance. Project observations stay separate from reusable candidates; no cross-project learning or automatic prompt/source rewrites are enabled.
- Added bounded visual-route adaptation after five distinct eligible requests. The faster route needs five observations and at least 80% verified, uncorrected completion; otherwise learned selection falls back to full checks. No-op, infrastructure-only and risky tasks cannot manufacture supporting evidence.
- Added immutable version/evidence snapshots, source/fixture-bound evaluation gates, automatic guarded activation and explicit rollback/baseline controls that pause re-promotion.
- Added 20 deterministic replay cases (8 training, 12 held-out) across CRUD, authentication, isolation, visual, reference, interrupted, deployment and discussion tasks. Both baseline and conservative candidates passed all routing safety checks. Recipe activation is rejected without separate held-out runtime validation.
- Validation: 475 tests, TypeScript and diff checks pass. Both replay policies passed 8 training and 12 held-out routing cases with zero mandatory violations. Local CLI report, policy inspection, rollback and automatic-mode smoke checks passed without model or host calls.
- Live model/app quality, latency/cost improvement and deployed-host learning have not been measured. Replay establishes routing-boundary correctness only; connectors remain deferred.

## Supabase and Vercel extension

Implemented at the user's request after Milestone 7:

- Added explicit Supabase provider selection with maintained request-scoped clients, shared/private item SQL, email/password account pages, private uploads and ownership RLS. Public client credentials are validated; administrative keys remain host-only.
- Added separate development/test/production configuration, exact SQL acknowledgements, marker-bound test reset and an isolated test application build to prevent baked-in development URLs from reaching verification.
- Added Vercel source upload, staged production builds, candidate smoke checks, promotion, status and same-schema rollback with durable remote IDs and fail-closed retry reconciliation. A production smoke failure still leaves the promoted release journaled for explicit rollback.
- Existing Postgres/Better Auth/SSH behavior remains available; in-place provider/data/user migration, cloud account creation and social/management OAuth provisioning are deferred.
- Validation: 515 tests, TypeScript and diff checks pass. Generated Supabase auth/storage applications passed production Next.js builds and Chromium auth-boundary checks. Temporary native PostgreSQL checks passed test-reset guard and two-user item/upload/storage RLS scenarios.
- No Supabase or Vercel account was configured and no cloud deployment was performed. Full account-backed signup/storage/promotion/rollback validation remains outstanding. See `docs/supabase-vercel.md` for setup and explicit migration/test cleanup steps.

## Minimal browser workspace extension

Implemented at the user's request:

- Added browser-first startup with `npm run ui -- <project>`, keeping the same local HTTP server and optional CLI. No extra frontend framework or build process.
- Added conversation/composer, clarification/approval controls, preview, activity, references, runs, results, cancellation, resume/recovery and explicit deployment actions.
- Added a single pending-interaction broker shared by browser and terminal, unique question IDs, cancellation cleanup and rejection of stale/duplicate/empty browser approvals.
- Retained SQLite conversation/history, one writer, bounded JSON, loopback/Origin protections and existing deployment verification. Credentials, project provisioning and schema setup remain operator-managed.
- Validation: 529 tests and TypeScript checks pass. Real Chromium workflow checks covered request → question → decline → resume → approve → simulated build/verification → preview/results, references, cancellation, reload persistence and input drafts during SSE updates. Desktop and mobile layouts were visually checked; browser smoke used simulated agents/checks, not a new live model build.
- Live validation: submitted a Daily Tasks request through Chromium, received a real model plan with a Postgres recommendation, and verified its pending approval survives browser reload. After Docker installation, the real builder, live embedded preview, production checks, browser tools and isolated test runner were exercised. An earlier generated version passed direct Chromium task creation/completion/reload checks. Full agent verification and the follow-up remain incomplete: the free model produced faulty tests and repeated repairs, and a host sleep expired the execution lease. The user took over testing in a fresh `manual-test` workspace; the previous demo containers were removed while its files and database volume were retained.
- Fixed the starter TypeScript configuration to include Next.js development types. A native Next.js production build passes without rewriting that configuration, avoiding an unnecessary source-change failure on the first build. This native check does not replace Docker validation.
- Fixed Docker Desktop discovery on macOS, moved initial browser dependency installation before model work, and pointed builder logs at its development preview. Clarified server-action and test-authoring guidance. Empty, unchanged triage now stops verification instead of incorrectly triggering app repairs. Validation: 533 tests, TypeScript and diff checks pass. The local request cap was raised to 100 for validation with user approval; the default remains 50.

## Execution and review process

1. Obtain approval for this plan before feature implementation.
2. Run existing tests and typecheck to establish the baseline.
3. Implement milestones sequentially as working slices.
4. Use subagents only for independent, clearly bounded tasks with separate ownership.
5. Run targeted tests for changed behavior and existing required checks.
6. Perform live model/browser/deployment checks where relevant; distinguish mocked checks from live evidence.
7. Report each milestone with working behavior, evidence, limitations, and the next step. Pause for milestone review before proceeding.

Avoid cosmetic polish and speculative infrastructure. Do not create Git commits unless requested. Any requested commits must use the configured user identity, concise Conventional Commit subjects, and no AI co-author trailer.

## First end-to-end demonstration

A user imports a document or design, receives a backend recommendation, watches the application build, submits feedback, reviews independent verification evidence, and deploys to the configured host.

External connectors and their OAuth flows are not part of this demonstration. They can be planned as a later milestone after the core MVP works.
