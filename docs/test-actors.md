# Synthetic administrator fixtures

Operator-configured fixtures allow browser tests to log in as administrators without adding an application privilege-escalation endpoint. This setup currently supports the maintained local Postgres/email-password stack with an `auth_user.role` column.

Configure `.builder/test-actors.json` outside agent-writable application and test source:

```json
{
  "version": 1,
  "actors": [{
    "name": "Harness Admin",
    "email": "admin@harness.test",
    "password": "SyntheticBrowserOnly123!",
    "role": "admin"
  }]
}
```

The host registers the synthetic account against `web-test:3000` after resetting each test file's database, then assigns its role with a fixed query against **app_test only**. It writes `e2e/test-actors.json` for browser tests to read. Tests still log in and perform assertions through visible application controls. These fixtures do not create accounts or change roles in the live development database. Missing schema support, invalid configuration, real email domains, failed registration, and unsuccessful role assignment fail setup rather than modifying the app to satisfy tests.

The test service sets `HARNESS_TEST_MODE=1`. Maintained Postgres authentication disables request throttling only in that isolated service so repeated fixture registrations do not exhaust login limits. Development/production services do not set this flag, and normal auth rate limiting remains enabled outside development.

Administrator bootstrap for an actual app is a separate operator action. The repaired notes app provides `app/scripts/promote-admin.mjs <registered-email>` to promote an existing local account using its configured database connection. Public signup always produces a regular user, and no public make-admin URL is required or permitted by the browser-test lint rules.

Manual corrections to generated tests can be archived and submitted through `reviewExternalTestChanges`, which uses the same deterministic coverage checks and independent read-only model review as normal verifier rewrites. Original tests/results remain retained. A successful runtime result alone does not approve a rewrite.
