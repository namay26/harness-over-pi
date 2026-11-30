# Single-host deployment MVP

`DeploymentManager` accepts a verified frozen `DeployArtifact`, an operator-managed `DeployConfig`, and a persistent journal. Deployments run only when explicitly invoked. No remote host or credentials are inferred.

The Linux host needs SSH access through a configured alias, Docker Compose, `tar`, `curl`, and `flock`. The configured application port must be available; the next port is reserved for loopback-only candidate checks. Production promotion binds the configured port on all interfaces. HTTPS and any reverse proxy are operator-managed through `baseUrl`.

Create a dedicated environment file **on the remote host**, restrict its permissions, and configure its absolute path as `environmentFile`. It must include:

- `POSTGRES_PASSWORD`: an operator-generated database password.
- `POSTGRES_USER` and `POSTGRES_DB`: optional, both default to `app`.
- `DATABASE_URL`: a PostgreSQL URL pointing to `db:5432`, matching those credentials and database. Percent-encode special characters in the URL.
- For authenticated apps, `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL`, plus exact `BETTER_AUTH_TRUSTED_ORIGINS` when needed. A secret-file path may be used only if separately provisioned and mounted by the operator; local harness secret files are never transferred.
- Any application-specific production environment variables.

This is an application-specific file: do not include model-provider credentials. Neither its contents nor local `.env` files are packaged into the release or recorded in the journal.

The database and uploaded files use shared persistent volumes. Each release has independent Next.js build output. Dependencies install with `npm ci --ignore-scripts`; Next.js and Drizzle run through their actual binaries, not generated package scripts. Projects relying on dependency lifecycle scripts require a separately reviewed build change.

Initial schema setup is allowed only when the managed database has no public tables. Subsequent schema-hash changes are blocked; an automated operator migration workflow is outside this MVP. A schema setup marker allows retrying the same schema if a later build fails. A crash between applying a schema and recording that marker safely requires operator inspection.

The candidate must answer over HTTP before the currently healthy app is stopped. Promotion then moves the candidate to the production port and checks `baseUrl`. Failed promotion attempts restore the previous same-schema release and verify it. Mutating SSH scripts hold a per-target remote `flock`; uploads use unique temporary archive names. Cancellation can leave remote work running after the SSH client exits. Cancellation or lost execution ownership during promotion may require operator reconciliation; persisted state and live status must be checked before retrying. This workflow does not promise exactly-once remote execution.

Rollback switches application versions only and requires equal schema hashes. It does not restore database contents. Old release images and volumes are retained for recovery; automatic pruning is deferred.

`DeployExec` is injectable for tests. All mutation commands check `authorize()` and honor `AbortSignal`; the production adapter uses fixed `ssh`, `scp`, and `tar` invocations with batch authentication and quoted remote arguments. The journal provides synchronous `get(key)` and `put(key,record)` methods, suitable for the harness SQLite adapter.
