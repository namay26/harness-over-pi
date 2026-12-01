# Supabase backend and Vercel deployment

This MVP connects existing projects. For browser sign-in and project selection without pasting tokens, start with [one-time provider login](provider-login.md); the manual setup below remains supported. It does not create accounts/projects, automatically migrate existing users/data, or provision provider OAuth credentials. Ask the planner explicitly to use Supabase and approve its recommendation. Existing implementations are preserved when starter installation conflicts with an approved provider/auth/storage change; the builder can implement the migration code, while reviewed remote schema/data migration uses the approved host tool or manual application. A new workspace remains the simplest way to test a different provider.

## Connections panel

Open the local workspace's **Connections** tab. Supply credentials directly in these forms, rather than chat or generated source.

1. Save each Supabase environment's project URL and publishable/anon key. Only the disposable **test** target accepts an administrator key. All three environment targets must be configured, but development and production may share a project. Use **Use development project for production** to reuse settings without reentering credentials. Test must remain separate.
2. Use **Test connection** to check access. After the build generates `app/supabase/*.sql`, show and review SQL, apply it manually in the indicated project's dashboard, then acknowledge it in Connections, or use the approved migration tool described below. The manual acknowledgement binds the current SQL hash and connection revision. For manual setup, install the displayed test helper only on the disposable test target.
3. Save the Vercel token, project ID, optional team ID and optional production URL. Test access, then complete the production settings below. Saving or testing does not deploy.
4. After successful app verification, use Deploy or ask the agent to deploy. Agent mutations show a concrete confirmation before publishing. Status and compatible rollback use the same host service.

Credentials persist in ignored repository `.harness/connections/` files outside the generated app and container mounts. Directories use mode 0700 and files 0600; this is private plaintext storage, not an encrypted vault. Shared provider-account login uses the same private storage boundary. Fields clear after saving; metadata endpoints and tools never return raw keys. Public Supabase application keys intentionally reach runtime/browser configuration. Disconnect removes the local connection and suppresses legacy fallback, without deleting cloud resources or generated runtime files.

Registered tools are `connections_list`, `connections_validate`, `connections_schema`, `deployment_status`, `deployment_deploy` and `deployment_rollback`. Inspection is read-only and schema visibility is limited to the public API role. Verifier access is test-only. `supabase_apply_migration` adds approved migration execution for planner/builder roles through `database.migrate`; verifier and discussion tasks cannot use it. There is no automatic project provisioning or preview-only publish tool.

Legacy file/environment configuration below remains available; it is not automatically imported into the panel. If a legacy provider is disconnected in Connections, explicitly save it again to reconnect.

## Review and apply SQL from chat

