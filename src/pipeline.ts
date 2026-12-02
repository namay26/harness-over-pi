import { isResumeRequest } from "./orchestration/requests.ts";
// TypeScript owns the stages. Agents only draft and build.
import { describeSteps } from "./spec/steps.ts";
import type { Agents, UI, SpecTurn } from "./agents/types.ts";
import { diffSpec, isUnchanged, renderChanges, type SpecDiff } from "./spec/diff.ts";
import { pickQuestions } from "./spec/questions.ts";
import { loadDraft, loadSpec, loadState, saveDraft, saveSpec, saveState } from "./state.ts";
import type { Result, Spec, Stage, State } from "./types.ts";
import type { CheckResult } from "./verify/basic.ts";
import { renderResults, verifyDeliverables } from "./verify/stage.ts";
import type { ReviewEvent } from "./review/activity.ts";
import { describeBackend, withBackend } from "./backend/recommend.ts";
import { ReferenceStore } from "./references/store.ts";
import { validateReferenceSources } from "./references/sources.ts";
import { assertExecution, executionFor, runStep } from "./runs/context.ts";
import { join } from "node:path";
import { classifyTask, assessChanges, sourceBaseline, type TaskDecision } from "./orchestration/policy.ts";
import { classifyFailure } from "./orchestration/failures.ts";
import { captureSource } from "./preview/source.ts";

export interface Deps {
  dir: string;
  agents: Agents;
  ui: UI;
  checks: (dir: string, mode?: "full" | "visual") => Promise<CheckResult>;
  selectTask?: (task: TaskDecision) => TaskDecision;
  onEvent?: (event: Omit<ReviewEvent, "id" | "at">) => void;
  prepare?: (dir: string, spec: Spec) => Promise<void>;
  prepareEnvironment?: (environment: "development" | "test") => Promise<void>;
  onVerified?: (spec: Spec, results: Result[], revision: string) => Promise<void>;
  tests: {
    missing(dir: string, spec: Spec): string[];
    remove(dir: string, ids: string[]): void;
    run(dir: string, spec: Spec): Promise<Result[]>;
  };
}

const MAX_FIX_ROUNDS = 3;

export function renderSpec(spec: Spec): string {
  return [
    `Idea: ${spec.idea}`,
    "",
    "Deliverables:",
    ...spec.deliverables.flatMap((d) => [
      `  ${d.id}. ${d.does}${d.source === "assumed" ? " (assumed)" : ""}`,
      `      check: ${d.check}`,
      ...(d.sources ?? []).map((source) => `      source: ${source.referenceId} / ${source.locator}${source.quote ? ` / ${JSON.stringify(source.quote)}` : ""}`),
    ]),
    "",
    describeSteps(spec),
    "",
    "How I read it:",
    ...spec.areas.map((a) => `  ${a.area}: ${a.guess}`),
    "",
    `Not building: ${spec.notBuilding.join(", ") || "nothing listed"}`,
    ...describeBackend(spec),
    ...(spec.constraints.length ? [`Constraints: ${spec.constraints.join(", ")}`] : []),
  ].join("\n");
}

