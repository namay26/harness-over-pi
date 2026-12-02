import { ChatStore, type Chat } from "../chats/store.ts";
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
  chatId?: string;
  role?: string;
  message?: string;
  files?: string[];
  url?: string;
  image?: string;
  stage?: string;
}

export type WorkspaceAction = "continue" | "preview" | "deploy" | "deploy-status" | "rollback" | "accept" | "correct";

export interface ReviewSnapshot {
  writerBusy?: boolean;
  chatBusy?: boolean;
  activeRuns?: { id: string; chatId: string; readOnly: boolean }[];
  chatId?: string;
  activeChatId?: string;
  questionChatId?: string;
  chats?: (Chat & { status?: string })[];
  memoryUsed?: { id: string; updatedAt: number }[];
  contextCheckpoint?: import("../chats/store.ts").ChatCheckpoint;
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
  snapshot(chatId?: string): ReviewSnapshot;
  subscribe(listener: (event: ReviewEvent) => void): () => void;
  queueFeedback(text: string, chatId?: string): unknown;
  queueMessage?(text: string, chatId?: string): unknown;
  createChat?(): Chat;
  updateChat?(id: string, input: { title?: string; archived?: boolean }): Chat;
  answer?(id: string, text: string, chatId?: string): void;
  action?(action: WorkspaceAction, chatId?: string): unknown;
  restore(): Promise<void>;
  cancel?(chatId?: string): Promise<void>;
}

export class ProjectActivity implements ReviewStore {
  private state: ReviewSnapshot;
  private listeners = new Set<(event: ReviewEvent) => void>();
  private sequence = 0;
  private restoreSource?: () => Promise<void>;
  onFeedback?: () => void;
  onCancel?: (chatId?: string) => Promise<void>;
  onAnswer?: (id: string, text: string) => void;
  onAction?: (action: WorkspaceAction, chatId?: string) => unknown;
  onDeploymentState?: () => ReviewSnapshot["deployment"];
  readonly runs: RunStore;
  readonly chats: ChatStore;
  private questionChatId?: string;

  constructor(private dir: string, private persistence?: { store: RunStore; lease: () => Lease }) {
    mkdirSync(join(dir, ".builder"), { recursive: true });
    this.runs = persistence?.store ?? new RunStore(dir);
    const saved = this.runs.getValue<ReviewSnapshot>("review");
    this.chats = new ChatStore(this.runs, persistence?.lease);
    this.chats.initialize(saved?.conversation);
    this.state = { ...saved, conversation: undefined, events: saved?.events ?? [], busy: false, feedback: [], question: undefined };
    this.sequence = this.state.events.at(-1)?.id ?? 0;
    if (!this.runs.getValue("feedback-imported")) {
      for (const item of readJson<ReviewSnapshot["feedback"]>(join(dir, ".builder", "feedback.json")) ?? []) {
        this.runs.queue(item.text, "feedback", item.revision, item.id, "main");
        this.addMessage("user", item.text, "main");
      }
      this.runs.setValue("feedback-imported", true, persistence?.lease());
    }
  }

  snapshot(chatId = "main"): ReviewSnapshot {
    this.chats.get(chatId);
    const pending = this.runs.pending();
    const recent = this.runs.listRuns(500);
    const activeRuns = pending.filter(run => run.status === "running").map(run => ({ id: run.id, chatId: run.chatId ?? "main",
      readOnly: this.runs.getValue<{ readOnly?: boolean }>(`attempt:${run.id}:${run.attempt}`)?.readOnly === true }));
    const state = loadState(this.dir);
    let deployment: ReviewSnapshot["deployment"] = { configured: false };
    try {
      const config = readJson<{ provider?: string; productionUrl?: string; baseUrl?: string }>(join(this.dir, ".builder", "deploy.json"));
      if (config) deployment = { configured: true, provider: config.provider ?? "ssh", url: config.productionUrl ?? config.baseUrl };
      if (this.onDeploymentState) deployment = this.onDeploymentState();
    } catch {}
    return structuredClone({ ...this.state, chatId, writerBusy: this.state.busy, busy: this.state.busy || activeRuns.length > 0,
      chatBusy: activeRuns.some(run => run.chatId === chatId), activeRuns,
      activeChatId: (activeRuns.find(run => !run.readOnly) ?? activeRuns[0])?.chatId,
      chats: this.chats.list().map(chat => ({ ...chat, status: recent.find(run => run.chatId === chat.id)?.status })),
      contextCheckpoint: this.chats.checkpoint(chatId),
      memoryUsed: (() => { const run = recent.find(item => item.chatId === chatId); return run ? this.runs.getValue<{ contextUsed?: { id: string; updatedAt: number }[] }>(`attempt:${run.id}:${run.attempt}`)?.contextUsed ?? [] : []; })(), questionChatId: this.state.question ? this.questionChatId : undefined,
      question: this.questionChatId === chatId ? this.state.question : undefined,
      conversation: this.chats.messages(chatId).slice(-100),
      events: this.state.events.filter(event => event.chatId === chatId || !event.chatId && (chatId === "main" || event.type.startsWith("preview."))),
      project: basename(this.dir), deployment,
      task: { stage: state.stage, route: state.task?.route, results: state.results,
        planSteps: loadCheckpoints(this.dir)?.steps.map(step => ({ id: step.plan.id, objective: step.plan.objective,
          status: step.status, revision: step.revision, attempts: step.attempts.length,
          durationMs: step.attempts.reduce((total, attempt) => total + attempt.durationMs, 0),
          evidence: step.attempts.at(-1)?.checks.filter(check => check.status === "fail").map(check => `${check.name}: ${check.evidence}`).join("\n").slice(-2000) })),
        spec: state.stage === "approval" && (state.chatId ?? "main") === chatId ? loadDraft(this.dir, chatId) : loadSpec(this.dir) },
      runs: recent.filter(run => run.chatId === chatId).slice(0,20).map(({ id, status, message }) => ({ id, status, message: message.slice(0, 4000) })),
      feedback: this.runs.pending().filter((run) => run.source === "feedback" && run.status === "queued" && run.chatId === chatId)
        .map((run) => ({ id: run.id, text: run.message, revision: run.revision })) });
  }

