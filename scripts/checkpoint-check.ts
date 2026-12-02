import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject } from "../src/sandbox/project.ts";
import { compose } from "../src/sandbox/docker.ts";
import { createCheckpoints } from "../src/checkpoints/controller.ts";
import { ensureTestPackages } from "../src/verify/runner.ts";
import { loadCheckpoints, saveSpec } from "../src/state.ts";
import type { Spec } from "../src/types.ts";

const root = mkdtempSync(join(tmpdir(), "checkpoint-smoke-"));
const { dir, appDir, e2eDir } = createProject(`checkpoint-${Date.now()}`, root);
const spec: Spec = {
  idea: "A browser-local note", areas: [], needsAccounts: false, constraints: [], notBuilding: [],
  backendRequirements: { dataModel: "none", transactions: false, uploads: false, realtime: false, backgroundJobs: false, services: [] },
  deliverables: [
    { id: "D1", does: "Save a note", source: "said", check: "Enter a note and see it" },
    { id: "D2", does: "Retain the note", source: "said", check: "Reload and see the note" },
  ],
  steps: [
    { id: "S1", objective: "Save a note", deliverableIds: ["D1"], dependsOn: [], expectedBehavior: "Note appears", check: "behavior" },
    { id: "S2", objective: "Retain the note", deliverableIds: ["D2"], dependsOn: ["S1"], expectedBehavior: "Survives reload", check: "behavior" },
  ],
};
const page = (persist: boolean) => `"use client";
import { useEffect, useState } from "react";
export default function Home() {
  const [draft, setDraft] = useState("");
  const [note, setNote] = useState("");
  const [ready, setReady] = useState(false);
  useEffect(() => { ${persist ? 'setNote(localStorage.getItem("note") ?? "");' : ""} setReady(true); }, []);
  return <main><label>Note<input value={draft} onChange={e => setDraft(e.target.value)} /></label>
    <button disabled={!ready} onClick={() => { setNote(draft); ${persist ? 'localStorage.setItem("note", draft);' : ""} }}>Save</button>
    <p role="status">{note}</p></main>;
}
`;

// Execute the real gate and expose only its bounded check evidence.
async function finish(controller: ReturnType<typeof createCheckpoints>, id: string) {
  const result = await controller.tool.execute("smoke", { step_id: id, summary: "Smoke fixture implementation" }, undefined, undefined, {} as never);
  const text = result.content.find(item => item.type === "text");
  const feedback = JSON.parse(text?.type === "text" ? text.text : "{}");
  console.log(JSON.stringify({ step: id, status: feedback.status, checks: feedback.checks }));
  return feedback;
}

try {
  saveSpec(dir, spec);
  mkdirSync(join(e2eDir, "tests"), { recursive: true });
  writeFileSync(join(e2eDir, "tests", "notes.spec.ts"), `import { test, expect } from "../fixtures";
    test("[D1] save a note", async ({ page }) => {
      await page.goto("/"); await page.getByLabel("Note").fill("Example");
      await page.getByRole("button", { name: "Save" }).click();
      await expect(page.getByRole("status")).toHaveText("Example");
    });
    test("[D2] retain a note", async ({ page }) => {
      await page.goto("/"); await page.getByLabel("Note").fill("Retained");
      await page.getByRole("button", { name: "Save" }).click(); await page.reload();
      await expect(page.getByRole("status")).toHaveText("Retained");
    });`);
  writeFileSync(join(appDir, "src/app/page.tsx"), page(false) + "\nconst invalid: string = 123;\n");
  const controller = createCheckpoints({ projectDir: dir, spec, changes: null, repair: false, onProgress: console.log });
  assert.equal((await finish(controller, "S1")).status, "failed");
  assert.equal(controller.status().next_step, "S1");
  await assert.rejects(finish(controller, "S2"), /locked/);
  await ensureTestPackages(dir);
  writeFileSync(join(appDir, "src/app/page.tsx"), page(false));
  assert.equal((await finish(controller, "S1")).status, "passed");
  writeFileSync(join(appDir, "src/app/page.tsx"), page(true));
  assert.equal((await finish(controller, "S2")).status, "passed");
  assert.equal(controller.complete(), true);
  assert.equal(loadCheckpoints(dir)?.steps[0].attempts.length, 2);
  console.log("Checkpoint smoke passed: type failure, repair, focused browser checks, and persistence regression.");
} finally {
  await compose(dir, ["down", "--volumes", "--remove-orphans"], { timeoutMs: 60_000 });
  rmSync(root, { recursive: true, force: true });
}
