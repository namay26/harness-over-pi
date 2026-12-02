import { saveChatCheckpoint } from "../memory/context.ts";
import { addMetric, newMetrics } from "../learning/metrics.ts";
import { ProjectActivity } from "./activity.ts";
import { bindExecution, type ExecutionContext } from "../runs/context.ts";
import { ProjectWorker } from "../runs/worker.ts";
import type { Run, RunStatus } from "../runs/store.ts";

export interface QueuedExecution extends ExecutionContext {
  run: Run;
  resuming: boolean;
}

interface Options {
  worker?: ProjectWorker;
  projectDir?: string;
  cleanup?: () => Promise<void>;
  onFinished?: (run: Run, context: QueuedExecution, status: RunStatus, error?: string) => void;
}

export class ProjectQueue {
  private running?: Promise<void>;
  private stopped = false;
  private unsubscribe: () => void;
  private worker: ProjectWorker;
  private requestedResume?: string;
  private controller?: AbortController;
  private activeRunId?: string;
  private activeCompletion?: Promise<void>;
  private interrupted = false;

  constructor(
    private activity: ProjectActivity,
    private execute: (message: string, context: QueuedExecution) => Promise<"waiting" | "complete" | void>,
    private options: Options = {},
  ) {
    this.worker = options.worker ?? new ProjectWorker(activity.runs);
    this.worker.onLost = (error) => this.controller?.abort(error);
    activity.onFeedback = () => this.wake();
    activity.onCancel = () => this.cancel();
    this.unsubscribe = activity.subscribe((event) => {
      if (event.type === "task.finished") queueMicrotask(() => this.wake());
    });
  }

  enqueue(message: string, chatId = "main"): void {
    if (this.activity.chats.get(chatId).archived) throw new Error("Restore the archived chat before submitting work.");
    if (this.stopped) throw new Error("The workspace worker stopped. Restart it before submitting another action.");
    this.worker.assert();
    if (!message.trim()) message = "continue";
    if (message.trim().toLowerCase() === "continue" && !this.running) {
      const pending = this.activity.runs.pending().find((run) => run.chatId === chatId && (run.status === "waiting" || run.status === "interrupted"));
      if (pending) { this.requestedResume = pending.id; this.wake(); return; }
    }
    this.activity.runs.queue(message, "cli", undefined, undefined, chatId);
    this.wake();
  }

  wake(): void {
    if (this.running || this.stopped || this.activity.snapshot().busy) return;
    this.running = this.drain().catch((error) => {
      this.stopped = true;
      console.error(`Project worker stopped: ${(error as Error).message}`);
    }).finally(() => {
      this.running = undefined;
      if (this.requestedResume || this.activity.runs.pending().some((run) => run.status === "queued")) this.wake();
    });
  }

  async cancel(): Promise<void> {
    const controller = this.controller;
    const completion = this.activeCompletion;
    const runId = this.activeRunId;
    if (!controller || !completion || !runId) throw new Error("There is no active run to cancel.");
    this.worker.assert();
    controller.abort(new Error("Run cancelled by user."));
    await completion;
    const run = this.activity.runs.getRun(runId);
    if (run?.status !== "cancelled") throw new Error(run?.error ?? "Cancellation could not finish; inspect the run before continuing.");
  }

  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  async close(): Promise<void> {
    this.stopped = true;
    this.interrupted = true;
    this.controller?.abort(new Error("Worker stopped; continue the run after restart."));
    this.unsubscribe();
    this.activity.onFeedback = undefined;
    this.activity.onCancel = undefined;
    await this.running;
    if (!this.options.worker) this.worker.close();
  }

  private async drain(): Promise<void> {
    const store = this.activity.runs;
    while (!this.stopped && !this.activity.snapshot().busy) {
      this.worker.assert();
      let next = this.requestedResume ? store.getRun(this.requestedResume) : store.pending().find((run) => run.status === "queued");
      this.requestedResume = undefined;
      if (!next) return;
      if (next.status === "queued" && next.source === "cli" && next.message.trim().toLowerCase() === "continue") {
        const prior = store.pending().find((run) => run.id !== next!.id && run.chatId === next!.chatId && ["waiting", "interrupted"].includes(run.status));
        if (prior) {
          store.cancelPending(next.id, this.worker.token(), "Resumed the previous request.");
          next = prior;
        }
      }
      if (next.status === "queued" && (next.source === "feedback"
        || (!next.message.trim().startsWith("/") && next.message.trim().toLowerCase() !== "continue"))) {
        for (const prior of store.pending().filter((run) => run.id !== next.id && run.chatId === next.chatId && ["waiting", "interrupted"].includes(run.status))) {
          store.cancelPending(prior.id, this.worker.token(), "Superseded by a new request.");
        }
      }
      const run = store.claim(next.id, this.worker.token());
      this.controller = new AbortController();
      this.activeRunId = run.id;
      let completed!: () => void;
      const completion = new Promise<void>((resolve) => { completed = resolve; });
      this.activeCompletion = completion;
      const metrics = newMetrics();
      const context: QueuedExecution = {
        checkpoint: () => { if (this.options.projectDir) saveChatCheckpoint(this.options.projectDir, store, this.worker.token(), run.chatId ?? "main"); },
        metrics, chatId: run.chatId ?? "main",
        observe: (event) => { addMetric(metrics, event); context.persist?.(); },
        persist: () => store.setValue(`attempt:${run.id}:${run.attempt}`, {
          contextUsed: context.contextUsed, metrics, task: context.task, observation: context.observation, feedback: context.feedback,
        }, this.worker.token()),
        id: run.id, run, resuming: run.attempt > 1, signal: this.controller.signal,
        authorize: () => this.worker.assert(),
        step: (key, status, data) => store.step(run.id, this.worker.token(), key, status, data),
      };
      context.persist?.();
      const unbind = this.options.projectDir ? bindExecution(this.options.projectDir, context) : () => {};
      let status: RunStatus = "complete";
      let failure: string | undefined;
      this.activity.setBusy(true);
      try {
        const message = run.source === "feedback" ? `Feedback${run.revision ? ` on preview revision ${run.revision}` : ""}:\n${run.message}` : run.message;
        status = await this.execute(message, context) ?? "complete";
        context.signal.throwIfAborted();
      } catch (error) {
        status = context.signal.aborted ? this.interrupted ? "interrupted" : "cancelled"
          : (error as Error).name === "BudgetExhausted" ? "interrupted" : "failed";
        failure = (error as Error).message;
      } finally {
        try {
          try {
            if (context.signal.aborted) await this.options.cleanup?.();
          } catch (error) {
            status = "interrupted";
            failure = `Container cleanup failed; recovery is required: ${(error as Error).message}`;
            this.stopped = true;
          }
          unbind();
          store.finish(run.id, this.worker.token(), status, failure);
          if (this.options.projectDir) saveChatCheckpoint(this.options.projectDir, store, this.worker.token(), run.chatId ?? "main", failure);
          this.options.onFinished?.(run, context, status, failure);
          if (failure) this.activity.publish({ type: "task.failed", message: failure });
          this.activity.setBusy(false);
        } finally {
          this.controller = undefined;
          this.activeRunId = undefined;
          if (this.activeCompletion === completion) this.activeCompletion = undefined;
          completed();
        }
      }
    }
  }
}
