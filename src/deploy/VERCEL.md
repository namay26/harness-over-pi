# Vercel deployment MVP

This target publishes an already verified, frozen Next.js application to an existing Vercel project. It accepts stateless apps or configured external backends, including Supabase. Local PostgreSQL containers, local upload directories, and operator runtime secret files are not transferred; persistent services must be configured for production separately.

Operator configuration supplies `provider: "vercel"`, `projectId`, optional `teamId`, optional `productionUrl`, and the expected public `supabaseUrl`. Host-side `VERCEL_TOKEN` authenticates REST calls. The token is never written to source, sent to the model, copied into the deployment environment, or persisted in the deployment journal.

Before deploying:

1. Create or select a Vercel project with no unmanaged production deployment.
2. Disable **Auto-assign Custom Production Domains** in its production environment. The harness requires the API to report `autoAssignCustomDomains: false` before staging; it does not change the setting automatically. Recheck this setting if Vercel reenables it after a promotion or rollback.
3. For Supabase apps, configure production `NEXT_PUBLIC_SUPABASE_URL` as a plain public environment value matching the selected production backend. Configure `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` or `NEXT_PUBLIC_SUPABASE_ANON_KEY` as a plain browser-safe value too. Both are public client configuration. The harness requests metadata with `decrypt=false` and validates every public Supabase key as `sb_publishable_*` or a legacy JWT with role `anon`. It rejects secret/service-role keys and does not decrypt other environment values. Stateless apps do not need these variables; configure any custom external backend through the Vercel project's production environment.
4. Apply reviewed database migrations outside the deployment operation. Root orchestration supplies the Supabase acknowledgement; custom database schema changes need an operator-managed `reviewedSchemaHash` matching the new verified artifact. This target never applies migrations or provisions database accounts.
5. Ensure staged deployment URLs can answer the smoke check. Protection redirects and cross-origin redirects fail closed; the harness does not disable access controls or acquire bypass credentials.

The workflow uploads file contents by SHA1, creates a staged **production** build, records its deployment ID, waits for readiness, smoke-checks the unique deployment URL, then explicitly promotes that same build without rebuilding. Install/build commands are harness-owned. Custom `vercel.json` overrides require separate review and are excluded from this MVP.

Creation intent is journaled before the API call. If the response is lost or malformed, the harness searches recent deployments using deterministic artifact metadata. It reuses exactly one matching deployment and refuses to submit another creation request when the outcome is ambiguous. Confirmed client-side API rejections can be retried. Promotion and rollback requests similarly retain intent and poll the provider's routing job rather than blindly resubmitting.

The journal is not an exactly-once guarantee for a remote API. Ambiguous creation, external production changes, failed routing, or lost execution ownership can require operator reconciliation. This module does not discover or deploy to a default project. No live deployment was performed during implementation.

Rollback reassigns production to the prior journaled deployment without reverting Supabase data. Automatic rollback across different schema hashes is blocked. Vercel plan limits and deployment retention still determine whether a previous release is eligible.

Official contracts used:

- [Upload deployment files](https://vercel.com/docs/rest-api/deployments/upload-deployment-files)
- [Create deployment](https://vercel.com/docs/rest-api/deployments/create-a-new-deployment)
- [Read deployment](https://vercel.com/docs/rest-api/deployments/get-a-deployment-by-id-or-url)
- [Read project and routing job](https://vercel.com/docs/rest-api/projects/find-a-project-by-id-or-name)
- [Read environment metadata](https://vercel.com/docs/rest-api/projects/retrieve-the-environment-variables-of-a-project-by-id-or-name)
- [Promote deployment](https://vercel.com/docs/rest-api/projects/point-production-traffic-to-a-given-deployment)
- [Rollback deployment](https://vercel.com/docs/rest-api/projects/point-production-traffic-to-a-previous-production-deployment-by-id)
