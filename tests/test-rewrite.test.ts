import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { verifyDeliverables } from "../src/verify/stage.ts";
import type { Deps } from "../src/pipeline.ts";
import type { Result } from "../src/types.ts";
import { fakeAgents, fakeUI, projectDir } from "./fakes.ts";
import { spec } from "./helpers.ts";

const failure: Result[] = [{ id: "D1", status: "fail", evidence: "Original locator could not find the toggle." }];
const passed: Result[] = [{ id: "D1", status: "pass", evidence: "" }];
const testSource = (label: string) => `import { test, expect } from "../fixtures";\r\n
test("[D1] persists the checked habit", async ({page}) => {
  await page.getByRole("button", {name: "${label}"}).click();
  await expect(page.getByText("Habit complete")).toBeVisible();
  await page.reload();
  await expect(page.getByText("Habit complete")).toBeVisible();
});\n`;

// Exercise rewrite acceptance against actual before/after source bytes and fake browser verdicts.
function setup() {
  const dir = projectDir();
  const tests = join(dir, "e2e", "tests");
  mkdirSync(tests, { recursive: true });
  const path = join(tests, "d1.spec.ts");
  const original = testSource("Mark");
  const rewritten = testSource("Check");
  writeFileSync(path, original);
  const agents = fakeAgents([spec()]).agents;
  agents.triage = vi.fn(async () => { writeFileSync(path, rewritten); return { testsChanged: true, notes: "Corrected toggle locator." }; });
  agents.reviewTests = vi.fn(async () => ({ approved: true, reason: "The locator change preserves the approved persistence check." }));
  const run = vi.fn(async () => run.mock.calls.length === 1 ? structuredClone(failure) : structuredClone(passed));
  const deps: Deps = { dir, agents, ui: fakeUI().ui, checks: async () => ({ ok: true, url: "http://localhost" }),
    tests: { missing: () => [], remove() {}, run } };
  const reports = () => readdirSync(join(dir, ".builder", "verification"), { withFileTypes: true }).filter((entry) => entry.isDirectory())
    .map((entry) => ({ dir: join(dir, ".builder", "verification", entry.name), report: JSON.parse(readFileSync(join(dir, ".builder", "verification", entry.name, "report.json"), "utf8")) }));
  return { deps, dir, path, original, rewritten, run, reports };
}

