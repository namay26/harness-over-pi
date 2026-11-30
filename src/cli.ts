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
import { createProject, projectPath } from "./sandbox/project.ts";
import { bindStateStore, loadSpec, loadState, readJson } from "./state.ts";
import type { Spec } from "./types.ts";
import type { ToolEvent } from "./tools/registry.ts";
import { runBasicChecks } from "./verify/basic.ts";
import { missingTests, removeTests, runTests } from "./verify/runner.ts";
import { renderResults } from "./verify/stage.ts";
import { InteractionBroker } from "./review/interactions.ts";
import { ProjectActivity } from "./review/activity.ts";
import { ProjectQueue, type QueuedExecution } from "./review/queue.ts";
import { startReviewServer } from "./review/server.ts";
import { PreviewSupervisor } from "./preview/supervisor.ts";
import { captureSource } from "./preview/source.ts";
import { prepareBackend } from "./backend/recipes.ts";
import { usesManagedPostgres } from "./sandbox/database.ts";
import { ReferenceStore, importReferencePath } from "./references/store.ts";
import { RunStore } from "./runs/store.ts";
import { ProjectWorker } from "./runs/worker.ts";
import { executionFor } from "./runs/context.ts";
import { stopExecutionContainers } from "./sandbox/docker.ts";
import { DeploymentManager, type DeployConfig } from "./deploy/index.ts";
import { LearningPolicy } from "./learning/policy.ts";
import { finishOutcome, recoverOutcomes } from "./learning/recorder.ts";
import { listOutcomes, setOutcomeUserSignal } from "./learning/outcomes.ts";
import { buildOutcomeReport, renderOutcomeReport } from "./learning/reports.ts";
import { classifyTask } from "./orchestration/policy.ts";
import { VercelDeploymentManager, type VercelDeployConfig } from "./deploy/vercel.ts";
import { usesSupabase, requireSupabase, readSupabaseConfig, supabaseSchemaHash, writeSupabaseRuntime } from "./backend/supabase.ts";
import { freezeVerifiedArtifact, loadVerifiedArtifact } from "./runs/artifacts.ts";

