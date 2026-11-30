# Pi Harness Project Status and Architecture

Updated 30 November 2026. Implementation baseline: `047fd57`.

The project is a local Lovable-style application builder controlled by a TypeScript harness over Pi. A user describes an app, reviews a plan, approves construction, watches a preview, and reviews browser verification results. The harness manages execution, permissions, recovery and deployment; the coding agents supply plans, application code and tests.

The core build workflow is implemented. The largest remaining gap is the connection experience: Supabase and Vercel have implementation paths, but users still configure them through local files and provider dashboards. Deployment can already run through a host-side service from a UI button or CLI command. It is not yet an agent-callable capability, and database connection/provisioning tools are not yet a unified service.

The next MVP should make **connect database → build → verify → deploy to Vercel** work through the browser while the local harness resolves privileged credentials.

## How close we are to Lovable

This comparison concerns Lovable's publicly documented workflow, not its private agent architecture. A percentage would obscure the difference between implemented components and a reliable complete user journey.

| User journey | Our current position | Remaining gap |
|---|---|---|
| Describe an app and discuss a plan | Browser chat, planner instructions, clarification questions and explicit approval are implemented and exercised with a real model. | Improve planning/build reliability on representative requests. |
| Build and inspect changes | A builder edits application files and uses a Docker shell. The UI receives activity updates and an embedded development preview. | Complete repeatable real-model build and follow-up demonstrations. |
| Verify functionality | An independent agent writes Playwright tests. The harness executes them and reviews test rewrites independently. | Reduce faulty test generation and repeated repair loops. |
| Connect a backend | Managed local Postgres is available. Existing Supabase projects and custom runtime connection settings can be configured manually. | Add a Connections panel, connection validation, inspection and controlled migration tools. |
| Publish an application | Vercel and SSH deployment adapters exist behind explicit UI/CLI actions. | Add guided setup, registered deployment tools, and live account-backed validation. |
| Operate the published app | Deployment journals, status checks and compatible rollback are implemented. | Exercise promotion/rollback with real accounts and provide clearer release status in the UI. |