describe("independent test rewrite acceptance", () => {
  it("archives exact original bytes/results and accepts only independently reviewed rewrites", async () => {
    const s = setup();
    const result = await verifyDeliverables(s.deps, spec());
    expect(result[0]).toMatchObject({ status: "pass" });
    expect(result[0]?.evidence).toContain("independent review");
    expect(result[0]?.evidence).toContain(failure[0]!.evidence);
    expect(s.deps.agents.reviewTests).toHaveBeenCalledWith({ spec: spec(), results: failure,
      changes: [{ name: "d1.spec.ts", before: s.original, after: s.rewritten }] });
    const { dir, report } = s.reports()[0]!;
    expect(readFileSync(join(dir, "before", "d1.spec.ts"), "utf8")).toBe(s.original);
    expect(readFileSync(join(dir, "after", "d1.spec.ts"), "utf8")).toBe(s.rewritten);
    expect(report.originalResults).toEqual(failure);
    expect(report.rerunResults).toEqual(passed);
    expect(report.finalResults).toEqual(result);
    expect(report.review).toMatchObject({ approved: true });
    expect(report.sourceRevision).toBeTypeOf("string");
  });

  it("keeps rejected rewrites unaccepted on later passing runs", async () => {
    const s = setup();
    s.deps.agents.reviewTests = vi.fn(async () => ({ approved: false, reason: "The rewritten locator changes the intended interaction." }));
    const first = await verifyDeliverables(s.deps, spec());
    expect(first[0]).toMatchObject({ status: "untested" });
    expect(first[0]?.evidence).toMatch(/^Test rewrite not accepted:/);
    const resumed = await verifyDeliverables(s.deps, spec());
    expect(resumed[0]?.status).toBe("untested");
    expect(s.deps.agents.triage).toHaveBeenCalledOnce();
    expect(s.deps.agents.reviewTests).toHaveBeenCalledTimes(2);
  });

  it("fails closed when no independent reviewer exists or its request fails", async () => {
    const missing = setup();
    missing.deps.agents.reviewTests = undefined;
    expect((await verifyDeliverables(missing.deps, spec()))[0]).toMatchObject({ status: "untested" });
    const broken = setup();
    broken.deps.agents.reviewTests = vi.fn(async () => { throw new Error("provider request limit"); });
    const result = await verifyDeliverables(broken.deps, spec());
    expect(result[0]?.status).toBe("untested");
    expect(result[0]?.evidence).toContain("Independent review could not finish");
  });

  it("rejects removed assertions before a reviewer can approve them", async () => {
    const s = setup();
    s.deps.agents.triage = async () => {
      writeFileSync(s.path, s.rewritten.replace('  await expect(page.getByText("Habit complete")).toBeVisible();', ""));
      return { testsChanged: true, notes: "Removed an assertion." };
    };
    const result = await verifyDeliverables(s.deps, spec());
    expect(result[0]?.status).toBe("untested");
    expect(result[0]?.evidence).toContain("assertion count decreased");
    expect(s.deps.agents.reviewTests).not.toHaveBeenCalled();
  });

  it("rejects constant assertions even when the browser reports success", async () => {
    const s = setup();
    s.deps.agents.triage = async () => {
      writeFileSync(s.path, s.rewritten.replaceAll('expect(page.getByText("Habit complete"))', "expect(true)"));
      return { testsChanged: true, notes: "Changed assertions." };
    };
    expect((await verifyDeliverables(s.deps, spec()))[0]?.status).toBe("untested");
    expect(s.deps.agents.reviewTests).not.toHaveBeenCalled();
  });

  it("detects rewrites even when triage falsely reports no changes", async () => {
    const s = setup();
    s.deps.agents.triage = async () => { writeFileSync(s.path, s.rewritten); return { testsChanged: false, notes: "No changes." }; };
    expect((await verifyDeliverables(s.deps, spec()))[0]?.status).toBe("pass");
    expect(s.run).toHaveBeenCalledTimes(2);
    expect(s.deps.agents.reviewTests).toHaveBeenCalledOnce();
  });

  it("does not rerun unchanged tests based on the agent's claim", async () => {
    const s = setup();
    s.deps.agents.triage = async () => ({ testsChanged: true, notes: "Claimed a change." });
    expect(await verifyDeliverables(s.deps, spec())).toEqual(failure);
    expect(s.run).toHaveBeenCalledOnce();
    expect(s.reports()[0]?.report.finalResults).toEqual(failure);
  });

  it("does not turn infrastructure failures into model triage or app repair", async () => {
    const s = setup();
    const environment: Result[] = [{ id: "D1", status: "fail", evidence: "Could not install the test packages: ENOTFOUND" }];
    s.run.mockResolvedValue(environment);
    expect(await verifyDeliverables(s.deps, spec())).toEqual(environment);
    expect(s.deps.agents.triage).not.toHaveBeenCalled();
    expect(s.deps.agents.reviewTests).not.toHaveBeenCalled();
    expect(s.reports()[0]?.report).toMatchObject({ originalResults: environment, finalResults: environment,
      triageSkipped: [{ kind: "environment" }] });
  });

  it("does not silently truncate oversized review input", async () => {
    const s = setup();
    const large = `${s.rewritten}\n/*${"x".repeat(170_000)}*/`;
    s.deps.agents.triage = async () => { writeFileSync(s.path, large); return { testsChanged: true, notes: "Large change." }; };
    const result = await verifyDeliverables(s.deps, spec());
    expect(result[0]?.status).toBe("untested");
    expect(result[0]?.evidence).toContain("independent review limit");
    expect(s.deps.agents.reviewTests).not.toHaveBeenCalled();
    expect(readFileSync(join(s.reports()[0]!.dir, "after", "d1.spec.ts"), "utf8")).toBe(large);
  });

  it("invalidates approval if source changes during review", async () => {
    const s = setup();
    s.deps.agents.reviewTests = async () => {
      writeFileSync(s.path, s.rewritten.replaceAll('expect(page.getByText("Habit complete"))', "expect(true)"));
      return { approved: true, reason: "Approved before concurrent changes." };
    };
    const result = await verifyDeliverables(s.deps, spec());
    expect(result[0]?.status).toBe("untested");
    expect(result[0]?.evidence).toContain("changed during execution or independent review");
    expect((await verifyDeliverables(s.deps, spec()))[0]?.status).toBe("untested");
  });
});
