import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { prepareTestActors } from "../src/verify/actors.ts";
import { saveSpec } from "../src/state.ts";
import { projectDir } from "./fakes.ts";
import { spec } from "./helpers.ts";
import { classifyFailure, CheckFailure } from "../src/orchestration/failures.ts";

const actor = { name: "Harness Admin", email: "admin@harness.test", password: "FixtureOnlyPassword!", role: "admin" };

// Configure an isolated fixture without touching the developer's real projects.
function fixture(config: unknown = { version: 1, actors: [actor] }) {
  const dir = projectDir();
  mkdirSync(join(dir, ".builder"), { recursive: true });
  mkdirSync(join(dir, "e2e"));
  writeFileSync(join(dir, ".builder", "test-actors.json"), JSON.stringify(config));
  return dir;
}

describe("host-managed test actors", () => {
  it("registers synthetic actors in web-test and assigns roles only in app_test", async () => {
    const dir = fixture();
    const calls: string[][] = [];
    await prepareTestActors(dir, async (_dir, args) => {
      calls.push(args);
      return { code: 0, output: args.includes("node") ? "FIXTURE_USER=fixture-user-id\n" : "UPDATE 1\n" };
    });
    expect(calls[0].join(" ")).toContain("http://web-test:3000/api/auth/sign-up/email");
    expect(calls[0].join(" ")).not.toContain("http://web-dev");
    expect(calls[0]).not.toContain("bash");
    const role = calls[1];
    expect(role[role.indexOf("-d") + 1]).toBe("app_test");
    expect(role.at(-1)).toContain("WHERE id = 'fixture-user-id'");
    expect(JSON.parse(readFileSync(join(dir, "e2e", "test-actors.json"), "utf8")).actors).toEqual([actor]);
  });

  it("does nothing unless an operator configures actors", async () => {
    let called = false;
    await prepareTestActors(projectDir(), async () => { called = true; return { code: 0, output: "" }; });
    expect(called).toBe(false);
  });

  it.each([
    null, { version: 2, actors: [actor] }, { version: 1, actors: [] },
    { version: 1, actors: [{ ...actor, email: "person@example.com" }] },
    { version: 1, actors: [{ ...actor, role: "admin'; DELETE FROM auth_user; --" }] },
    { version: 1, actors: [actor, { ...actor, email: "ADMIN@harness.test" }] },
  ])("rejects invalid, real-domain or duplicate fixture configuration", async config => {
    let called = false;
    await expect(prepareTestActors(fixture(config), async () => { called = true; return { code: 0, output: "" }; })).rejects.toThrow("Test actor setup failed");
    expect(called).toBe(false);
  });

  it("refuses unsupported backends before registering any users", async () => {
    const dir = fixture();
    saveSpec(dir, spec([], { backendRequirements: { provider: "supabase", dataModel: "relational", transactions: false, uploads: false, realtime: false, backgroundJobs: false, services: [] } }));
    let called = false;
    await expect(prepareTestActors(dir, async () => { called = true; return { code: 0, output: "" }; })).rejects.toThrow("managed local Postgres");
    expect(called).toBe(false);
  });

  it("does not promote an account after unsuccessful registration or an invalid ID", async () => {
    for (const output of ["registration failed", "FIXTURE_USER=id'; DROP TABLE auth_user; --"]) {
      const dir = fixture(); let calls = 0;
      await expect(prepareTestActors(dir, async () => { calls++; return { code: 0, output }; })).rejects.toThrow("could not register");
      expect(calls).toBe(1);
      expect(existsSync(join(dir, "e2e", "test-actors.json"))).toBe(false);
    }
  });

  it("fails closed if role assignment does not update exactly one fixture", async () => {
    await expect(prepareTestActors(fixture(), async (_dir, args) => ({ code: 0,
      output: args.includes("node") ? "FIXTURE_USER=valid-id" : "UPDATE 0" }))).rejects.toThrow("assign the fixture role");
  });

  it.each([302, 400, 401, 403, 404, 405, 409, 429, 500, 503])("classifies application HTTP %s as repairable without promoting the fixture", async status => {
    let calls = 0;
    const error = await prepareTestActors(fixture(), async () => { calls++; return { code: 1, output: `FIXTURE_HTTP_STATUS=${status}\n` }; }).catch(error => error);
    expect(error).toBeInstanceOf(CheckFailure);
    expect(classifyFailure(error)).toMatchObject({ kind: "application", recovery: "builder" });
    expect(error.evidence).toMatchObject({ operation: expect.stringContaining("POST "), observed: expect.stringContaining(`HTTP ${status}`) });
    expect(calls).toBe(1);
    expect(error.message).not.toContain(actor.password);
  });

  it("keeps configuration and transport failures out of the application repair loop", async () => {
    const invalid = await prepareTestActors(fixture(null)).catch(error => error);
    expect(classifyFailure(invalid).kind).toBe("environment");
    const transport = await prepareTestActors(fixture(), async () => ({ code: 1, output: "Cannot connect to the Docker daemon" })).catch(error => error);
    expect(classifyFailure(transport).kind).toBe("environment");
  });
});
