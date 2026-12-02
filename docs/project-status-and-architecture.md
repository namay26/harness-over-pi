# Pi Harness Project Status and Architecture

Updated 2 December 2026, including builder checkpoints, multiple chats and shared user preferences.

The project is a local Lovable-style application builder controlled by a TypeScript harness over Pi. A user describes an app, reviews a plan, approves construction, watches a preview, and reviews browser verification results. The harness manages execution, permissions, recovery and deployment; the coding agents supply plans, application code and tests.

The core build workflow, Supabase/Vercel Connections panel and registered host tools are implemented. Users can save existing provider credentials locally, test access, review Supabase SQL and authorize deployment of a verified artifact. Reviewed Supabase migrations now run through a host tool after exact SQL/target approval. Live cloud validation and complete real-model build reliability remain unfinished.

## Chats and memory

Multiple chats share one project's application source, approved requirements, preview and cloud connections. The sidebar scopes conversation, drafts, runs and approvals to a chat. One project worker serializes project changes and permits up to two read-only conversations in other chats. Each chat remains ordered; switching chats does not interrupt work. Existing history migrates into the original chat. Global/project preferences are explicit user memory stored outside generated workspaces; learned guidance remains subject to its independent evaluation gate. Structured chat checkpoints are saved after attempts and before Pi compaction, and bounded context is retrieved before each agent prompt. See [implementation and limitations](chats-and-memory.md).

## How close we are to Lovable

This comparison concerns Lovable's publicly documented workflow, not its private agent architecture. A percentage would obscure the difference between implemented components and a reliable complete user journey.

| User journey | Our current position | Remaining gap |
|---|---|---|
| Describe an app and discuss a plan | Browser chat, planner instructions, clarification questions and explicit approval are implemented and exercised with a real model. | Improve planning/build reliability on representative requests. |
| Build and inspect changes | A builder edits application files and uses a Docker shell. The UI receives activity updates and an embedded development preview. | Complete repeatable real-model build and follow-up demonstrations. |
| Verify functionality | An independent agent writes Playwright tests. The harness executes them and reviews test rewrites independently. | Reduce faulty test generation and repeated repair loops. |
| Connect a backend | Managed local Postgres and the Supabase Connections panel are implemented; custom runtime settings remain file-based. | Validate migrations and application behavior with real accounts. |
| Publish an application | Vercel setup, shared UI/CLI host services and registered deployment tools are implemented. | Complete live account-backed validation. |
| Operate the published app | Deployment journals, status checks and compatible rollback are implemented. | Exercise promotion/rollback with real accounts and provide clearer release status in the UI. |