export async function handleMessage(deps: Deps, message: string): Promise<void> {
  const state = loadState(deps.dir);
  assertExecution(deps.dir);
  const execution = executionFor(deps.dir);
  if (execution) state.runId = execution.id;
  const text = message.trim();
  const resume = isResumeRequest(text);
  const previousTask = state.task ? structuredClone(state.task) : undefined;

  const chatId = execution?.chatId ?? "main";
  if (resume && (state.chatId ?? "main") !== chatId) throw new Error("Continue belongs to another chat. Open that chat, or send a new request here.");
  const before = state.stage;
  if (!resume) {
    const previous = loadSpec(deps.dir);
    const baseline = execution?.readOnly ? undefined : sourceBaseline(deps.dir);
    const verified = state.stage === "done" && !!previous && !!baseline && !!state.verifiedSource
      && JSON.stringify(baseline) === JSON.stringify(state.verifiedSource)
      && previous.deliverables.every((item) => state.results.some((result) => result.id === item.id && result.status === "pass"));
    const baseTask = classifyTask(text, previous, undefined, verified);
    const task = execution?.readOnly ? baseTask : deps.selectTask?.(baseTask) ?? baseTask;
    if (task.route === "discussion") {
      route(deps, state, task, false);
      const turn = await runStep(deps.dir, `discussion:${execution?.id ?? state.messages.length}`, () => deps.agents.spec({ messages: [...state.messages, text], previous, mode: "discussion" }));
      if (!turn.reply || turn.spec) throw new Error("Discussion requires a read-only reply; no application work was started.");
      deps.ui.say(turn.reply);
      return;
    }
    if (execution?.readOnly) throw new Error("This request needs the serialized implementation queue.");
    task.sourceBaseline = baseline;
    route(deps, state, task);
  } else if (state.task?.route === "discussion" && ["build", "checks", "verify"].includes(state.stage)) {
    const spec = loadSpec(deps.dir);
    if (!spec) throw new Error("Cannot resume implementation without an approved spec.");
    const request = state.messages.find(message => !isResumeRequest(message)) ?? `Build ${spec.idea}`;
    route(deps, state, { ...classifyTask(request, spec, spec), sourceBaseline: state.task.sourceBaseline,
      reasons: ["Restored implementation routing for the approved unfinished build."] });
  } else if (state.task) route(deps, state, state.task, false);
  else route(deps, state, classifyTask("continue", loadSpec(deps.dir)), true);
  if (resume) {
    saveState(deps.dir, state);
    const waiting = state.stage === "approval" ? loadDraft(deps.dir) : null;
    if (waiting) return approve(deps, state, waiting);
    if (["build", "checks", "verify"].includes(state.stage)) return build(deps, state);
    // A run stopped mid-draft (for example at the request limit) picks up from the saved messages.
    if (state.stage !== "spec" || state.messages.length === 0) {
      deps.ui.say("Nothing to continue.");
      return;
    }
  } else {
    state.chatId = chatId;
    state.messages.push(text);
    state.stage = "spec";
    saveState(deps.dir, state);
    deps.onEvent?.({ type: "stage.changed", stage: "spec" });
  }

  let spec = await draft(deps, state, before, previousTask);
  if (!spec) return;

  const questions = pickQuestions(spec, state.messages);
  if (questions.length > 0) {
    for (const q of questions) {
      const answer = await deps.ui.ask(`${q.question}\n  (the other option: ${q.other})`, q.guess);
      state.messages.push(`Question: ${q.question}\nAnswer: ${answer}`);
      saveState(deps.dir, state);
    }
    spec = await draft(deps, state, before, previousTask);
    if (!spec) return;
  }

  await approve(deps, state, spec, before);
}

/** Returns nothing when the spec agent only replied, which changes no stage. */
async function draft(deps: Deps, state: State, before: Stage, previousTask?: TaskDecision): Promise<Spec | undefined> {
  const previous = state.specVersion > 0 ? loadSpec(deps.dir) : null;
  let turn: SpecTurn;
  try {
    turn = await runStep(deps.dir, `spec:${state.specVersion}:${state.messages.length}`, () => deps.agents.spec({ messages: state.messages, previous }));
  } catch (error) {
    if (!executionFor(deps.dir)?.signal.aborted) recordFailure(deps, state, (error as Error).message, "build");
    throw error;
  }
  if (turn.spec) return withBackend(turn.spec);
  if (!turn.reply) throw new Error("The spec agent returned no spec or reply.");
  if (previousTask && ["approval", "build", "checks", "verify"].includes(before)) route(deps, state, previousTask);
  else if (state.task && !state.task.risks.some((risk) => ["deployment", "schema"].includes(risk))) route(deps, state, { ...state.task, route: "discussion", checks: "none", capabilityBudget: 2,
    reasons: [...state.task.reasons, "Planner answered without changing requirements."] }, false);
  deps.ui.say(turn.reply);
  state.messages.pop(); // a question is not part of what the app should do
  state.stage = before === "spec" ? "done" : before;
  saveState(deps.dir, state);
  return undefined;
}

