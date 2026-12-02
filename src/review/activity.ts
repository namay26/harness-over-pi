import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { basename } from "node:path";
import type { Interaction } from "./interactions.ts";
import type { Result, Spec, Stage } from "../types.ts";
import { readJson, loadState, loadSpec, loadDraft, loadCheckpoints } from "../state.ts";
import { RunStore, type Lease } from "../runs/store.ts";
import { executionFor } from "../runs/context.ts";

export interface ReviewEvent {
  id: number;
  at: string;
  type: string;
  revision?: string;
  role?: string;
  message?: string;
  files?: string[];
  url?: string;
  image?: string;
  stage?: string;
}

export type WorkspaceAction = "continue" | "preview" | "deploy" | "deploy-status" | "rollback" | "accept" | "correct";

export interface ReviewSnapshot {
  project?: string;
  conversation?: { id: string; role: "user" | "assistant" | "system"; text: string; at: string }[];
  question?: Interaction;
  task?: { stage: Stage; route?: string; results: Result[]; spec?: Spec | null; planSteps?: { id: string; objective: string; status: string; revision?: string; attempts: number; durationMs: number; evidence?: string }[] };
  runs?: { id: string; status: string; message: string }[];
  deployment?: { configured: boolean; provider?: string; url?: string; stage?: string };
  events: ReviewEvent[];
  busy: boolean;
  preview?: { url: string; revision: string; status: "ready" | "failed" | "building"; error?: string };
  screenshot?: { url: string; revision: string; role: string };
  feedback: { id: string; text: string; revision?: string }[];
  checkpoint?: string;
}

export interface ReviewStore {
  snapshot(): ReviewSnapshot;
  subscribe(listener: (event: ReviewEvent) => void): () => void;
  queueFeedback(text: string): unknown;
  queueMessage?(text: string): unknown;
  answer?(id: string, text: string): void;
  action?(action: WorkspaceAction): unknown;
  restore(): Promise<void>;
  cancel?(): Promise<void>;
}

export class ProjectActivity implements ReviewStore {
  private state: ReviewSnapshot;
  private listeners = new Set<(event: ReviewEvent) => void>();
  private sequence = 0;
  private restoreSource?: () => Promise<void>;
  onFeedback?: () => void;
  onCancel?: () => Promise<void>;
  onAnswer?: (id: string, text: string) => void;
  onAction?: (action: WorkspaceAction) => unknown;
  onDeploymentState?: () => ReviewSnapshot["deployment"];
  readonly runs: RunStore;

  constructor(private dir: string, private persistence?: { store: RunStore; lease: () => Lease }) {
    mkdirSync(join(dir, ".builder"), { recursive: true });
    this.runs = persistence?.store ?? new RunStore(dir);
    const saved = this.runs.getValue<ReviewSnapshot>("review");
    this.state = { ...saved, events: saved?.events ?? [], busy: false, feedback: [], question: undefined };
    this.sequence = this.state.events.at(-1)?.id ?? 0;
    if (!this.runs.getValue("feedback-imported")) {
      for (const item of readJson<ReviewSnapshot["feedback"]>(join(dir, ".builder", "feedback.json")) ?? []) {
        this.runs.queue(item.text, "feedback", item.revision, item.id);
    this.addMessage("user", item.text);
      }
      this.runs.setValue("feedback-imported", true, persistence?.lease());
    }
  }

  snapshot(): ReviewSnapshot {
    const state = loadState(this.dir);
    let deployment: ReviewSnapshot["deployment"] = { configured: false };
    try {
      const config = readJson<{ provider?: string; productionUrl?: string; baseUrl?: string }>(join(this.dir, ".builder", "deploy.json"));
      if (config) deployment = { configured: true, provider: config.provider ?? "ssh", url: config.productionUrl ?? config.baseUrl };
      if (this.onDeploymentState) deployment = this.onDeploymentState();
    } catch {}
    return structuredClone({ ...this.state, project: basename(this.dir), deployment,
      task: { stage: state.stage, route: state.task?.route, results: state.results,
        planSteps: loadCheckpoints(this.dir)?.steps.map(step => ({ id: step.plan.id, objective: step.plan.objective,
          status: step.status, revision: step.revision, attempts: step.attempts.length,
          durationMs: step.attempts.reduce((total, attempt) => total + attempt.durationMs, 0),
          evidence: step.attempts.at(-1)?.checks.filter(check => check.status === "fail").map(check => `${check.name}: ${check.evidence}`).join("\n").slice(-2000) })),
        spec: state.stage === "approval" ? loadDraft(this.dir) : loadSpec(this.dir) },
      runs: this.runs.listRuns(20).map(({ id, status, message }) => ({ id, status, message: message.slice(0, 4000) })),
      feedback: this.runs.pending().filter((run) => run.source === "feedback" && run.status === "queued")
        .map((run) => ({ id: run.id, text: run.message, revision: run.revision })) });
  }