const webOnly = process.argv.includes("--web");
const name = process.argv.slice(2).find((arg) => !arg.startsWith("--")) ?? "app";
const dir = projectPath(name);
const store = new RunStore(dir);
const worker = new ProjectWorker(store);
const unbindState = bindStateStore(dir, store, () => worker.token());
let shutdown: (() => Promise<void>) | undefined;
try {
  if (worker.recovered) {
    console.log("Recovering interrupted execution: stopping leftover project containers first.");
    await stopExecutionContainers(dir);
    worker.assert();
  }
  worker.recover();
  createProject(name);
  recoverOutcomes(store, worker.token());
  const learning = new LearningPolicy(store, () => worker.token());
  learning.refresh();
  const budget = new Budget(resolve("workspaces", ".usage.json"), config.dailyRequestLimit);
  const activity = new ProjectActivity(dir, { store, lease: () => worker.token() });
  const preview = new PreviewSupervisor({ dir, activity });
  const references = new ReferenceStore(dir);
  const interactions = new InteractionBroker({ onChange: (question) => activity.setQuestion(question) });
  activity.onAnswer = (id, text) => interactions.answer(id, text);
  const reviewPort = Number(process.env.REVIEW_PORT ?? 3030);
  if (!Number.isInteger(reviewPort) || reviewPort < 1024 || reviewPort > 65535) throw new Error("REVIEW_PORT must be between 1024 and 65535.");
  const review = await startReviewServer({
    store: activity, projectDir: dir, port: reviewPort, references, authorize: () => worker.assert(),
    onReferenceImported: (reference) => activity.publish({ type: "reference.imported", message: `${reference.id}: ${reference.name}` }),
  });
  const rl = webOnly ? undefined : createInterface({ input: process.stdin, output: process.stdout });
  const ui: UI = {
    say(text) {
      console.log(`\n${text}`);
      activity.addMessage("assistant", text);
    },
    async ask(question, fallback, kind = "question") {
      if (!webOnly) process.stdout.write(`\n${question}\n[Enter = ${fallback}] > `);
      return interactions.ask({ text: question, fallback, kind, signal: executionFor(dir)?.signal });
    },
    async confirm(text) {
      if (!webOnly) process.stdout.write(`\n${text} [yes/no] > `);
      return (await interactions.ask({ text, fallback: "no", kind: "confirmation", signal: executionFor(dir)?.signal })).trim().toLowerCase() === "yes";
    },
  };

  const onTool = (line: string) => console.log(`  · ${line}`);
  const onEvent = (event: ToolEvent) => {
    if (event.role === "builder" && ["tool.completed", "tool.failed"].includes(event.type)) preview.observe();
    activity.publish({ type: event.type, role: event.role, revision: preview.revision(), message: [event.tool ?? event.capability, event.route ? `route=${event.route}` : "", event.reason ?? ""].filter(Boolean).join(" · ") });
  };
  const onScreenshot = ({ data, revision, role }: { data: string; revision: string; role: "builder" | "verifier" }) => {
    const base = join(dir, ".builder", "screenshots");
    mkdirSync(base, { recursive: true });
    const name = `${role}-${randomUUID()}.png`;
    writeFileSync(join(base, name), Buffer.from(data, "base64"));
    activity.setScreenshot({ url: `/screenshots/${name}`, revision, role });
  };
  const agents: Agents = {
    spec: createSpecAgent({ projectDir: dir, budget, onEvent }),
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

  const deployment = new DeploymentManager({
    projectDir: dir,
    authorize: () => { worker.assert(); executionFor(dir)?.signal.throwIfAborted(); },
    journal: { get: (key) => store.getEffect(key), put: (key, value) => store.putEffect(key, value, worker.token()) },
  });

  // Require explicit operator configuration before any remote deployment action.
  function deploymentConfig(): (DeployConfig & { provider?: "ssh" }) | VercelDeployConfig {
    const value = readJson<(DeployConfig & { provider?: "ssh" }) | VercelDeployConfig>(join(dir, ".builder", "deploy.json"));
    if (!value) throw new Error("Deployment is unconfigured. See src/deploy/README.md and create .builder/deploy.json when a host is ready.");
    return value;
  }

  // Serialize CLI messages and browser feedback through the approval pipeline.
  async function execute(message: string, context: QueuedExecution): Promise<"waiting" | "complete" | void> {
    try {
      if (message.trim() === "/supabase status") {
        ui.say(`Current Supabase SQL hash: ${supabaseSchemaHash(dir)}`);
        const configured = readSupabaseConfig(dir);
        writeSupabaseRuntime(dir);
        for (const environment of ["development", "test", "production"] as const) console.log(`${environment}: ${configured[environment].url}, schema acknowledged: ${configured[environment].schemaHash === supabaseSchemaHash(dir)}`);
        console.log("Test-only setup SQL: .builder/runtime/supabase-test-reset.sql. Apply only to the disposable test project.");
        return;
      }
      if (/^\/learning(?:\s|$)/.test(message.trim())) {
        const action = message.trim().slice("/learning".length).trim();
        if (action === "rollback") ui.say(`Restored ${learning.rollback()}; automatic promotion is paused.`);
        else if (action === "baseline") { learning.baseline(); ui.say("Restored mvp-routes-v1; automatic promotion is paused."); }
        else if (action === "auto") { learning.automatic(); ui.say("Automatic evaluated policy promotion enabled."); }
        else if (action && action !== "policy") throw new Error("Usage: /learning [policy|rollback|baseline|auto]");
        else if (action === "policy") console.log(JSON.stringify(learning.status(), null, 2));
        else ui.say(renderOutcomeReport(buildOutcomeReport(listOutcomes(store))));
        return;
      }
      if (/^\/(?:accept|correct)(?:\s|$)/.test(message.trim())) {
        const [command, requested] = message.trim().split(/\s+/);
        const target = requested ?? listOutcomes(store).filter((item) => item.verified).at(-1)?.runId;
        if (!target) throw new Error("No verified output is available. Use /accept <run-id> or /correct <run-id>.");
        const updated = setOutcomeUserSignal(store, worker.token(), target, command === "/accept" ? "accepted" : "corrected");
        if (!updated) throw new Error("No recorded outcome for that run.");
        learning.refresh();
        ui.say(`Recorded ${updated.userSignal} for ${updated.runId}. Verification evidence is unchanged.`);
        return;
      }
      if (message.trim() === "/runs") {
        console.log(store.listRuns().map((run) => `${run.id} ${run.status} attempt=${run.attempt} ${run.message.slice(0, 100)}`).join("\n"));
        return;
      }
      if (["/deploy", "/deploy-status", "/rollback"].includes(message.trim())) {
        context.task = classifyTask(`Deployment ${message.trim()}`, loadSpec(dir));
        context.persist?.();
        const target = deploymentConfig();
        const action = message.trim();
        if (target.provider === "vercel") {
          const supabase = usesSupabase(dir);
          if (action === "/deploy" && !supabase && usesManagedPostgres(dir)) throw new Error("The managed local Postgres database cannot run on Vercel. Configure an external database or use the SSH target.");
          const production = supabase ? action === "/deploy" ? requireSupabase(dir, "production") : readSupabaseConfig(dir).production : undefined;
          const config = production ? { ...target, supabaseUrl: production.url, reviewedSchemaHash: production.schemaHash } : target;
          const vercel = new VercelDeploymentManager({ projectDir: dir, backend: supabase ? "supabase" : "external", storage: loadSpec(dir)?.backend?.storage,
            authorize: () => { worker.assert(); context.signal.throwIfAborted(); },
            journal: { get: (key) => store.getEffect(key), put: (key, record) => store.putEffect(key, record, worker.token()) },
          });
          const result = action === "/deploy" ? await vercel.deploy(loadVerifiedArtifact(dir, store), config, context.signal)
            : action === "/rollback" ? await vercel.rollback(config, context.signal) : await vercel.status(config, context.signal);
          ui.say(result ? `${result.stage}: ${result.revision} at ${result.url ?? result.deploymentUrl ?? "pending"}${result.healthy === undefined ? "" : ` (healthy: ${result.healthy})`}` : "No Vercel deployment recorded.");
        } else {
          if (usesSupabase(dir)) throw new Error("Supabase-backed apps currently deploy through the Vercel target. The SSH target manages local Postgres/storage.");
          const result = action === "/deploy" ? await deployment.deploy(loadVerifiedArtifact(dir, store), target, context.signal)
            : action === "/rollback" ? await deployment.rollback(target, context.signal) : await deployment.status(target, context.signal);
          ui.say(result ? `${result.stage}: ${result.revision} at ${result.url}${result.healthy === undefined ? "" : ` (healthy: ${result.healthy})`}` : "No deployment recorded.");
        }
        return;
      }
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
        if (state.task) console.log(`route: ${state.task.route}, checks: ${state.task.checks}, policy: ${state.task.policy}\n${state.task.reasons.join("\n")}`);
        if (state.failure) console.log(`recovery: ${state.failure.kind} -> ${state.failure.recovery}: ${state.failure.reason}`);
        if (spec) console.log(renderResults(spec, state.results));
        return;
      }
      if (message.trim() === "/preview") {
        await preview.refresh();
        console.log(`Live preview: ${preview.url}\nReview: ${review.url}`);
        return;
      }
      if (!process.env.OPENROUTER_API_KEY) throw new Error("OPENROUTER_API_KEY is not set. Put it in .env before starting model work.");
      const input = context.resuming && loadState(dir).runId === context.id ? "continue" : message;
      await handleMessage({
        dir, agents, ui, tests, prepare: (dir, spec) => prepareBackend(dir, spec, (note) => ui.say(note)), selectTask: (task) => learning.select(task),
        checks: async (project, mode) => {
          await preview.refresh().catch(() => {});
          const checked = await runBasicChecks(project, undefined, undefined, { mode });
          preview.observe();
          return checked;
        },
        onEvent: (event) => activity.publish({ ...event, revision: captureSource(join(dir, "app")).revision }),
        onVerified: async (spec, results, revision) => {
          const artifact = freezeVerifiedArtifact(dir, store, worker.token(), revision, spec, results);
          activity.publish({ type: "artifact.verified", revision: artifact.revision, message: artifact.id });
        },
      }, input);
      return context.task?.route === "discussion" || loadState(dir).stage === "done" ? "complete" : "waiting";
    } catch (error) {
      const detail = error instanceof BudgetExhausted ? `${error.message} Type 'continue' after that.` : (error as Error).message;
      ui.say(`Error: ${detail}`);
      throw error;
    } finally {
      if (!context.signal.aborted && context.task?.route !== "discussion" && !message.trim().startsWith("/") && loadState(dir).specVersion > 0) await preview.refresh().catch(() => {});
      console.log(`\n(${used()})\n> `);
    }
  }

  const queue = new ProjectQueue(activity, execute, {
    worker, projectDir: dir, cleanup: async () => { await preview.quiesce(); await stopExecutionContainers(dir); },
    onFinished: (run, context, status, error) => {
      if (!context.task && run.message.trim().startsWith("/")) return;
      finishOutcome(store, worker.token(), run, context, status, error);
      const promoted = learning.refresh();
      if (promoted) activity.publish({ type: "policy.promoted", message: `${promoted.id}: visual=${promoted.visualRoute}. Held-out routing replay passed; live quality is not measured.` });
    },
  });
  activity.onAction = (action) => queue.enqueue(action === "continue" ? "continue" : `/${action}`);
  shutdown = async () => { await queue.close(); interactions.close(); await preview.close(); await review.close(); };
  console.log(`Project: ${dir} (${used()})\nReview: ${review.url}\nLive preview: ${preview.url}`);
  if (!webOnly) console.log("Describe the app. Commands: continue, /status, /preview, /import <local path>, /references, /runs, /cancel, /deploy, /deploy-status, /rollback, /supabase status, /learning, /accept [run-id], /correct [run-id], /exit. Browser requests and answers are also available on the workspace page.");
  if (loadState(dir).specVersion > 0) preview.observe();
  queue.wake();

  await new Promise<void>((resolve) => {
    let closing = false;
    const finish = () => {
      if (closing) return;
      closing = true;
      process.off("SIGINT", finish);
      process.off("SIGTERM", finish);
      rl?.close();
      resolve();
    };
    process.once("SIGINT", finish);
    process.once("SIGTERM", finish);
    rl?.on("line", (line) => {
      if (line.trim() === "/exit") finish();
      else if (line.trim() === "/cancel") void queue.cancel().catch((error) => console.error(error.message));
      else {
        try {
          const pending = interactions.snapshot();
          if (pending) activity.answer(pending.id, line);
          else {
            if (!line.trim().startsWith("/")) activity.addMessage("user", line.trim() || "Continue saved work");
            queue.enqueue(line);
          }
        } catch (error) { console.error((error as Error).message); }
      }
    });
    rl?.once("close", finish);
  });
} finally {
  await shutdown?.();
  unbindState();
  worker.close();
  store.close();
}
