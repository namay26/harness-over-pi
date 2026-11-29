import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { readJson } from "../state.ts";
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

export interface ReviewSnapshot {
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
  readonly runs: RunStore;

  constructor(private dir: string, private persistence?: { store: RunStore; lease: () => Lease }) {
    mkdirSync(join(dir, ".builder"), { recursive: true });
    this.runs = persistence?.store ?? new RunStore(dir);
    const saved = this.runs.getValue<ReviewSnapshot>("review");
    this.state = { ...saved, events: saved?.events ?? [], busy: false, feedback: [] };
    this.sequence = this.state.events.at(-1)?.id ?? 0;
    if (!this.runs.getValue("feedback-imported")) {
      for (const item of readJson<ReviewSnapshot["feedback"]>(join(dir, ".builder", "feedback.json")) ?? []) {
        this.runs.queue(item.text, "feedback", item.revision, item.id);
      }
      this.runs.setValue("feedback-imported", true, persistence?.lease());
    }
  }

  snapshot(): ReviewSnapshot {
    return structuredClone({ ...this.state, feedback: this.runs.pending().filter((run) => run.source === "feedback" && run.status === "queued")
      .map((run) => ({ id: run.id, text: run.message, revision: run.revision })) });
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