  // Retain a bounded conversation independent of verbose tool activity.
  addMessage(role: "user" | "assistant" | "system", text: string): void {
    const messages = [...(this.state.conversation ?? []), { id: randomUUID(), role, text: text.slice(0, 12000), at: new Date().toISOString() }];
    let length = messages.reduce((sum, message) => sum + message.text.length, 0);
    while (messages.length > 1 && (messages.length > 100 || length > 200000)) length -= messages.shift()!.text.length;
    this.state.conversation = messages;
    this.publish({ type: "message", role, message: text.slice(-6000) });
  }

  // Expose only the current interaction; restart and cancellation discard stale IDs.
  setQuestion(question: Interaction | undefined): void {
    const changed = question?.id !== this.state.question?.id;
    this.state.question = question;
    if (question && changed) this.addMessage("assistant", question.text);
    this.publish({ type: question ? "task.question" : "task.question-cleared", message: question?.text.slice(-6000) });
  }

  queueMessage(text: string) {
    if (typeof text !== "string" || text.trim().startsWith("/")) throw new Error("Describe your request here; use workspace buttons for actions.");
    return this.queueFeedback(text);
  }

  answer(id: string, text: string): void {
    this.persistence?.lease();
    const question = this.state.question;
    if (!question || question.id !== id || !this.onAnswer) throw new Error("This question is no longer waiting for an answer.");
    this.onAnswer(id, text);
    this.addMessage("user", text.trim() || question.fallback || "(empty answer)");
  }

  action(action: WorkspaceAction): unknown {
    this.persistence?.lease();
    if (this.state.busy || this.state.question) throw new Error("Answer the pending question, wait for the run, or cancel it first.");
    if (!this.onAction) throw new Error("Workspace controls are unavailable.");
    const labels: Record<WorkspaceAction, string> = { continue: "Continue saved work", preview: "Refresh preview", deploy: "Deploy verified app",
      "deploy-status": "Check deployment status", rollback: "Restore previous deployment", accept: "Accept this output", correct: "Mark this output for correction" };
    if (!Object.hasOwn(labels, action)) throw new Error("Unknown workspace action.");
    this.addMessage("user", labels[action]);
    return this.onAction(action);
  }

  subscribe(listener: (event: ReviewEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  publish(event: Omit<ReviewEvent, "id" | "at">): void {
    const entry = { ...event, id: ++this.sequence, at: new Date().toISOString() };
    this.state.events = [...this.state.events.slice(-99), entry];
    const lease = this.persistence?.lease();
    this.runs.appendEvent(entry.type, entry, executionFor(this.dir)?.id, lease);
    this.runs.setValue("review", this.state, lease);
    appendFileSync(join(this.dir, ".builder", "activity.jsonl"), `${JSON.stringify(entry)}\n`);
    for (const listener of this.listeners) listener(entry);
  }

  setBusy(busy: boolean): void {
    this.state.busy = busy;
    this.publish({ type: busy ? "task.started" : "task.finished" });
  }

  setPreview(preview: NonNullable<ReviewSnapshot["preview"]>): void {
    this.state.preview = preview;
    this.publish({ type: `preview.${preview.status}`, revision: preview.revision, url: preview.url, message: preview.error });
  }

  setScreenshot(screenshot: NonNullable<ReviewSnapshot["screenshot"]>): void {
    this.state.screenshot = screenshot;
    this.publish({ type: "browser.screenshot", revision: screenshot.revision, role: screenshot.role, image: screenshot.url });
  }

  setCheckpoint(revision: string): void {
    this.state.checkpoint = revision;
    this.publish({ type: "checkpoint.saved", revision });
  }

  queueFeedback(text: string) {
    if (typeof text !== "string" || !text.trim() || text.length > 4000) throw new Error("Feedback must contain 1 to 4000 characters.");
    if (this.snapshot().feedback.length >= 20) throw new Error("Feedback queue is full.");
    const item = { id: randomUUID(), text: text.trim(), revision: this.state.preview?.revision };
    this.runs.queue(item.text, "feedback", item.revision, item.id);
    this.addMessage("user", item.text);
    this.publish({ type: "feedback.queued", revision: item.revision, message: item.text });
    this.onFeedback?.();
    return item;
  }

  onRestore(action: () => Promise<void>): void {
    this.restoreSource = action;
  }

  async restore(): Promise<void> {
    this.persistence?.lease();
    if (this.state.busy) throw new Error("Wait for the active task to finish before restoring source.");
    if (!this.restoreSource || !this.state.checkpoint) throw new Error("No working checkpoint is available.");
    this.setBusy(true);
    try { await this.restoreSource(); }
    finally { this.setBusy(false); }
  }

  async cancel(): Promise<void> {
    if (!this.onCancel) throw new Error("There is no active run to cancel.");
    await this.onCancel();
  }
}
