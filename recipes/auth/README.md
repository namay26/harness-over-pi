# Email/password authentication recipe

The materializer copies the files listed in `manifest.json`, adds its pinned dependency, and exports the auth tables from `src/db/schema.ts` before applying the database schema. Existing user files require conflict handling rather than silent replacement.

Runtime configuration:

- `BETTER_AUTH_SECRET_FILE`: preferred path to a mounted file containing at least 32 high-entropy characters.
- `BETTER_AUTH_SECRET`: direct operator-provided alternative.
- `BETTER_AUTH_URL`: configured application URL, never inferred from a request Host header.
- `BETTER_AUTH_TRUSTED_ORIGINS`: optional comma-separated exact origins for the configured previews and test browser.

`getAuth()` initializes lazily so building does not require runtime secret access. `getCurrentUser()` returns the validated session user or null; `requireUser()` throws `Unauthorized` when no valid session exists. Application queries must additionally filter by that user's ID.

The recipe provides `/sign-up`, `/sign-in`, `/account`, and `/api/auth/*`. It includes registration, sign-in, protected account details, and logout. Email verification, password-reset delivery, social login, and external connectors are deferred.

Sources checked for the maintained API and schema:

- [Installation](https://better-auth.com/docs/installation)
- [Drizzle adapter](https://better-auth.com/docs/adapters/drizzle)
- [Next.js integration](https://better-auth.com/docs/integrations/next)
- [Core database schema](https://better-auth.com/docs/concepts/database)
