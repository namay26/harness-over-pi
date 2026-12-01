# One-time provider login (local MVP)

Open **Connections** in the harness UI. Login and project selection are local UI operations; agents cannot start account login or choose different cloud projects.

## Supabase

1. Click **Sign in to Supabase**, then open the authorization link.
2. Sign in to Supabase and authorize the named `local_harness_…` token.
3. Paste the one-time verification code into Connections and click **Verify code**. This is not an API token.
4. Select an existing project, choose Development, Disposable test, or Production, and click **Connect selected project**.
5. Repeat project assignment for the remaining environments; no repeated account login is required. Development and production may share a project; tests must use a distinct project.

The host retrieves the selected project's existing API keys through the Management API. It saves a public/publishable key for application use and an administrative key only when selecting the disposable test environment. Account permissions must allow listing projects and revealing their keys. It never creates projects or keys, applies SQL, or resets data during selection. If key discovery is unavailable, the manual credential form still works.

Existing migration tools use the saved account authorization. Exact SQL and destination approval is still required; selecting a project does not acknowledge its schema. Switching projects clears the corresponding schema acknowledgement. Re-selecting the same project preserves its existing acknowledgement.

## Vercel

1. Click **Sign in to Vercel**, then open the authorization link.
2. Approve the Vercel CLI device authorization. Check the displayed device code matches the harness.
3. Return and click **Check login**. If authorization is still pending, complete it and check again.
4. Choose the personal account or a team, select an existing project, and click **Connect selected project**.

Account and team/project lists follow provider pagination, bounded to ten pages of 100 entries. Larger accounts can use manual setup. Access/refresh tokens are saved on the host. The harness renews expiring Vercel access tokens before account-backed operations and persists rotated refresh tokens. Revoked or invalid authorization requires another login.

Existing Vercel deployment tools and the Deploy button use the selected project and saved authorization. Selection does not deploy or change remote project settings. Verification, production Supabase schema readiness, Vercel production environment variables, and disabled automatic production domain assignment remain deployment prerequisites. This change does not automate dashboard environment configuration.

## Storage and lifecycle

Completed account authorizations are stored in a shared private file under ignored `.harness/connections/`; per-project connections store target assignments and account references. Application runtime keys remain per-project. Directories use mode 0700 and files 0600. This MVP stores plaintext locally, not in an encrypted vault. Provider account tokens and test administrative keys are not exposed to agents, browser API responses, generated source, or application containers. Public application keys are intentionally supplied to the generated app.

Unfinished login challenges and Supabase private decryption keys exist only in host memory and expire after at most 10–15 minutes. Restarting the harness requires restarting an unfinished login, but completed authorization survives restarts. Supabase codes are entered only in Connections, never chat. Vercel device polling is manual and rate-limited.

**Forget account login** removes shared local account authorization and cancels that server's pending login. Account-backed projects then need another login for provider management operations. Existing application public keys, disposable test reset keys and explicitly saved manual tokens are separate and remain until their project connection is disconnected. Forgetting local authorization does not revoke its provider-side grant: use the provider dashboard to revoke it. Disconnecting a project does not delete cloud resources or forget shared account login.

The harness uses the providers' current CLI browser authorization protocols directly; no installed CLI, existing CLI credential scraping, or registered OAuth application is needed. Vercel uses its public CLI client identifier and labels consent as Vercel CLI. Supabase uses its CLI session endpoint with ECDH/AES-GCM token exchange. These CLI protocols are provider-controlled and may change. A distributed hosted product should register its own OAuth integrations and replace these adapters.

## Validation

Automated tests cover device login, Supabase encrypted exchange, expiry/replay, refresh rotation/concurrency, cancellation, pagination, environment separation, project selection, migration approval binding, response redaction and local HTTP access controls. Cloud transport is mocked. A browser smoke check exercises the Connections flow using a mocked provider. Real account authorization must be completed by the user; a successful live deployment is a separate validation.

Protocol references:

- [Vercel CLI login](https://vercel.com/docs/cli/login)
- [Vercel CLI OAuth implementation](https://github.com/vercel/vercel/blob/main/packages/cli/src/util/oauth.ts)
- [Supabase CLI browser login implementation](https://github.com/supabase/cli/blob/main/apps/cli/src/command-internal/ensure-login.ts)
- [Supabase CLI token decryption](https://github.com/supabase/cli/blob/main/apps/cli/src/command-internal/login-crypto.layer.ts)
- [Supabase API key discovery](https://supabase.com/docs/guides/getting-started/api-keys)