  // Retain a bounded conversation independent of verbose tool activity.
  addMessage(role: "user" | "assistant" | "system", text: string, chatId?: string): void {
    const id = chatId ?? executionFor(this.dir)?.chatId ?? "main";
    this.chats.append(id, role, text);
    this.publish({ type: "message", role, chatId: id, message: text.slice(-6000) });
  }

  createChat(): Chat { const chat = this.chats.create(); this.publish({ type: "chat.created" }); return chat; }

  updateChat(id: string, input: { title?: string; archived?: boolean }): Chat {
    if (input.archived && this.runs.pending().some(run => run.chatId === id)) throw new Error("Finish or cancel this chat's pending work before archiving it.");
    const chat = this.chats.update(id, input);
    this.publish({ type: "chat.updated" });
    return chat;
  }

  // Expose only the current interaction; restart and cancellation discard stale IDs.
  setQuestion(question: Interaction | undefined): void {
    const changed = question?.id !== this.state.question?.id;
    this.state.question = question;
    this.questionChatId = question ? executionFor(this.dir)?.chatId ?? "main" : undefined;
    if (question && changed) this.addMessage("assistant", question.text);
    this.publish({ type: question ? "task.question" : "task.question-cleared", message: question?.text.slice(-6000) });
  }

  queueMessage(text: string, chatId = "main") {
    if (typeof text !== "string" || text.trim().startsWith("/")) throw new Error("Describe your request here; use workspace buttons for actions.");
    return this.queueFeedback(text, chatId);
  }

  answer(id: string, text: string, chatId = "main"): void {
    this.persistence?.lease();
    const question = this.state.question;
    if (!question || question.id !== id || !this.onAnswer) throw new Error("This question is no longer waiting for an answer.");
    if (chatId !== this.questionChatId) throw new Error("Open the chat that requested this approval.");
    this.onAnswer(id, text);
    this.addMessage("user", text.trim() || question.fallback || "(empty answer)", chatId);
  }

  action(action: WorkspaceAction, chatId = "main"): unknown {
    if (this.chats.get(chatId).archived) throw new Error("Restore the archived chat before submitting work.");
    this.persistence?.lease();
    if (this.state.busy || this.state.question) throw new Error("Answer the pending question, wait for the run, or cancel it first.");
    if (!this.onAction) throw new Error("Workspace controls are unavailable.");
    const labels: Record<WorkspaceAction, string> = { continue: "Continue saved work", preview: "Refresh preview", deploy: "Deploy verified app",
      "deploy-status": "Check deployment status", rollback: "Restore previous deployment", accept: "Accept this output", correct: "Mark this output for correction" };
    if (!Object.hasOwn(labels, action)) throw new Error("Unknown workspace action.");
    this.addMessage("user", labels[action], chatId);
    return this.onAction(action, chatId);
  }

  subscribe(listener: (event: ReviewEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  publish(event: Omit<ReviewEvent, "id" | "at">): void {
    const entry = { chatId: executionFor(this.dir)?.chatId, ...event, id: ++this.sequence, at: new Date().toISOString() };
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

  queueFeedback(text: string, chatId = "main") {
    if (this.chats.get(chatId).archived) throw new Error("Restore the archived chat before sending messages.");
    if (typeof text !== "string" || !text.trim() || text.length > 4000) throw new Error("Feedback must contain 1 to 4000 characters.");
    if (this.runs.pending().filter(run => run.source === "feedback" && run.status === "queued").length >= 20) throw new Error("Feedback queue is full.");
    const item = { id: randomUUID(), text: text.trim(), revision: this.state.preview?.revision };
    this.runs.queue(item.text, "feedback", item.revision, item.id, chatId);
    this.addMessage("user", item.text, chatId);
    this.publish({ type: "feedback.queued", chatId, revision: item.revision, message: item.text });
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

  async cancel(chatId?: string): Promise<void> {
    if (!this.onCancel) throw new Error("There is no active run to cancel.");
    await this.onCancel(chatId);
  }
}
