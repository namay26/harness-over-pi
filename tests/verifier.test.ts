import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { RoleSessionOptions } from "../src/agents/session.ts";
import { createVerifierAgent, queryDatabase } from "../src/agents/verifier.ts";
import { Budget } from "../src/budget.ts";
import { projectDir } from "./fakes.ts";
import { spec } from "./helpers.ts";

function verifierWith(onRun: (dir: string, call: number) => void, notes = "the app is wrong") {
  const dir = projectDir();
  mkdirSync(join(dir, "app", "src"), { recursive: true });
  mkdirSync(join(dir, "e2e", "tests"), { recursive: true });
  writeFileSync(join(dir, "app", "src", "page.tsx"), "APP_SOURCE_MARKER");
  const prompts: string[] = [];
  let options!: RoleSessionOptions;
  const agents = createVerifierAgent({
    projectDir: dir, budget: new Budget(`${dir}/usage.json`, 50),
    exec: async (_dir, args) =>
      ({ code: 0, output: args.join(" ").includes("drizzle-kit") ? "Changes applied" : "- button 'Add'" }),
    createSession: async (o) => {
      options = o;
      return {
        sessionFile: undefined, dispose() {}, lastText: () => notes,
        async run(prompt) { prompts.push(prompt); onRun(dir, prompts.length); },
      };
    },
  });
  return { dir, agents, prompts, options: () => options };
}
const write = (dir: string, body: string) => writeFileSync(join(dir, "e2e", "tests", "d1.spec.ts"), body);

describe("verifier agent", () => {
  it("reviews rewrites in a fresh read-only session independent of test writing", async () => {
    const dir = projectDir();
    let options!: RoleSessionOptions;
    let prompt = "";
    const agent = createVerifierAgent({ projectDir: dir, budget: new Budget(join(dir, "usage.json"), 50),
      createSession: async (o) => {
        options = o;
        return { sessionFile: undefined, dispose() {}, lastText: () => "",
          async run(text) {
            prompt = text;
            const submit = o.customTools.find((tool) => tool.name === "submit_test_review")!;
            await submit.execute("review", { approved: true, reason: "Locator correction preserves persistence checks." }, undefined, undefined, {} as never);
          } };
      } });
    const result = await agent.reviewTests!({ spec: spec(), changes: [{ name: "d1.spec.ts", before: "before", after: "after" }], results: [] });
    expect(result.approved).toBe(true);
    expect(options).toMatchObject({ role: "spec", resume: false, writable: [], tools: ["submit_test_review"] });
    expect(options.systemPrompt).toContain("You did not write or triage these tests");
    expect(prompt).toContain("check, reload, still checked");
    expect(prompt).toContain('"before":"before"');
    expect(options.customTools.map((tool) => tool.name)).not.toContain("write");
  });
  it.each(["//169.254.169.254/latest", "/\\example.com", "/\n/example.com", "https://example.com"])(
    "rejects snapshot navigation outside the preview: %s", async (path) => {
      const v = verifierWith((dir) => write(dir, 'test("[D1] a")'));
      await v.agents.writeTests({ spec: spec(), ids: ["D1"] });
      const tool = v.options().customTools.find((tool) => tool.name === "page_snapshot")!;
      await expect(tool.execute("id", { path }, undefined, undefined, {} as never)).rejects.toThrow("app-relative");
    },
  );
  it("can write only tests, has no shell, and starts fresh", async () => {
    const v = verifierWith((dir) => write(dir, 'test("[D1] a")'));
    await v.agents.writeTests({ spec: spec(), ids: ["D1"] });
    expect(v.options()).toMatchObject({
      role: "verifier", resume: false, root: v.dir,
      readable: [join(v.dir, "app"), join(v.dir, "e2e")], writable: [join(v.dir, "e2e", "tests")],
    });
    expect(v.options().tools).toEqual(["read", "write", "edit", "page_snapshot", "app_logs", "db_query", "db_schema"]);
    expect(v.prompts[0]).toContain("APP_SOURCE_MARKER");
    expect(v.prompts[0]).toContain("button 'Add'");
    expect(v.options().finished?.()).toBe(true);
  });
  it("reminds once about deliverables left without a test", async () => {
    const v = verifierWith(() => {});
    await v.agents.writeTests({ spec: spec(), ids: ["D1"] });
    expect(v.prompts).toHaveLength(2);
    expect(v.prompts[1]).toContain("D1");
  });
  it("measures whether triage changed a test instead of trusting the model", async () => {
    const failures = [{ id: "D1", status: "fail" as const, evidence: "boom" }];
    const untouched = verifierWith(() => {});
    await expect(untouched.agents.triage({ spec: spec(), failures }))
      .resolves.toEqual({ testsChanged: false, notes: "the app is wrong" });
    const edited = verifierWith((dir) => write(dir, "fixed"));
    await expect(edited.agents.triage({ spec: spec(), failures })).resolves.toMatchObject({ testsChanged: true });
    expect(readFileSync(join(edited.dir, ".builder", "triage.log"), "utf8")).toContain("the app is wrong");
  });
  it("does not send unexplained verifier exhaustion back to the builder", async () => {
    const v = verifierWith(() => {}, "");
    await expect(v.agents.triage({ spec: spec(), failures: [{ id: "D1", status: "fail", evidence: "timeout" }] }))
      .rejects.toThrow("without a diagnosis or test correction");
  });
});

describe("queryDatabase", () => {
  it("runs as the read-only role", async () => {
    let args: string[] = [];
    await queryDatabase("/p", "select 1", async (_d, a) => { args = a; return { code: 0, output: "1" }; });
    expect(args).toEqual(["exec", "-T", "-e", "PGPASSWORD=reader", "-e",
      "PGOPTIONS=-c default_transaction_read_only=on -c statement_timeout=5000 -c lock_timeout=1000", "db",
      "psql", "-X", "-v", "ON_ERROR_STOP=1", "-h", "127.0.0.1", "-U", "reader", "-d", "app_test", "-c", "select 1"]);
  });
  it("refuses psql commands, which can run a shell or switch user", async () => {
    await expect(queryDatabase("/p", "\\! id", async () => ({ code: 0, output: "" }))).rejects.toThrow("SQL only");
  });
  it("does not return SQL failures as successful tool results", async () => {
    await expect(queryDatabase("/p", "drop table habits", async () => ({ code: 1, output: "permission denied" })))
      .rejects.toThrow("permission denied");
  });
});
