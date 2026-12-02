import { isResumeRequest } from "../orchestration/requests.ts";
import { saveChatCheckpoint } from "../memory/context.ts";
import { addMetric, newMetrics } from "../learning/metrics.ts";
import { isDiscussion } from "../orchestration/policy.ts";
import { ProjectActivity } from "./activity.ts";
import { withExecution, type ExecutionContext } from "../runs/context.ts";
import { ProjectWorker } from "../runs/worker.ts";
import type { Run, RunStatus } from "../runs/store.ts";

export interface QueuedExecution extends ExecutionContext { run: Run; resuming: boolean }
type Execute = (message: string, context: QueuedExecution) => Promise<"waiting" | "complete" | void>;
interface Options {
  worker?: ProjectWorker;
  projectDir?: string;
  executeReadOnly?: Execute;
  cleanup?: () => Promise<void>;
  onFinished?: (run: Run, context: QueuedExecution, status: RunStatus, error?: string) => void;
}
interface ActiveRun { run: Run; readOnly: boolean; controller: AbortController; done: Promise<void> }

// Run one project writer and bounded read-only conversations, preserving order within each chat.
export class ProjectQueue {
  private active = new Map<string, ActiveRun>();
  private stopped = false;
  private scheduling = false;
  private interrupted = false;
  private worker: ProjectWorker;
  private unsubscribe: () => void;

  constructor(private activity: ProjectActivity, private execute: Execute, private options: Options = {}) {
    this.worker = options.worker ?? new ProjectWorker(activity.runs);
    this.worker.onLost = error => { for (const item of this.active.values()) item.controller.abort(error); };
    activity.onFeedback = () => this.wake();
    activity.onCancel = chatId => this.cancel(chatId);
    this.unsubscribe = activity.subscribe(event => { if (event.type === "task.finished") queueMicrotask(() => this.wake()); });
  }

  enqueue(message: string, chatId = "main"): void {
    if (this.activity.chats.get(chatId).archived) throw new Error("Restore the archived chat before submitting work.");
    if (this.stopped) throw new Error("The workspace worker stopped. Restart it before submitting another action.");
    this.worker.assert();
    this.activity.runs.queue(message.trim() ? message : "continue", "cli", undefined, undefined, chatId);
    this.wake();
  }

  wake(): void {
    if (this.scheduling || this.stopped) return;
    this.scheduling = true;
    try {
      this.worker.assert();
      const store = this.activity.runs;
      const visited = new Set<string>();
      for (const queued of store.pending().filter(run => run.status === "queued")) {
        const chatId = queued.chatId ?? "main";
        if (visited.has(chatId)) continue;
        visited.add(chatId);
        if ([...this.active.values()].some(item => item.run.chatId === chatId)) continue;
        const continued = isResumeRequest(queued.message)
          ? store.pending().find(run => run.id !== queued.id && run.chatId === chatId && ["waiting", "interrupted"].includes(run.status)) : undefined;
        const next = continued ?? queued;
        const readOnly = !!this.options.executeReadOnly && isDiscussion(next.message);
        const active = [...this.active.values()];
        if (readOnly ? active.filter(item => item.readOnly).length >= 2
          : active.some(item => !item.readOnly) || (this.activity.snapshot().writerBusy ?? this.activity.snapshot().busy)) continue;
        if (continued) store.cancelPending(queued.id, this.worker.token(), "Resumed the previous request.");
        if (!readOnly && !continued && (next.source === "feedback" || !next.message.trim().startsWith("/") && next.message.trim().toLowerCase() !== "continue")) {
          for (const prior of store.pending().filter(run => run.id !== next.id && run.chatId === chatId && ["waiting", "interrupted"].includes(run.status))) {
            store.cancelPending(prior.id, this.worker.token(), "Superseded by a new request.");
          }
        }
        this.start(store.claim(next.id, this.worker.token()), readOnly);
      }
    } catch (error) {
      this.stopped = true;
      console.error(`Project worker stopped: ${(error as Error).message}`);
      for (const item of this.active.values()) item.controller.abort(error);
    } finally { this.scheduling = false; }
  }