Save an optional **Migration access token** for each Supabase environment in Connections. Generate a Supabase [personal access token](https://supabase.com/dashboard/account/tokens) scoped to the intended project, with **Database Migrations write** (`database_migrations_write`) permission. This is a Management API credential, separate from the application's publishable key and disposable test reset key. It stays in the same private host store and is never a tool argument or runtime variable. Leaving the field blank retains a token only for the same project; disconnect removes it.

Ask: “Apply pending Supabase migrations to development and test.” The eligible agent requests `database.migrate` and calls `supabase_apply_migration` with one explicit environment. The user sees the target URL, environment, migration hash and complete SQL in a scrollable review before approving or declining. Production requires a separate approval for its own target. Source SQL, credentials and local migration history are rechecked after approval; changed inputs require a new review.

The host calls Supabase's [apply migration endpoint](https://supabase.com/docs/reference/api/v1-apply-a-migration). It includes only previously unapplied source files, in filename order; the disposable test target additionally receives the reviewed marker-bound reset helper. Successful application records file hashes locally and acknowledges the source schema automatically. No browser SQL Editor step is needed on this path.

Keep applied SQL files immutable. Add new files that sort after all applied files, for example `001_notes.sql`, then `002_note_body.sql`. Editing/deleting an applied file or inserting an earlier migration is rejected. Existing manual acknowledgements made before this feature need one fresh manual acknowledgement to establish their file baseline. Do not replay old SQL to convert an existing database.

The local journal records intent before sending SQL. Network failures, cancellation after submission, provider errors or process interruption leave the operation blocked from automatic resubmission. Inspect the named `harness_<migration-hash>` entry in Supabase migration history and the actual schema. Only after verifying all current source SQL (and the test helper where applicable) is applied should you use manual acknowledgement to reconcile. If application was partial or failed, complete or repair it in Supabase before acknowledging. This MVP does not offer automatic SQL rollback or remote drift detection; deployment rollback still changes application code only. Deleting harness history removes these local replay protections.

The workflow controller also checks schema readiness before development checks and before isolated verification. If SQL is pending, it opens the same exact-SQL approval used by `supabase_apply_migration`, without relying on the builder to request the tool. Declining stops before the affected environment is used; Continue offers review again. Already-ready targets are skipped.

## Configure Supabase

Two hosted Supabase projects are sufficient: use one for development and production, and a second for disposable verification. Three separate projects remain supported. When development and production share a project, they share data and schema; migration approval explicitly identifies that impact. The migration journal is keyed by remote project, so an already applied migration is not replayed through the other environment alias. Never designate a project with valuable data as the test project. Project branches with distinct origins can also provide isolation if your Supabase account supports them.

Create `workspaces/<name>/.builder/supabase.json` outside application source:

```json
{
  "development": {
    "url": "https://development-ref.supabase.co",
    "publishableKey": "sb_publishable_REPLACE_ME",
    "schemaHash": "0000000000000000000000000000000000000000000000000000000000000000"
  },
  "test": {
    "url": "https://disposable-test-ref.supabase.co",
    "publishableKey": "sb_publishable_REPLACE_ME",
    "schemaHash": "0000000000000000000000000000000000000000000000000000000000000000",
    "serviceRoleKeyEnv": "SUPABASE_TEST_SECRET",
    "resetNonce": "REPLACE_WITH_RANDOM_TEST_MARKER_32_CHARS"
  },
  "production": {
    "url": "https://production-ref.supabase.co",
    "publishableKey": "sb_publishable_REPLACE_ME",
    "schemaHash": "0000000000000000000000000000000000000000000000000000000000000000"
  }
}
```

Use real publishable keys or legacy `anon` keys. Server secret/service-role keys are rejected in application configuration. Put only the disposable test project's administrative key in the harness `.env` as `SUPABASE_TEST_SECRET`; it is read by host-owned cleanup code and never written to app environments or sent to agents.

The maintained recipe and builder place SQL under `app/supabase/`. Apply that reviewed SQL to the intended projects through the Supabase SQL editor or your migration workflow. Run `/supabase status` to obtain the current hash; replace each environment's placeholder `schemaHash` only after its SQL was applied. Any changed SQL blocks preview/checks/deployment until the corresponding environment is acknowledged. The manual path does not execute SQL. The migration tool can apply reviewed SQL only after its separate explicit approval. This acknowledgement records an operator decision; it is not a remote database-drift audit.

The same command writes `.builder/runtime/supabase-test-reset.sql`. Review and apply this file **only to the disposable test project**. It installs a marker-bound reset RPC accessible only to `service_role`. Verification probes the marker before cleanup, empties the maintained `uploads` bucket when used, and truncates test public tables and Auth users/sessions. Auth cleanup preserves identity counters because Supabase owns its Auth sequences; it does not attempt to restart them. When a journaled test helper changes, the controller requests a helper-only migration approval even if the application schema hash is unchanged. This intentionally destroys test data. Never apply the helper to development or production.

Disable email confirmation in the disposable test project's Auth configuration if browser tests need immediate email/password registration. Configure production Auth separately for its intended signup flow; tests do not establish email delivery. Social OAuth provider setup and external connectors are not provisioned by this slice.

The Supabase storage recipe limits files to 4 MiB, including proxied downloads, to fit Vercel's default function payload cap without beta platform settings. Local filesystem uploads retain their separate existing limit.

Runtime files contain only the selected environment's public URL/key. Verification builds a separate application copy with test variables because `NEXT_PUBLIC_*` values are baked into browser bundles. Preview and test browser tools permit API subrequests only to their own configured Supabase origin; navigation stays on the app origin. Interactive third-party OAuth navigation remains outside verifier tools.

## Configure Vercel

Create an existing empty Next.js Vercel project and configure production environment variables there:

- `NEXT_PUBLIC_SUPABASE_URL`: production Supabase URL, plain value.
- `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`: production publishable/anon key, plain value. It is browser-public and must never be an administrative key.
- `SUPABASE_STORAGE_BUCKET=uploads` when the storage recipe is selected.

Disable automatic assignment of production domains so the harness can smoke-check a staged production deployment before promotion. Candidate deployment URLs must be reachable by the smoke check; deployment protection that requires interactive login will block it. Configure the production domain and Supabase Auth redirect allowlist through their dashboards.

Put `VERCEL_TOKEN` in the harness `.env`, scoped to the intended account/team. It is used only in host-side Vercel API requests, never copied into source, app runtime, prompts or the deployment journal.

Create `.builder/deploy.json`:

```json
{
  "provider": "vercel",
  "projectId": "prj_REPLACE_ME",
  "teamId": "team_REPLACE_ME",
  "productionUrl": "https://your-app.example.com"
}
```

Omit `teamId` for a personal project. `/deploy` requires completed verification and unchanged frozen source, checks the production schema acknowledgement and public environment settings, uploads exact source files, builds a staged production deployment, smoke-checks its unique URL, and promotes without rebuilding. `/deploy-status` checks the journaled release. `/rollback` restores the previous journaled deployment only when schema hashes match; data is never rolled back.

The deployment journal records the remote deployment ID before polling. Ambiguous creation outcomes are reconciled by metadata or blocked for operator inspection, rather than issuing another creation request. Existing unrelated production releases are not silently adopted. Reconcile dashboard/journal drift before proceeding.

Vercel also accepts verified stateless or externally backed Next.js apps without Supabase dependencies or Supabase environment variables. Configure their production services separately; external-backend setup is not automatically inferred. The SSH target remains available for applications using managed local Postgres and filesystem uploads, which cannot persist inside a Vercel deployment. Supabase schema changes may be deployed only after the exact new schema hash is acknowledged; a previous application version does not undo an applied schema migration.

## Validation boundary

614 tests and TypeScript checks pass. Real Chromium checks also cover full SQL approval (including SQL larger than 4,000 characters), declined/approved migration tools and automatic schema acknowledgement. These cloud calls are mocked. Earlier Chromium checks cover the Connections forms, credential clearing, saved settings, SQL acknowledgement and declined/approved registered deployment operations against mocked cloud APIs. Generated auth/storage apps passed production Next.js builds and local Chromium auth-boundary checks. Temporary native PostgreSQL checks validated reset guards and two-user item/upload/storage RLS SQL using simulated request identities. Unit/integration checks also use isolated filesystem projects and fake Supabase/Vercel transports. No Supabase or Vercel credentials are inferred, and no live cloud provisioning or publishing occurs during implementation. A real account-backed test of signup, storage ownership, production promotion and rollback is still required.

References: [Vercel function payload limits](https://vercel.com/docs/functions/limitations), [Supabase SSR](https://supabase.com/docs/guides/auth/server-side/nextjs), [Supabase row-level security](https://supabase.com/docs/guides/database/postgres/row-level-security), [Vercel deployment API](https://vercel.com/docs/rest-api/reference/endpoints/deployments/create-a-new-deployment).