async function approve(deps: Deps, state: State, first: Spec, before: Stage = state.stage): Promise<void> {
  let spec: Spec | undefined = withBackend(first);
  while (spec) {
    const sourceProblems = validateReferenceSources(spec, new ReferenceStore(deps.dir));
    if (sourceProblems.length) throw new Error(`Invalid reference sources: ${sourceProblems.join("; ")}`);
    const previous = state.specVersion > 0 ? loadSpec(deps.dir) : null;
    const diff = previous ? diffSpec(previous, spec) : null;
    const baseTask = classifyTask(state.task?.request ?? state.messages.at(-1) ?? "", previous, spec, state.task?.baselineVerified ?? false);
    const task = deps.selectTask?.(baseTask) ?? baseTask;
    task.sourceBaseline = state.task?.sourceBaseline;
    route(deps, state, task);
    saveDraft(deps.dir, spec);
    state.stage = "approval";
    saveState(deps.dir, state);
    deps.ui.say(diff ? `Proposed changes to the existing app:\n${renderChanges(diff)}${spec.steps ? `\n\n${describeSteps(spec)}` : ""}` : renderSpec(spec));

    const answer = (await deps.ui.ask("Approve? Enter to approve, type a correction, or 'no' to stop", "yes", "approval")).trim();
    if (["no", "n"].includes(answer.toLowerCase())) {
      recordFeedback(deps, "scopeCorrections");
      deps.ui.say("Not approved. Type a correction when you are ready.");
      return;
    }
    if (["yes", "y", ""].includes(answer.toLowerCase())) {
      recordFeedback(deps, "scopeApprovals");
      if (diff && isUnchanged(diff)) {
        const sources = (value: Spec) => JSON.stringify(value.deliverables.map((deliverable) => ({ id: deliverable.id, sources: deliverable.sources })));
        const sourcesChanged = previous && sources(previous) !== sources(spec);
        if (sourcesChanged) {
          saveSpec(deps.dir, spec);
          state.specVersion++;
        }
        enter(deps, state, before === "spec" || before === "approval" ? "done" : before);
        deps.ui.say(sourcesChanged ? "Updated source citations. App behavior is unchanged, so there is nothing to build."
          : "That changes nothing in the app, so there is nothing to build.");
        return;
      }
      accept(deps, state, spec, diff);
      deps.ui.say("Approved and saved. Building now; this takes a few minutes.");
      return build(deps, state);
    }
    recordFeedback(deps, "scopeCorrections");
    state.messages.push(answer);
    state.stage = "spec";
    saveState(deps.dir, state);
    spec = await draft(deps, state, before);
  }
}

function accept(deps: Deps, state: State, spec: Spec, diff: SpecDiff | null): void {
  saveSpec(deps.dir, spec);
  if (diff) deps.tests.remove(deps.dir, [...diff.changed, ...diff.removed].map((d) => d.id));
  state.specVersion++;
  Object.assign(state, { round: 0, lastFailure: null, failure: undefined, results: [], changes: diff ? renderChanges(diff) : null });
  enter(deps, state, "build");
}

/** Build, check and verify, sending failures back to the builder at most MAX_FIX_ROUNDS times. */
async function build(deps: Deps, state: State): Promise<void> {
  const spec = loadSpec(deps.dir);
  if (!spec) throw new Error("There is no approved spec to build.");
  const sourceProblems = validateReferenceSources(spec, new ReferenceStore(deps.dir));
  if (sourceProblems.length) throw new Error(`Invalid reference sources: ${sourceProblems.join("; ")}`);
  if (state.round >= MAX_FIX_ROUNDS) state.round = 0; // the user asked to try again

  for (;;) {
    if (state.stage === "build") {
      try {
        if (state.task?.route !== "small-change") await runStep(deps.dir, `prepare:${state.specVersion}:${state.round}`, async () => deps.prepare?.(deps.dir, withBackend(spec)));
        await runStep(deps.dir, `build:${state.specVersion}:${state.round}`, () => deps.agents.build({ spec, failure: state.lastFailure, changes: state.changes ?? null }));
      } catch (error) {
        if (!executionFor(deps.dir)?.signal.aborted) recordFailure(deps, state, error as Error, "build");
        throw error;
      }
      if (state.task) route(deps, state, assessChanges(state.task, sourceBaseline(deps.dir)));
      enter(deps, state, "checks");
    }
    let failure: string | null;
    try { failure = await judge(deps, state, spec); }
    catch (error) {
      if (!executionFor(deps.dir)?.signal.aborted) recordFailure(deps, state, error as Error, state.stage === "verify" ? "verify" : "checks");
      throw error;
    }
    if (failure === null) return;
    const decision = recordFailure(deps, state, failure, state.stage === "verify" ? "verify" : "checks");
    if (decision.recovery !== "builder") {
      deps.ui.say(`${decision.kind}: ${decision.reason}\n${failure}\nType 'continue' after resolving this.`);
      return;
    }
    state.lastFailure = failure;
    if (state.round >= MAX_FIX_ROUNDS) {
      saveState(deps.dir, state);
      deps.ui.say(`Still failing after ${MAX_FIX_ROUNDS} fix rounds. Type 'continue' to try again.\n\n${failure}`);
      if (state.results.length) deps.ui.say(renderResults(spec, state.results));
      return;
    }
    state.round++;
    enter(deps, state, "build");
    deps.ui.say(`Fix round ${state.round} of ${MAX_FIX_ROUNDS}.`);
  }
}