Lovable documents an authorized Supabase organization/project connection flow and reviewed database migrations executed from chat. Our Supabase path still requires manual project configuration and SQL application. [Lovable Supabase integration](https://docs.lovable.dev/integrations/supabase).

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
    Config[Host provider configuration and credentials] --> Deploy
    Deploy --> Vercel[Vercel API]
    Deploy --> SSH[Configured SSH and Docker host]
    Deploy <--> Store
```

Pi sessions run in the harness process. Shell commands and application browsers run in Docker. The planner cannot edit app code, the verifier cannot edit app code, and only one builder owns a project at a time. These are three logical roles; the system does not run three application writers concurrently.

Generated application databases are separate from the harness SQLite database. SQLite stores requests, specifications, execution steps, leases, events, outcomes and deployment journals. It does not replace the application's database.

Backend runtime configuration is supplied separately to application containers. Supabase setup prepares request-scoped clients, environment configuration and reviewed SQL; the current path does not call the Supabase Management API to create projects or apply migrations.

## What a user can do today

| Area | Behavior and conditions |
|---|---|
| Planning | Submit a request, answer clarification questions, approve/decline a plan, or send a correction. Read-only questions can take a discussion route. |
| Building | Build and modify a Next.js/TypeScript app through Pi. Recipes suggest starting implementations; missing recipes do not reject the requested features. |
| Live review | Watch activity and the preview, submit feedback, inspect screenshots and see Thinking while work is active. A ready preview is not a verification verdict. |
| References | Import Markdown, text, text-based PDF, PNG, JPEG and WebP files. Image inspection depends on model support. |
| Managed local database | Use the Docker Postgres database, Drizzle schema tooling, and a separate resettable test database. |
| Existing database | Configure a custom or externally hosted database through runtime environment files. The harness no longer forces its Postgres URL or migrations onto that app. Custom database migration/reset adapters are not automatically provided. |
| Supabase | Select existing development/test/production projects manually; use the maintained data, email/password auth and private-storage implementations. SQL changes require an acknowledged schema hash after operator application. |
| Auth and storage choices | Preserve explicitly requested providers. The builder may implement them beyond the starters; account setup and provider-specific verification still need to work. Public/shared versus private behavior follows the approved requirements. |
| Verification | Execute real type/build checks and tagged browser tests, keep evidence, and independently review rewritten tests before accepting their passes. |
| Recovery | Cancel, retain project files/data, resume saved stages, inspect runs and restore source checkpoints. A source checkpoint is not automatically a verified release. |
| Deployment | Explicitly deploy a frozen verified artifact, inspect deployment status, or request compatible rollback through the UI/CLI after configuring a target. |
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
| Control | `request_capabilities`, `submit_spec`, `reply_only`, `submit_test_review` |

Tools are filtered by role, task, environment and prerequisites. Agents can request another eligible capability, but cannot grant themselves a new permission.

**Deployment is currently a host service, not a tool in that table.** UI deployment actions and CLI `/deploy`, `/deploy-status` and `/rollback` invoke `VercelDeploymentManager` or `DeploymentManager`. A chat message saying “deploy this” does not yet have a dedicated registered deployment tool. Likewise, there is no registered “connect Supabase” tool or general local-database connection manager.

## Database and deployment behavior

### Local and external databases

The default app uses local Docker Postgres. The harness creates a separate test database and applies the starter schema there. For custom/database-free apps it skips that managed database dependency and Drizzle migration path.

Custom environment configuration lives in the project's `.builder/runtime/development.env` and `test.env`. Connections must be reachable from their application containers; a host database's `localhost` address is not the same as a container's `localhost`. Custom test data cleanup is not automatic and must not be confused with the managed Postgres reset.

### Supabase connection

Current setup uses `.builder/supabase.json` with three distinct hosted project origins, publishable keys and reviewed schema hashes. The test project additionally needs the marker-bound reset helper and a host-only administrative credential reference. Application source contains generated SQL, which an operator applies before acknowledging its hash.

This is enough to configure an existing Supabase backend, but it is not yet the desired browser connection flow. A project ID alone supplies neither authorization nor runtime configuration. Details are in [Supabase and Vercel setup](supabase-vercel.md).

### Vercel deployment

Current setup uses a host-side `VERCEL_TOKEN` and project `.builder/deploy.json` containing the Vercel project ID, optional team ID and production URL. Supabase applications also require their production backend configuration. Vercel accepts stateless or externally backed Next.js applications; the local Docker database and persistent local upload directory cannot move into a Vercel function.

The adapter uploads the exact frozen source, creates a staged production build, checks its unique URL and promotes the same deployment. It records remote identifiers for retry/status and supports compatible rollback. The Vercel project must be configured for this staging/promotion flow; IDs do not authorize deployment without a token.

The SSH adapter instead targets one configured Linux Docker host and can retain managed Postgres and filesystem uploads there. Neither adapter has completed live account/host validation in this project.

## Credential boundaries

The proposed host-tool design fits the current architecture. Deployment/account credentials should be resolved by the harness, using connection references rather than raw secrets in model arguments.

| Credential | Current or intended handling |
|---|---|
| Model-provider key | Host only; not forwarded to application containers. |
| Vercel API token | Host deployment adapter only; not application source, model arguments or deployment journal. |
| Supabase test administrator key | Host reset code only, referenced by environment variable name. |
| Future Supabase account or migration credential | Host connection/migration service; not a builder shell credential. |
| Application database credential | A limited application credential must reach the server runtime that connects to the database. Development runtime credentials can be accessible to the builder's container shell. |
| Supabase publishable key | Public application configuration; it may be present in the browser. Administrative keys must not be substituted for it. |

Today credentials are operator-managed files/environment variables. There is no browser secret-management panel, encrypted connection vault, or provider-account OAuth lifecycle. “Keep credentials in the harness” should mean keeping privileged control credentials out of agent code and prompts, while supplying the generated server only the application credentials it requires.

## Next MVP implementation

Keep this scope to Supabase, Postgres connections and Vercel. Calendar, email, CRM connectors, voice and a connector marketplace remain deferred.

### Step 1 Connection setup and validation

Add a Connections panel for an existing Supabase project, existing Postgres endpoint, and existing Vercel project. Accept project metadata and credentials through the local UI, validate them host-side and store secret references outside the application workspace. Return connection status and environment names, never secret values, to agents or API state snapshots. Manual tokens are sufficient for this MVP; account OAuth can follow.

Acceptance: a user saves and tests a connection without editing JSON, sees useful missing-permission/configuration errors, and can disconnect or replace credentials. Development, verification and production targets remain explicit. Do not provision a paid project merely because the model requests one.

### Step 2 Host tools over the existing services

The following names are proposed contracts, not currently registered tools:

| Proposed tool | Input and result |
|---|---|
| `connections.list` | Returns connected providers, project IDs, environment names and readiness metadata. |
| `backend.validate_connection` | Takes a connection reference and environment; returns connectivity and prerequisite status. |
| `backend.inspect_schema` | Reads schema through a restricted host adapter without exposing its credential. |
| `backend.propose_migration` | Produces a reviewable SQL change, target and content hash; applies nothing. |
| `backend.apply_migration` | Applies an authorized migration ID/hash to its bound environment and journals the result. |
| `deploy.preview` | Deploys an explicitly requested verified artifact to a candidate URL through the existing Vercel adapter. |
| `deploy.production` | Promotes the authorized, checked artifact; does not rebuild unrelated working source. |
| `deploy.status` and `deploy.rollback` | Reuse the existing release journal and schema compatibility rules. |

Extract the provider-action dispatch from `src/cli.ts` into a shared host service, then let UI actions, CLI commands and registered tools call the same implementation. The current Vercel operation stages and promotes in one workflow; split candidate creation/checking from promotion before exposing separate preview and production tools. Deployment tools must preserve the verified-artifact requirement. Apply capability-table permissions and bind mutations to the authorized project, environment and run.

For database operations, add host adapters for existing Supabase/Postgres connections. Keep migration approval tied to the reviewed SQL hash and environment; do not hand a general administrative SQL password to the coding agent. Development automation can follow an explicit project policy; production migration remains a reviewed operation.

Acceptance: a user can request a connection or deployment in chat, complete missing setup through the UI, approve the concrete operation where required, and receive a connection/deployment result without an agent seeing the control credential.

### Step 3 Complete live validation and improve reliability

Run a disposable real Supabase-backed app through signup, record ownership, uploads, deployment, a follow-up change and compatible rollback. Also test the managed local Postgres path and a stateless Vercel deployment. Confirm that verification does not reset development/production data and that credentials do not appear in agent transcripts or UI events.

Measure completion rate, model requests, repair rounds and manual interventions on a small set of representative apps. Fix repeatable planning/test-generation failures before increasing agent count or expanding the connector list.

Acceptance: the browser can complete **connect → plan → approve → build → verify → publish → update**, with recorded evidence for the result and understandable recovery when setup fails.

## Proposed connection and tool architecture

```mermaid
sequenceDiagram
    participant U as User
    participant UI as Connections and project UI
    participant H as Local harness
    participant S as Local secret store
    participant A as Coding agent
    participant G as Host tool service
    participant P as Supabase or Vercel
    U->>UI: Select project and supply credential
    UI->>H: Save connection securely
    H->>S: Store control credential
    H->>P: Validate connection and permissions
    H-->>UI: Ready or concrete setup error
    H-->>A: Connection reference and safe metadata
    A->>G: Request operation with connection and artifact or migration ID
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
```

## Validation and remaining limits

The latest code baseline passes **548 automated tests**, TypeScript and diff checks. These cover unit/integration behavior, including fake provider transports. Real Chromium checks exercised the workspace and an embedded Docker preview. A generated task app version passed direct task creation, completion and reload checks. A real Docker smoke check confirmed separate custom development/test database URLs and startup without managed Postgres.

The recent complete agent-driven build/verification/follow-up demonstration remains incomplete: the free-model run produced faulty tests, repeated repairs and interrupted attempts. The latest runtime changes are not evidence of a completed live Supabase/Vercel release. Cloud account setup, signup/storage ownership, promotion and rollback still need live validation.

Other remaining limits are the configured Next.js/npm/Docker runtime, custom-backend test reset support, external-origin browser/OAuth testing, provider-account OAuth, connection management, and deployment readiness communication. The harness is a local engineering MVP, not a hosted multi-tenant platform. Its learning layer cannot change permissions or claim success without verification.

## Code map

| Responsibility | Entry points |
|---|---|
| Workspace and startup | [CLI and host composition](../src/cli.ts), [browser page](../src/review/page.ts), [HTTP and SSE server](../src/review/server.ts) |
| Workflow and durable execution | [pipeline](../src/pipeline.ts), [run store](../src/runs/store.ts), [worker lease](../src/runs/worker.ts) |
| Pi integration and permissions | [role sessions](../src/agents/session.ts), [capability policy](../src/tools/policy.ts), [tool runtime](../src/tools/runtime.ts) |
| Backend setup | [advisory recommendations](../src/backend/recommend.ts), [starter preparation](../src/backend/recipes.ts), [Supabase configuration](../src/backend/supabase.ts) |
| Containers and preview | [Docker adapter](../src/sandbox/docker.ts), [preview supervisor](../src/preview/supervisor.ts), [test runtime](../src/sandbox/testApp.ts) |
| Verification and release source | [checks](../src/verify/basic.ts), [browser runner](../src/verify/runner.ts), [test rewrite review](../src/verify/stage.ts), [verified artifacts](../src/runs/artifacts.ts) |
| Provider deployment | [Vercel adapter](../src/deploy/vercel.ts), [SSH adapter](../src/deploy/manager.ts), [setup guide](supabase-vercel.md) |
| Routing and learning | [routing policy](../src/orchestration/policy.ts), [learning modules](../src/learning) |

## Project explanation

“We built a local application builder around Pi. A TypeScript controller turns a conversation into an approved specification, gives a coding agent controlled tools, shows a running preview, and asks an independent agent to write browser tests. The controller decides what passed and freezes the verified source for deployment. Database and deployment operations run through host services so privileged credentials can stay outside the agents. The next slice is to expose those services through connection setup and agent-callable tools for Supabase/Postgres and Vercel.”