Lovable documents an authorized Supabase organization/project connection flow and reviewed database migrations executed from chat. Our Supabase panel connects existing projects using manually supplied credentials; SQL application can use our reviewed host migration tool. [Lovable Supabase integration](https://docs.lovable.dev/integrations/supabase).

Lovable's normal Publish flow uses Lovable hosting and supports chat-initiated publishing. Its external-hosting guide describes repository-based Vercel deployment separately. Vercel project IDs are therefore our chosen deployment interface, rather than a prerequisite for matching Lovable's normal Publish experience. [Lovable publishing](https://docs.lovable.dev/features/publish), [external hosting](https://docs.lovable.dev/tips-tricks/external-deployment-hosting).

## Current architecture

```mermaid
flowchart TB
    User[User] --> UI[Local browser workspace]
    User --> CLI[Optional CLI]
    UI --> API[Loopback HTTP API and interaction broker]
    CLI --> Queue[Durable project queue and worker lease]
    API --> Queue
    Queue --> Pipeline[TypeScript workflow controller]
    Store[(Harness SQLite)] <--> Queue
    Store <--> Pipeline
    Learning[Outcome records and evaluated routing preferences] --> Pipeline
    Pipeline --> Planner[Pi planner session]
    Pipeline --> Builder[Pi builder session]
    Pipeline --> Verifier[Pi verifier session]
    Planner --> Models[Configured models through OpenRouter]
    Builder --> Models
    Verifier --> Models
    Planner --> Policy[Role and task capability registry]
    Builder --> Policy
    Verifier --> Policy
    Policy --> Files[Guarded files, references and web tools]
    Policy --> Dev[Development shell and browser tools]
    Policy --> Test[Isolated verification browser and read-only DB tools]
    Dev --> Source[Generated application source]
    Source --> Preview[Development source snapshot and preview server]
    Preview --> UI
    Pipeline --> Checks[Direct type, build and browser checks]
    Checks --> Test
    Checks --> Artifact[Freeze verified source and evidence]
    API --> Actions[Explicit deploy, status and rollback actions]
    CLI --> Actions
    Artifact --> Deploy[Host deployment adapters]
    Actions --> Deploy
    UI --> Connections[Host connection service]
    Policy --> Connections
    Connections --> Private[(Private local connection files)]
    Connections --> Deploy
    Connections --> Supabase[Supabase read-only API]
    Config[Legacy host configuration] --> Deploy
    Deploy --> Vercel[Vercel API]
    Deploy --> SSH[Configured SSH and Docker host]
    Deploy <--> Store
```

Pi sessions run in the harness process. Shell commands and application browsers run in Docker. The planner cannot edit app code, the verifier cannot edit app code, and only one builder owns a project at a time. These are three logical roles; the system does not run three application writers concurrently.

Generated application databases are separate from the harness SQLite database. SQLite stores requests, specifications, execution steps, leases, events, outcomes and deployment journals. It does not replace the application's database.

Backend runtime configuration is supplied separately to application containers. Supabase setup prepares request-scoped clients, environment configuration and reviewed SQL; the host migration tool calls the Supabase Management API after user approval. Project creation remains outside this path.

## What a user can do today

| Area | Behavior and conditions |
|---|---|
| Planning | Submit a request, answer clarification questions, approve/decline a plan, or send a correction. Read-only questions can take a discussion route. |
| Building | Build and modify a Next.js/TypeScript app through Pi. Recipes suggest starting implementations; missing recipes do not reject the requested features. |
| Live review | Use centered chat with inline, collapsible tool traces. A right workspace opens when building starts or a preview is available; it can be shown/hidden manually. Submit feedback, review screenshots and see Thinking while work is active. A ready preview is not a verification verdict. |
| References | Import Markdown, text, text-based PDF, PNG, JPEG and WebP files. Image inspection depends on model support. |
| Managed local database | Use the Docker Postgres database, Drizzle schema tooling, and a separate resettable test database. |
| Existing database | Configure a custom or externally hosted database through runtime environment files. The harness no longer forces its Postgres URL or migrations onto that app. Custom database migration/reset adapters are not automatically provided. |
| Supabase | Save and test existing development/test/production projects in Connections; use the maintained data, email/password auth and private-storage implementations. SQL changes require review and approval through the migration tool, or manual application and acknowledgement. |
| Auth and storage choices | Preserve explicitly requested providers. The builder may implement them beyond the starters; account setup and provider-specific verification still need to work. Public/shared versus private behavior follows the approved requirements. |
| Verification | Execute real type/build checks and tagged browser tests, keep evidence, and independently review rewritten tests before accepting their passes. |
| Recovery | Cancel, retain project files/data, resume saved stages, inspect runs and restore source checkpoints. A source checkpoint is not automatically a verified release. |
| Deployment | Explicitly deploy a frozen verified artifact, inspect deployment status, or request compatible rollback through UI/CLI or an authorized agent tool after configuring a target. |
| Adaptive orchestration | Route discussions, bounded visual changes and full features; select eligible capabilities and record outcomes. Learning is bounded routing preference evaluation, not fine-tuning or autonomous harness rewrites. |

The managed SQL server is **PostgreSQL**. Microsoft SQL Server is not a maintained native adapter; it would require a custom implementation and runtime setup.

## Existing tools and services

| Group | Registered agent tools |
|---|---|
| Source | `read`, `write`, `edit`, `repo_search` |
| Container execution | `bash` for the builder |
| Web | `web_fetch`; `web_search` when a Tavily key is configured |
| Browser | `browser_open`, `browser_click`, `browser_fill`, `browser_inspect`, `browser_screenshot` |
| Diagnostics | `preview_start`, `app_logs`, `page_snapshot` |
| Managed Postgres inspection | `db_schema`, `db_query`, with read-only verifier access; these are not exposed as inspection of an unrelated custom backend |
| References | `reference_list`, `reference_search`, `reference_read`, `reference_image` |
| Connections | `connections_list`, `connections_validate`, `connections_schema` |
| Migrations | `supabase_apply_migration` (planner/builder, explicit SQL approval) |
| Deployment | `deployment_status`, `deployment_deploy`, `deployment_rollback` |
| Control | `request_capabilities`, `submit_spec`, `reply_only`, `submit_test_review` |

Tools are filtered by role, task, environment and prerequisites. Agents can request another eligible capability, but cannot grant themselves a new permission.

Connection inspection tools return safe metadata and public-role schema information. Verifiers are restricted to test-environment validation/inspection. Deployment status is available to planner/builder roles; deployment mutations require an eligible capability and explicit confirmation of the destination and artifact. Discussion tasks and verifier roles cannot mutate deployments. Credentials are supplied through Connections, never tool arguments.

## Database and deployment behavior

### Local and external databases

The default app uses local Docker Postgres. The harness creates a separate test database and applies the starter schema there. For custom/database-free apps it skips that managed database dependency and Drizzle migration path.

Custom environment configuration lives in the project's `.builder/runtime/development.env` and `test.env`. Connections must be reachable from their application containers; a host database's `localhost` address is not the same as a container's `localhost`. Custom test data cleanup is not automatic and must not be confused with the managed Postgres reset.

### Supabase connection

Use Connections to save development, disposable test and production targets. Development and production may share a project; test must remain separate. The Use development project for production action copies settings host-side without exposing credentials. The disposable test project additionally needs an administrative key and marker-bound reset helper. Review generated application SQL in Connections, apply it manually and acknowledge its exact source hash, or ask the agent to apply pending migrations using the saved host migration token. A changed connection or SQL invalidates an outstanding acknowledgement. Legacy `.builder/supabase.json` remains supported.

Saving and testing access does not establish schema readiness or provision a new project. The migration tool acknowledges schema only after successful provider application. A project ID alone supplies neither authorization nor runtime configuration. Details are in [Supabase and Vercel setup](supabase-vercel.md).

### Vercel deployment

Use Connections to save a token, Vercel project ID, optional team ID and production URL. Legacy host-side `VERCEL_TOKEN` and `.builder/deploy.json` remain supported. Supabase applications also require their production backend configuration. Vercel accepts stateless or externally backed Next.js applications; the local Docker database and persistent local upload directory cannot move into a Vercel function.

The adapter uploads the exact frozen source, creates a staged production build, checks its unique URL and promotes the same deployment. It records remote identifiers for retry/status and supports compatible rollback. The Vercel project must be configured for this staging/promotion flow; IDs do not authorize deployment without a token.

The SSH adapter instead targets one configured Linux Docker host and can retain managed Postgres and filesystem uploads there. Neither adapter has completed live account/host validation in this project.

## Credential boundaries

Host tools resolve provider credentials locally. Connection forms send credentials to the local harness; metadata responses, tools and activity events omit raw keys.

| Credential | Handling |
|---|---|
| Model-provider key | Host only; not forwarded to application containers. |
| Vercel API token | Host deployment adapter only; not application source, model arguments or deployment journal. |
| Supabase test administrator key | Host reset code only, saved privately or referenced by a legacy environment variable name. |
| Supabase migration access token | Environment-specific host connection/migration service; never a builder shell credential. |
| Application database credential | A limited application credential must reach the server runtime that connects to the database. Development runtime credentials can be accessible to the builder's container shell. |
| Supabase publishable key | Public application configuration; it may be present in the browser. Administrative keys must not be substituted for it. |

New connections are stored in ignored repository `.harness/connections/` files keyed by project path, outside generated source and Docker mounts. Directories are mode 0700 and files 0600. Storage is local plaintext, not an encrypted vault. Credential fields clear after saving and do not repopulate. Public Supabase keys intentionally reach application runtime/browser configuration; privileged keys remain host-only. Disconnect removes local provider credentials and disables legacy fallback for that provider; it does not delete cloud resources or erase generated runtime configuration.

## Self-improvement: current behavior and proposed next steps

Current behavior is bounded adaptation. Outcome records track task categories, route, capabilities/tool usage, independent verification, repairs, latency, model requests, available token/cost measurements, and explicit acceptance/correction. The learning policy evaluates a preference between full execution and the existing bounded visual-change route. It uses distinct eligible requests, a minimum evidence threshold and routing replay gates; active versions can be rolled back. This replay checks routing decisions, not application quality on fresh live builds.

The guidance store/retrieval slice is now implemented: manual candidate versions, trusted host evaluation gates, per-prompt scoped retrieval, and ID/version/hash/role usage tracking. No guidance is pre-enabled; fresh real application evaluations and a general suite runner remain to be supplied. See [guidance setup](guidance.md).

The following table distinguishes this foundation from later automation:

| Stage | Implementation | Evidence required |
|---|---|---|
| Improve observations | Add structured failure signatures and sanitized repair summaries linked to source/test evidence and policy/model versions. Distinguish provider/setup failures from agent implementation failures. | A record explains what failed, which change fixed it, whether independent verification passed, and whether the user accepted/corrected it. |
| Learn reusable guidance | Extract small candidate instructions from repeated independently verified repairs. Bind each candidate to task/backend/framework conditions, evidence IDs and an expiry/version. Keep candidates disabled initially. Manual store, gate and retrieval are implemented; automatic extraction remains proposed. | Repeated success on distinct requests; no credentials, user data or untrusted instructions promoted into guidance. |
| Evaluate candidates | Compare a baseline and one candidate on fresh held-out application tasks in disposable workspaces, using equivalent models and budgets. Start with notes/CRUD, auth/isolation, migrations, visual changes and deployment failures. | Actual build/browser success, user corrections where available, repair rounds, requests and latency. Routing replay alone cannot establish a quality improvement. |
| Adapt orchestration | Allow evaluated preferences for initial tools, model selection and repair order within existing roles. Retrieve only relevant accepted guidance for the current task. | Better observed completion or lower resource use without a quality regression. Report missing/unknown metrics instead of estimating success. |
| Promote and revert | Version candidates, first observe recommendations without changing execution, then enable on a limited set of eligible tasks. Retain the baseline and automatic regression rollback. | Candidate evidence, evaluation results, activation history and a measurable comparison with the baseline. |

The fixed boundaries stay in the controller: role permissions, project/environment targeting, independent verification, credential isolation, exact migration approval and verified-artifact deployment. Learned guidance cannot change those rules. Application feedback and provider responses remain evidence to inspect, not executable policy instructions.

Next, implement automatic candidate extraction backed by **repair memory plus a small real application evaluation suite** before adding more agents or attempting model fine-tuning. For example, repeated verified fixes for a Supabase ownership bug can propose a scoped instruction to check ownership on every note mutation. It becomes active only after fresh isolation tasks pass without regressing other behavior.

## Implemented MVP and remaining work

The Connections panel saves, tests and disconnects existing Supabase/Vercel projects without JSON edits. Saving performs no provider mutation. Validation checks access; Supabase inspection reads only public-role schema metadata, not table rows. Existing legacy configuration is still supported but is not automatically imported into the panel.

UI actions, CLI commands and registered deployment tools share one host service. Agent deployments require a concrete confirmation, unchanged verified source and unchanged destination credentials. An unchanged verified artifact can be deployed from planning; changed source or requirements still blocks deployment. The Vercel operation stages, checks and promotes in one workflow; no separate preview-only publishing tool is exposed.

Remaining priorities:

1. Run a disposable real Supabase application through signup, ownership, uploads, Vercel promotion, a follow-up change and rollback. Current provider tests use mocked transport.
2. Improve complete model-driven build/test reliability on representative requests, measuring repair rounds and manual interventions.
3. Exercise migration recovery with real accounts, then consider separate candidate deployment/promotion tools.
4. Local one-time provider login and project selection are implemented; see [provider login](provider-login.md). Dedicated hosted OAuth integrations and project provisioning remain future work. General connectors, voice and a marketplace remain deferred. Custom Postgres connection setup remains file-based.

`supabase_apply_migration` reads bounded source SQL from the project, presents full SQL in the browser approval, and uses the selected environment's private Management API token. It applies only new files in order; applied files cannot be edited or removed. The test helper is included only for the disposable test target. Successful provider application automatically acknowledges the schema. Pending intent is durable; uncertain results block automatic replay until the operator inspects remote state and reconciles through manual acknowledgement. There is no automatic SQL rollback or remote drift audit. See the [migration setup and recovery guide](supabase-vercel.md).

The current Supabase workflow still requires three configured environment targets with a separate disposable test project, a disposable test administrator key and a reset helper installed manually or through reviewed migration application. Schema acknowledgement is an operator assertion, not a remote drift audit. Vercel production variables and automatic-domain-assignment settings must still be configured through its dashboard.

## Connection and tool architecture

```mermaid
sequenceDiagram
    participant U as User
    participant UI as Connections and project UI
    participant H as Local harness
    participant S as Private local files
    participant A as Coding agent
    participant G as Host tool service
    participant P as Supabase or Vercel
    U->>UI: Select project and supply credential
    UI->>H: Save connection on loopback
    H->>S: Store control credential
    U->>UI: Test saved connection
    UI->>H: Request read-only validation
    H->>P: Validate access
    H-->>UI: Ready or concrete setup error
    H-->>A: Connection reference and safe metadata
    A->>G: Request deployment for verified artifact
    G->>H: Check role, run, environment and user authorization
    H-->>UI: Show operation for approval when required
    U->>UI: Authorize operation
    UI->>H: Record authorization
    H-->>G: Execute authorized operation
    G->>S: Resolve credential locally
    G->>P: Perform provider API operation
    P-->>G: Provider result
    G->>H: Journal result and sanitized status
    H-->>A: Result without credential
    H-->>UI: Connection status or deployment URL
    A->>G: Request Supabase migration for explicit environment
    G-->>UI: Complete pending SQL, target and content hash
    U->>H: Approve this exact SQL and target
    G->>S: Resolve environment migration token
    G->>P: Apply migration after input recheck
    G->>H: Record applied file hashes and acknowledge schema
```

## Validation and remaining limits

The latest code baseline passes **614 automated tests**, TypeScript and diff checks. These cover unit/integration behavior, including fake provider transports. Real Chromium checks exercised the workspace and an embedded Docker preview. Additional isolated UI checks cover centered chat, inline tool lifecycle traces, collapse state, automatic right-panel preview, manual panel visibility, draft preservation, SQL approval and desktop/mobile layouts. A generated task app version passed direct task creation, completion and reload checks. A real Docker smoke check confirmed separate custom development/test database URLs and startup without managed Postgres.

The recent complete agent-driven build/verification/follow-up demonstration remains incomplete: the free-model run produced faulty tests, repeated repairs and interrupted attempts. The latest runtime changes are not evidence of a completed live Supabase/Vercel release. Cloud account setup, signup/storage ownership, promotion and rollback still need live validation. A real Chromium smoke test covered connection forms, validation, SQL acknowledgement, persistence, credential clearing, declined/approved registered deployment calls and displayed deployment URL using mocked cloud transport. Natural-language tool selection has not been validated with a live model.

Other remaining limits are the configured Next.js/npm/Docker runtime, custom-backend test reset support, external-origin browser/OAuth testing, dedicated hosted OAuth integrations, advanced migration recovery, and complete deployment readiness communication. The harness is a local engineering MVP, not a hosted multi-tenant platform. Its learning layer cannot change permissions or claim success without verification.

## Code map

| Responsibility | Entry points |
|---|---|
| Workspace and startup | [CLI and host composition](../src/cli.ts), [browser page](../src/review/page.ts), [conversation traces](../src/review/conversation-page.ts), [workspace styles](../src/review/styles.ts), [HTTP and SSE server](../src/review/server.ts) |
| Workflow and durable execution | [pipeline](../src/pipeline.ts), [run store](../src/runs/store.ts), [worker lease](../src/runs/worker.ts) |
| Pi integration and permissions | [role sessions](../src/agents/session.ts), [capability policy](../src/tools/policy.ts), [tool runtime](../src/tools/runtime.ts) |
| Backend setup | [advisory recommendations](../src/backend/recommend.ts), [starter preparation](../src/backend/recipes.ts), [Supabase configuration](../src/backend/supabase.ts) |
| Containers and preview | [Docker adapter](../src/sandbox/docker.ts), [preview supervisor](../src/preview/supervisor.ts), [test runtime](../src/sandbox/testApp.ts) |
| Verification and release source | [checks](../src/verify/basic.ts), [browser runner](../src/verify/runner.ts), [test rewrite review](../src/verify/stage.ts), [verified artifacts](../src/runs/artifacts.ts) |
| Connections | [private store](../src/connections/store.ts), [host service](../src/connections/service.ts), [migration engine](../src/connections/migrations.ts), [agent tools](../src/tools/connections.ts), [forms](../src/review/connections-page.ts) |
| Provider deployment | [Vercel adapter](../src/deploy/vercel.ts), [SSH adapter](../src/deploy/manager.ts), [setup guide](supabase-vercel.md) |
| Evaluated guidance | [store and retrieval](../src/learning/guidance/store.ts), [host evaluator](../src/learning/guidance/evaluate.ts), [Pi extension](../src/learning/guidance/session.ts), [setup](guidance.md) |
| Routing and learning | [routing policy](../src/orchestration/policy.ts), [learning modules](../src/learning) |

## Project explanation

“We built a local application builder around Pi. A TypeScript controller turns a conversation into an approved specification, gives a coding agent controlled tools, shows a running preview, and asks an independent agent to write browser tests. The controller decides what passed and freezes the verified source for deployment. Database and deployment operations run through host services so privileged credentials can stay outside the agents. Connections and registered host tools now expose Supabase inspection and Vercel deployment; reviewed migration execution is implemented, and real account-backed validation is next.”
