import { describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { reviewExternalTestChanges, verifyDeliverables } from "../src/verify/stage.ts";
import { handleMessage } from "../src/pipeline.ts";
import { loadState } from "../src/state.ts";
import type { Result } from "../src/types.ts";
import { fakeAgents, fakeChecks, fakeTests, fakeUI, projectDir } from "./fakes.ts";
import { area, spec } from "./helpers.ts";

const settled = spec([area("users", { builtDifferently: false })]);
const pass: Result[] = [{ id: "D1", status: "pass", evidence: "" }];
const fail: Result[] = [{ id: "D1", status: "fail", evidence: "streak shows 0" }];
const untested: Result[] = [{ id: "D1", status: "untested", evidence: "no test" }];

async function drive(o: { runs: Result[][]; testsChanged?: boolean; missing?: string[] }) {
  const dir = projectDir();
  mkdirSync(join(dir, "e2e", "tests"), { recursive: true });
  const source = (label: string) => `import { test, expect } from "../fixtures";\ntest("[D1] persists", async ({page}) => {
    await page.getByRole("button", {name: "${label}"}).click();
    await expect(page.getByText("Habit complete")).toBeVisible();
    await page.reload();
    await expect(page.getByText("Habit complete")).toBeVisible();
  });`;
  writeFileSync(join(dir, "e2e", "tests", "d1.spec.ts"), source("Mark"));
  const fake = fakeAgents([settled]);
  let triaged = 0;
  fake.agents.triage = async () => {
    triaged++;
    if (o.testsChanged) writeFileSync(join(dir, "e2e", "tests", "d1.spec.ts"), source("Check"));
    return { testsChanged: !!o.testsChanged, notes: "looked" };
  };
  fake.agents.reviewTests = async () => ({ approved: true, reason: "Locator corrected; persistence assertions are preserved." });
  const written: string[][] = [];
  fake.agents.writeTests = async ({ ids }) => { written.push(ids); };
  const tests = fakeTests(o.runs, o.missing);
  const checks = fakeChecks();
  const { ui, said } = fakeUI();
  await handleMessage({ dir, agents: fake.agents, ui, checks: checks.checks, tests }, "tracker");
  return { state: loadState(dir), fake, said: said.join("\n"), written, tests, checks, triaged: () => triaged };
}

describe("verify stage", () => {
  it("writes missing tests, and says done only when everything passes", async () => {
    const r = await drive({ runs: [pass], missing: ["D1"] });
    expect(r.written).toEqual([["D1"]]);
    expect(r.state).toMatchObject({ stage: "done", results: pass });
    expect(r.said).toMatch(/Done.*\n.*D1.*pass/);
    expect(r.triaged()).toBe(0);
  });
  it("reruns once without building when triage corrected a test", async () => {
    const r = await drive({ runs: [fail, pass], testsChanged: true });
    expect(r.tests.runs()).toBe(2);
    expect(r.fake.builds()).toBe(1);
    expect(r.state.stage).toBe("done");
    expect(r.state.results[0]!.evidence).toContain("independent review");
    expect(r.said).toMatch(/D1.*pass\n.*independent review/);
  });
  it("sends app failures to the builder with evidence, then checks again", async () => {
    const r = await drive({ runs: [fail, pass] });
    expect(r.fake.buildInputs[1]!.failure).toContain("streak shows 0");
    expect(r.checks.runs()).toBe(2);
    expect(r.state.stage).toBe("done");
  });
  it("stops after 3 fix rounds, lists statuses and never says done", async () => {
    const r = await drive({ runs: [fail] });
    expect(r.fake.builds()).toBe(4);
    expect(r.state).toMatchObject({ stage: "verify", round: 3 });
    expect(r.said).toMatch(/D1.*fail/);
    expect(r.said).not.toContain("Done");
  });
  it("does not blame the builder for deliverables that could not be tested", async () => {
    const r = await drive({ runs: [untested] });
    expect(r.fake.builds()).toBe(1);
    expect(r.state.stage).toBe("verify");
    expect(r.said).toMatch(/D1.*untested/);
    expect(r.said).not.toContain("Done");
  });
});


// Keep external repair tests on real archived source rather than caller-supplied approval flags.
function externalRepair() {
  const dir = projectDir();
  const original = join(dir, "original-tests");
  const tests = join(dir, "e2e", "tests");
  mkdirSync(original, { recursive: true }); mkdirSync(tests, { recursive: true }); mkdirSync(join(dir, "app"));
  const source = (label: string) => `import {test,expect} from "../fixtures"; test("[D1] persists",async({page})=>{await page.getByRole("button",{name:"${label}"}).click();await expect(page.getByText("Saved")).toBeVisible();await page.reload();await expect(page.getByText("Saved")).toBeVisible();});`;
  writeFileSync(join(original, "d1.spec.ts"), source("Mark"));
  writeFileSync(join(tests, "d1.spec.ts"), source("Check"));
  writeFileSync(join(dir, "app", "code.ts"), "original source");
  const agents = fakeAgents([settled]).agents;
  const review = vi.fn(async () => ({ approved: true, reason: "Selector corrected; behavior and persistence checks retained." }));
  agents.reviewTests = review;
  const deps = { dir, agents, ui: fakeUI().ui, checks: fakeChecks().checks, tests: fakeTests([pass]) };
  return { dir, original, tests, source, review, deps };
}

describe("operator test repair review", () => {
  it("reuses review only for identical source, tests and supporting evidence", async () => {
    const p = externalRepair();
    const support = [{ name: "host fixture", before: "", after: "fixture v1" }];
    expect((await reviewExternalTestChanges(p.deps, settled, p.original, fail, support)).approved).toBe(true);
    await reviewExternalTestChanges(p.deps, settled, p.original, fail, support);
    expect(p.review).toHaveBeenCalledTimes(1);
    writeFileSync(join(p.dir, "app", "code.ts"), "changed source");
    await reviewExternalTestChanges(p.deps, settled, p.original, fail, support);
    expect(p.review).toHaveBeenCalledTimes(2);
    await reviewExternalTestChanges(p.deps, settled, p.original, fail, [{ ...support[0], after: "fixture v2" }]);
    expect(p.review).toHaveBeenCalledTimes(3);
  });

  it("rejects mid-review source changes and keeps the observed suite behind review", async () => {
    const p = externalRepair();
    p.review.mockImplementationOnce(async () => {
      writeFileSync(join(p.tests, "d1.spec.ts"), p.source("Another selector"));
      return { approved: true, reason: "Original candidate accepted." };
    });
    const rejected = await reviewExternalTestChanges(p.deps, settled, p.original, fail);
    expect(rejected).toMatchObject({ approved: false, reason: expect.stringContaining("changed during") });
    p.deps.agents.reviewTests = async () => ({ approved: false, reason: "Current tests have not been independently accepted." });
    const results = await verifyDeliverables(p.deps, settled);
    expect(results[0]).toMatchObject({ status: "untested", evidence: expect.stringContaining("Test rewrite not accepted") });
  });
});