  async cancel(chatId?: string): Promise<void> {
    const values = [...this.active.values()];
    const item = chatId ? values.find(run => run.run.chatId === chatId) : values.find(run => !run.readOnly) ?? values[0];
    if (!item) throw new Error("There is no active run in this chat to cancel.");
    this.worker.assert();
    item.controller.abort(new Error("Run cancelled by user."));
    await item.done;
    const run = this.activity.runs.getRun(item.run.id);
    if (run?.status !== "cancelled") throw new Error(run?.error ?? "Cancellation could not finish; inspect the run before continuing.");
  }

  async idle(): Promise<void> { while (this.active.size) await Promise.all([...this.active.values()].map(item => item.done)); }

  async close(): Promise<void> {
    this.stopped = true;
    this.interrupted = true;
    this.unsubscribe();
    this.activity.onFeedback = undefined;
    this.activity.onCancel = undefined;
    for (const item of this.active.values()) item.controller.abort(new Error("Worker stopped; continue the run after restart."));
    await this.idle();
    if (!this.options.worker) this.worker.close();
  }

  private start(run: Run, readOnly: boolean): void {
    let completed!: () => void;
    const item: ActiveRun = { run, readOnly, controller: new AbortController(), done: new Promise(resolve => { completed = resolve; }) };
    this.active.set(run.id, item);
    void this.run(item).catch(error => {
      this.stopped = true;
      console.error(`Project worker stopped: ${(error as Error).message}`);
      for (const other of this.active.values()) other.controller.abort(error);
    }).finally(() => { this.active.delete(run.id); completed(); this.wake(); });
  }

  private async run(item: ActiveRun): Promise<void> {
    const { run, readOnly, controller } = item;
    const store = this.activity.runs;
    const metrics = newMetrics();
    const context: QueuedExecution = {
      readOnly, metrics, chatId: run.chatId ?? "main", id: run.id, run, resuming: run.attempt > 1, signal: controller.signal,
      checkpoint: () => { if (this.options.projectDir) saveChatCheckpoint(this.options.projectDir, store, this.worker.token(), run.chatId ?? "main"); },
      observe: event => { addMetric(metrics, event); context.persist?.(); },
      persist: () => store.setValue(`attempt:${run.id}:${run.attempt}`, {
        readOnly, contextUsed: context.contextUsed, metrics, task: context.task, observation: context.observation, feedback: context.feedback,
      }, this.worker.token()),
      authorize: () => this.worker.assert(),
      step: (key, status, data) => store.step(run.id, this.worker.token(), key, status, data),
    };
    const work = async () => {
      context.persist?.();
      if (!readOnly) this.activity.setBusy(true);
      else this.activity.publish({ type: "task.started", message: "Read-only discussion" });
      let status: RunStatus = "complete";
      let failure: string | undefined;
      try {
        const message = isResumeRequest(run.message) ? "continue" : run.source === "feedback" ? `Feedback${run.revision ? ` on preview revision ${run.revision}` : ""}:\n${run.message}` : run.message;
        status = await (readOnly ? this.options.executeReadOnly! : this.execute)(message, context) ?? "complete";
        context.signal.throwIfAborted();
      } catch (error) {
        status = context.signal.aborted ? this.interrupted ? "interrupted" : "cancelled"
          : (error as Error).name === "BudgetExhausted" ? "interrupted" : "failed";
        failure = (error as Error).message;
      } finally {
        try { if (context.signal.aborted && !readOnly) await this.options.cleanup?.(); }
        catch (error) {
          status = "interrupted";
          failure = `Container cleanup failed; recovery is required: ${(error as Error).message}`;
          this.stopped = true;
        }
        store.finish(run.id, this.worker.token(), status, failure);
        context.checkpoint?.();
        this.options.onFinished?.(run, context, status, failure);
        if (failure) this.activity.publish({ type: "task.failed", message: failure });
        if (!readOnly) this.activity.setBusy(false);
        else this.activity.publish({ type: "task.finished", message: "Read-only discussion finished" });
      }
    };
    if (this.options.projectDir) await withExecution(this.options.projectDir, context, work);
    else await work();
  }
}
