import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createBuilderAgent } from "./agents/builder.ts";
import { createSpecAgent } from "./agents/spec.ts";
import { createVerifierAgent } from "./agents/verifier.ts";
import type { Agents, UI } from "./agents/types.ts";
import { Budget, BudgetExhausted } from "./budget.ts";
import { config } from "./config.ts";
import { handleMessage } from "./pipeline.ts";
import { createProject } from "./sandbox/project.ts";
import { loadSpec, loadState } from "./state.ts";
import type { Spec } from "./types.ts";
import type { ToolEvent } from "./tools/registry.ts";
import { runBasicChecks } from "./verify/basic.ts";
import { missingTests, removeTests, runTests } from "./verify/runner.ts";
import { renderResults } from "./verify/stage.ts";
import { ProjectActivity } from "./review/activity.ts";
import { ProjectQueue } from "./review/queue.ts";
import { startReviewServer } from "./review/server.ts";
import { PreviewSupervisor } from "./preview/supervisor.ts";
import { captureSource } from "./preview/source.ts";
import { prepareBackend } from "./backend/recipes.ts";
import { ReferenceStore, importReferencePath } from "./references/store.ts";

if (!process.env.OPENROUTER_API_KEY) {
  console.error("OPENROUTER_API_KEY is not set. Put it in .env and start with: npm start -- <project>");
  process.exit(1);
}

const { dir } = createProject(process.argv[2] ?? "app");
const budget = new Budget(resolve("workspaces", ".usage.json"), config.dailyRequestLimit);
const activity = new ProjectActivity(dir);
const preview = new PreviewSupervisor({ dir, activity });
const references = new ReferenceStore(dir);
const reviewPort = Number(process.env.REVIEW_PORT ?? 3030);
if (!Number.isInteger(reviewPort) || reviewPort < 1024 || reviewPort > 65535) throw new Error("REVIEW_PORT must be between 1024 and 65535.");
const review = await startReviewServer({
  store: activity, projectDir: dir, port: reviewPort, references,
  onReferenceImported: (reference) => activity.publish({ type: "reference.imported", message: `${reference.id}: ${reference.name}` }),
});
const rl = createInterface({ input: process.stdin, output: process.stdout });
let answer: ((text: string | null) => void) | undefined;
let inputClosed = false;

// Reserve terminal lines for an active approval/question; other input enters the work queue.
function read(prompt: string): Promise<string | null> {
  if (inputClosed) return Promise.resolve(null);
  process.stdout.write(prompt);
  return new Promise((resolve) => { answer = resolve; });
}

const ui: UI = {
  say(text) {
    console.log(`\n${text}`);
    activity.publish({ type: "message", message: text.slice(-6000) });
  },
  async ask(question, fallback) {
    activity.publish({ type: "task.question", message: `${question}\nAnswer in the terminal. Default: ${fallback}` });
    const text = await read(`\n${question}\n[Enter = ${fallback}] > `);
    if (text === null) throw new Error("Input closed before the question was answered.");
    return text.trim() || fallback;
  },
  async confirm(text) { return (await read(`\n${text} [yes/no] > `))?.trim().toLowerCase() === "yes"; },
};

const onTool = (line: string) => console.log(`  · ${line}`);
const onEvent = (event: ToolEvent) => {
  if (event.role === "builder" && ["tool.completed", "tool.failed"].includes(event.type)) preview.observe();
  activity.publish({ type: event.type, role: event.role, revision: preview.revision(), message: event.tool ?? event.capability });
};
const onScreenshot = ({ data, revision, role }: { data: string; revision: string; role: "builder" | "verifier" }) => {
  const base = join(dir, ".builder", "screenshots");
  mkdirSync(base, { recursive: true });
  const name = `${role}-${randomUUID()}.png`;
  writeFileSync(join(base, name), Buffer.from(data, "base64"));
  activity.setScreenshot({ url: `/screenshots/${name}`, revision, role });
};
const agents: Agents = {
  spec: createSpecAgent({ projectDir: dir, budget }),
  build: createBuilderAgent({ projectDir: dir, budget, onTool, onEvent, preview, onScreenshot }),
  ...createVerifierAgent({ projectDir: dir, budget, onTool, onEvent, onScreenshot,
    revision: () => captureSource(join(dir, "app")).revision }),
};
const tests = {
  missing: (project: string, spec: Spec) => missingTests(join(project, "e2e"), spec),
  remove: (project: string, ids: string[]) => removeTests(join(project, "e2e"), ids),
  run: runTests,
};
const used = () => `${budget.used()}/${budget.limit} model requests used today`;

// Serialize CLI messages and browser feedback through the existing approval pipeline.
async function execute(message: string): Promise<void> {
  try {
    if (message.trim() === "/import") throw new Error("Usage: /import <local file path>");
    if (message.trim().startsWith("/import ")) {
      let path = message.trim().slice("/import ".length).trim();
      if ((path.startsWith('"') && path.endsWith('"')) || (path.startsWith("'") && path.endsWith("'"))) path = path.slice(1, -1);
      const imported = await importReferencePath(references, path);
      ui.say(`Imported ${imported.id}: ${imported.name} (${imported.kind}). Ask in your next prompt to use this reference.`);
      activity.publish({ type: "reference.imported", message: `${imported.id}: ${imported.name}` });
      return;
    }
    if (message.trim() === "/references") {
      ui.say(references.list().map((reference) => `${reference.id}: ${reference.name} (${reference.kind})`).join("\n") || "No references imported. Use /import <local path> or the review page.");
      return;
    }
    if (message.trim() === "/status") {
      const state = loadState(dir);
      const spec = loadSpec(dir);
      console.log(`stage: ${state.stage}, ${used()}`);
      if (spec) console.log(renderResults(spec, state.results));
      return;
    }
    if (message.trim() === "/preview") {
      await preview.refresh();
      console.log(`Live preview: ${preview.url}\nReview: ${review.url}`);
      return;
    }
    await handleMessage({
      dir, agents, ui, tests, prepare: prepareBackend,
      checks: async (project) => {
        await preview.refresh().catch(() => {});
        const checked = await runBasicChecks(project);
        preview.observe();
        return checked;
      },
      onEvent: (event) => activity.publish({ ...event, revision: captureSource(join(dir, "app")).revision }),
    }, message);
  } catch (error) {
    const detail = error instanceof BudgetExhausted ? `${error.message} Type 'continue' after that.` : (error as Error).message;
    ui.say(`Error: ${detail}`);
    activity.publish({ type: "task.failed", message: detail });
  } finally {
    if (!message.trim().startsWith("/") && loadState(dir).specVersion > 0) await preview.refresh().catch(() => {});
    console.log(`\n(${used()})\n> `);
  }
}

const queue = new ProjectQueue(activity, execute);
console.log(`Project: ${dir} (${used()})\nReview: ${review.url}\nLive preview: ${preview.url}`);
console.log("Describe the app. Commands: continue, /status, /preview, /import <local path>, /references, /exit. Browser feedback is queued; approvals stay in this terminal.");
if (loadState(dir).specVersion > 0) preview.observe();
queue.wake();

await new Promise<void>((resolve) => {
  rl.on("line", (line) => {
    if (line.trim() === "/exit") rl.close();
    else if (answer) { const receive = answer; answer = undefined; receive(line); }
    else queue.enqueue(line);
  });
  rl.on("close", () => {
    inputClosed = true;
    answer?.(null);
    answer = undefined;
    resolve();
  });
});
await queue.close();
await preview.close();
await review.close();
