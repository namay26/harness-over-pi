import { ProjectActivity } from "./activity.ts";

export class ProjectQueue {
  private messages: string[] = [];
  private running?: Promise<void>;
  private stopped = false;
  private unsubscribe: () => void;

  constructor(private activity: ProjectActivity, private execute: (message: string) => Promise<void>) {
    activity.onFeedback = () => this.wake();
    this.unsubscribe = activity.subscribe((event) => {
      if (event.type === "task.finished") queueMicrotask(() => this.wake());
    });
  }

  enqueue(message: string): void {
    if (this.stopped) return;
    this.messages.push(message);
    this.wake();
  }

  wake(): void {
    if (this.running || this.stopped || this.activity.snapshot().busy) return;
    this.running = this.drain().finally(() => {
      this.running = undefined;
      if (this.messages.length || this.activity.snapshot().feedback.length) this.wake();
    });
  }

  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  async close(): Promise<void> {
    this.stopped = true;
    this.unsubscribe();
    this.activity.onFeedback = undefined;
    await this.running;
  }

  private async drain(): Promise<void> {
    while (!this.stopped && !this.activity.snapshot().busy) {
      let message = this.messages.shift();
      if (message === undefined) {
        const feedback = this.activity.takeFeedback();
        if (!feedback) return;
        message = feedback.revision ? `Feedback on preview revision ${feedback.revision}:\n${feedback.text}` : feedback.text;
      }
      this.activity.setBusy(true);
      try { await this.execute(message); }
      catch (error) { this.activity.publish({ type: "task.failed", message: (error as Error).message }); }
      finally { this.activity.setBusy(false); }
    }
  }
}
