import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compose } from "../sandbox/docker.ts";
import { usesManagedPostgres } from "../sandbox/database.ts";
import { TEST_DB } from "../sandbox/testApp.ts";
import { assertExecution } from "../runs/context.ts";
import { CheckFailure, classifyFailure } from "../orchestration/failures.ts";

interface TestActor { name: string; email: string; password: string; role: "admin" | "user" }

// Keep operator configuration errors separate from application responses during setup.
function configurationFailure(observed: string): CheckFailure {
  return new CheckFailure(`Test actor setup failed: ${observed}`, "environment", {
    operation: "Validate test actor configuration", expected: "Valid operator-managed fixtures for a supported backend", observed,
  });
}

// Seed operator-configured synthetic actors only in the isolated managed Postgres test app.
export async function prepareTestActors(dir: string, exec = compose): Promise<void> {
  const path = join(dir, ".builder", "test-actors.json");
  if (!existsSync(path)) return;
  const source = readFileSync(path, "utf8");
  if (source.length > 8000) throw configurationFailure("configuration is too large.");
  let config: { version: number; actors: TestActor[] };
  try { config = JSON.parse(source); }
  catch { throw configurationFailure("invalid JSON."); }
  if (!config || config.version !== 1 || !Array.isArray(config.actors) || !config.actors.length || config.actors.length > 5
    || config.actors.some(actor => !actor || typeof actor.name !== "string" || !actor.name.trim() || actor.name.length > 100
      || typeof actor.email !== "string" || !/^[a-z0-9._+-]+@[a-z0-9.-]+\.test$/i.test(actor.email)
      || typeof actor.password !== "string" || actor.password.length < 12 || actor.password.length > 128
      || !["admin", "user"].includes(actor.role)) || new Set(config.actors.map(actor => actor.email.toLowerCase())).size !== config.actors.length) {
    throw configurationFailure("provide up to five distinct synthetic .test accounts.");
  }
  if (!usesManagedPostgres(dir)) throw configurationFailure("this fixture supports managed local Postgres only.");
  const signup = `const actor=JSON.parse(process.argv[1]);
    const response=await fetch('http://web-test:3000/api/auth/sign-up/email',{method:'POST',redirect:'manual',headers:{'Content-Type':'application/json',Origin:'http://web-test:3000'},body:JSON.stringify({name:actor.name,email:actor.email,password:actor.password})});
    console.log('FIXTURE_HTTP_STATUS='+response.status);
    if(!response.ok)process.exit(1);
    const body=await response.json();if(!/^[a-zA-Z0-9_-]{1,128}$/.test(body.user?.id??''))throw new Error('Fixture registration returned no user ID');
    console.log('FIXTURE_USER='+body.user.id);`;
  for (const actor of config.actors) {
    assertExecution(dir);
    const registered = await exec(dir, ["run", "--rm", "-T", "e2e", "node", "--input-type=module", "-e", signup, JSON.stringify(actor)], { timeoutMs: 60_000 });
    const id = registered.output.match(/^FIXTURE_USER=([a-zA-Z0-9_-]{1,128})\s*$/m)?.[1];
    if (registered.code !== 0 || !id) {
      const status = registered.output.match(/^FIXTURE_HTTP_STATUS=(\d{3})\s*$/m)?.[1];
      const observed = status ? `HTTP ${status}${id ? "" : "; no valid user ID returned"}` : "Registration process failed before a valid response was recorded";
      const kind = status ? "application" : classifyFailure(registered.output).kind;
      throw new CheckFailure(`Test actor setup failed: could not register ${actor.role} fixture in the isolated app. ${observed}.\n${registered.output.slice(-1600)}`,
        kind, { operation: "POST /api/auth/sign-up/email (isolated test application)", expected: "Successful registration with a valid user ID", observed });
    }
    const promoted = await exec(dir, ["exec", "-T", "db", "psql", "-v", "ON_ERROR_STOP=1", "-U", "app", "-d", TEST_DB,
      "-c", `UPDATE auth_user SET role = '${actor.role}' WHERE id = '${id}';`], { timeoutMs: 30_000 });
    if (promoted.code !== 0 || !/UPDATE 1\b/.test(promoted.output)) throw new CheckFailure(
      `Test actor setup failed: could not assign the fixture role in app_test.\n${promoted.output.slice(-1600)}`,
      classifyFailure(promoted.output).kind, { operation: "Assign isolated test actor role", expected: "Exactly one fixture row updated", observed: promoted.output.slice(-1600) || `Exit ${promoted.code}; no update confirmed` });
  }
  assertExecution(dir);
  writeFileSync(join(dir, "e2e", "test-actors.json"), JSON.stringify(config, null, 2), { mode: 0o600 });
}
