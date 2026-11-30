import { describe, expect, it } from "vitest";
import { emptyTestTables, resetTestApp } from "../src/sandbox/testApp.ts";
import { projectDir } from "./fakes.ts";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { saveSpec } from "../src/state.ts";
import { spec } from "./helpers.ts";

function fakeExec(pushOutput = "[✓] Changes applied") {
  const calls: string[] = [];
  const exec = async (_dir: string, args: string[]) => {
    const line = args.join(" ");
    calls.push(line);
    return { code: 0, output: line.includes("drizzle-kit") ? pushOutput : "" };
  };
  return { exec, calls };
}

describe("resetTestApp", () => {
  it("does not apply the starter schema to a database-free application", async () => {
    const dir = projectDir();
    saveSpec(dir, spec([], { backendRequirements: { dataModel: "none", transactions: false, uploads: false, realtime: false, backgroundJobs: false, services: [] } }));
    const f = fakeExec("schema failure");
    await resetTestApp(dir, f.exec);
    expect(f.calls.some((call) => call.includes("drizzle-kit"))).toBe(false);
    expect(f.calls.some((call) => call.includes("psql"))).toBe(false);
    expect(f.calls.at(-1)).toBe("up -d --wait --force-recreate web-test");
  });
  it("recreates only the test database, applies the schema and starts the test server", async () => {
    const f = fakeExec();
    await resetTestApp(projectDir(), f.exec);
    const all = f.calls.join("\n");
    expect(all).toContain("DROP DATABASE IF EXISTS app_test WITH (FORCE)");
    expect(all).not.toMatch(/DROP DATABASE IF EXISTS app\b(?!_test)/);
    expect(all).toMatch(/run --rm -T -e DATABASE_URL=\S+\/app_test shell npx --no-install drizzle-kit push --force/);
    expect(f.calls.at(-1)).toBe("up -d --wait --force-recreate web-test");
  });
  it("fails if the schema did not apply", async () => {
    await expect(resetTestApp(projectDir(), fakeExec("severity: ERROR").exec)).rejects.toThrow("severity: ERROR");
  });
  it("clears test uploads between files without deleting preview uploads", async () => {
    const dir = projectDir();
    for (const folder of ["uploads", "test-uploads"]) {
      mkdirSync(join(dir, ".builder", folder), { recursive: true });
      writeFileSync(join(dir, ".builder", folder, "file.txt"), "data");
    }
    await emptyTestTables(dir, fakeExec().exec);
    expect(existsSync(join(dir, ".builder", "test-uploads", "file.txt"))).toBe(false);
    expect(existsSync(join(dir, ".builder", "uploads", "file.txt"))).toBe(true);
  });
});