// Record scope approval separately from acceptance of the delivered application.
function recordFeedback(deps: Deps, field: "scopeApprovals" | "scopeCorrections"): void {
  const execution = executionFor(deps.dir);
  if (!execution) return;
  execution.feedback ??= { scopeApprovals: 0, scopeCorrections: 0 };
  execution.feedback[field]++;
  execution.persist?.();
}

// Publish versioned route decisions and bind capability policy to the active execution.
function route(deps: Deps, state: State, task: TaskDecision, persist = true): void {
  const execution = executionFor(deps.dir);
  if (execution) {
    if (execution.task) Object.assign(execution.task, task);
    else execution.task = task;
    execution.persist?.();
  }
  if (persist) { state.task = task; saveState(deps.dir, state); }
  const { sourceBaseline: baseline, ...decision } = task;
  deps.onEvent?.({ type: "task.routed", message: JSON.stringify({ ...decision, baselineFiles: baseline ? Object.keys(baseline).length : 0 }) });
}

// Persist recovery ownership before deciding whether to repair or stop.
function recordFailure(deps: Deps, state: State, detail: string | Error, stage: "build" | "checks" | "verify") {
  const decision = classifyFailure(detail, stage);
  state.failure = decision;
  const execution = executionFor(deps.dir);
  if (execution) { execution.observation = { verified: false, results: state.results, repairs: state.round, failureKind: decision.kind }; execution.persist?.(); }
  saveState(deps.dir, state);
  deps.onEvent?.({ type: "recovery.routed", message: JSON.stringify(decision) });
  return decision;
}

function enter(deps: Deps, state: State, stage: Stage): void {
  state.stage = stage;
  saveState(deps.dir, state);
  deps.onEvent?.({ type: "stage.changed", stage });
}

/** Returns what the builder must fix, or null when there is nothing more for it to do. */
async function judge(deps: Deps, state: State, spec: Spec): Promise<string | null> {
  state.results = [];
  if (state.task?.route === "small-change") route(deps, state, assessChanges(state.task, sourceBaseline(deps.dir)));
  deps.ui.say(state.task?.checks === "visual" ? "Running visual-change checks: types, build, preview, then full browser regression."
    : "Running checks: install, database, types, build, preview.");
  await runStep(deps.dir, `environment:development:${state.specVersion}:${state.round}`, async () => deps.prepareEnvironment?.("development"));
  const checked = await runStep(deps.dir, `checks:${state.specVersion}:${state.round}`, () => deps.checks(deps.dir, state.task?.checks === "visual" ? "visual" : "full"));
  if (!checked.ok) {
    enter(deps, state, "checks");
    deps.ui.say(`${checked.step} failed.`);
    return `${checked.step} failed:\n${checked.output}`;
  }

  await runStep(deps.dir, `environment:test:${state.specVersion}:${state.round}`, async () => deps.prepareEnvironment?.("test"));
  enter(deps, state, "verify");
  const candidateRevision = deps.onVerified ? checked.revision ?? captureSource(join(deps.dir, "app")).revision : "";
  state.results = await runStep(deps.dir, `verify:${state.specVersion}:${state.round}`, () => verifyDeliverables(deps, spec));
  deps.onEvent?.({ type: "verification.completed", message: renderResults(spec, state.results) });
  const failed = state.results.filter((r) => r.status === "fail");
  if (failed.length > 0) {
    saveState(deps.dir, state);
    return `Browser tests failed:\n${failed.map((r) => `${r.id}: ${r.evidence}`).join("\n\n")}`;
  }

  const passed = spec.deliverables.length > 0 && spec.deliverables.every((item) => state.results.some((result) => result.id === item.id && result.status === "pass"));
  if (!passed) recordFailure(deps, state, state.results.filter((result) => result.status !== "pass").map((result) => result.evidence).join("\n"), "verify");
  if (passed && deps.onVerified) await deps.onVerified(spec, state.results, candidateRevision);
  const execution = executionFor(deps.dir);
  if (execution) { execution.observation = { verified: passed, results: state.results, repairs: state.round, failureKind: passed ? undefined : state.failure?.kind }; execution.persist?.(); }
  if (passed) Object.assign(state, { lastFailure: null, failure: undefined, changes: null, verifiedSource: sourceBaseline(deps.dir) });
  enter(deps, state, passed ? "done" : "verify");
  const headline = passed
    ? "Done. Every deliverable passed in a browser."
    : "Not finished: some deliverables could not be tested. Type 'continue' to try again.";
  deps.ui.say(`${headline}\n${renderResults(spec, state.results)}\nPreview: ${checked.url}`);
  return null;
}
