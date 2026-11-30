import type { SqlReview } from "../connections/migrations.ts";
import { randomUUID } from "node:crypto";

export interface Interaction {
  id: string;
  text: string;
  fallback?: string;
  review?: SqlReview;
  kind: "question" | "approval" | "confirmation";
}

interface PendingInteraction {
  interaction: Interaction;
  resolve(value: string): void;
  reject(reason: unknown): void;
  unsubscribe(): void;
}

export class InteractionBroker {
  private pending?: PendingInteraction;
  private closed = false;

  constructor(private options: { onChange?: (interaction: Interaction | undefined) => void } = {}) {}

  // Publish one question until an answer, cancellation, or shutdown settles it.
  async ask(input: Omit<Interaction, "id"> & { signal?: AbortSignal }): Promise<string> {
    if (this.closed) throw new Error("Interaction broker is closed.");
    if (this.pending) throw new Error("Another interaction is already pending.");
    this.validateText(input.text);
    if (!input.text.trim()) throw new Error("Interaction question must not be blank.");
    if (input.fallback !== undefined) this.validateText(input.fallback);
    if (!["question", "approval", "confirmation"].includes(input.kind)) throw new Error("Invalid interaction kind.");
    if (input.review && (typeof input.review.sql !== "string" || Buffer.byteLength(input.review.sql) > 300000
      || !/^[a-f0-9]{64}$/.test(input.review.hash) || !["development", "test", "production"].includes(input.review.environment)
      || typeof input.review.target !== "string" || input.review.target.length > 2048)) throw new Error("Invalid SQL review payload.");
    input.signal?.throwIfAborted();
    return new Promise<string>((resolve, reject) => {
      const interaction: Interaction = {
        id: randomUUID(), text: input.text, kind: input.kind,
        ...(input.review ? { review: { ...input.review } } : {}),
        ...(input.fallback === undefined ? {} : { fallback: input.fallback }),
      };
      const aborted = () => {
        if (this.pending?.interaction.id !== interaction.id) return;
        this.clear();
        reject(input.signal?.reason ?? new Error("Interaction cancelled."));
      };
      this.pending = { interaction, resolve, reject, unsubscribe: () => input.signal?.removeEventListener("abort", aborted) };
      input.signal?.addEventListener("abort", aborted, { once: true });
      this.notify();
    });
  }

  // Return an independent copy so observers cannot mutate a pending approval.
  snapshot(): Interaction | undefined {
    return this.pending ? structuredClone(this.pending.interaction) : undefined;
  }

  // Settle only the exact interaction the user viewed.
  answer(id: string, text: string): void {
    if (!this.pending || id !== this.pending.interaction.id) throw new Error("Interaction is stale or already answered.");
    this.validateText(text);
    const pending = this.pending;
    const answer = text.trim() ? text : pending.interaction.fallback ?? "";
    this.clear();
    pending.resolve(answer);
  }

  // Route a terminal answer to the current question without accepting stale web IDs.
  answerCurrent(text: string): boolean {
    if (!this.pending) return false;
    this.answer(this.pending.interaction.id, text);
    return true;
  }

  // Reject unresolved questions rather than implicitly approving them at shutdown.
  close(): void {
    if (this.closed) return;
    this.closed = true;
    const pending = this.pending;
    this.clear();
    pending?.reject(new Error("Interaction broker is closed."));
  }

  // Bound question, fallback, and answer text at the broker boundary.
  private validateText(text: string): void {
    if (typeof text !== "string" || text.length > 4000) throw new Error("Interaction text must be a string of at most 4000 characters.");
  }

  // Remove cancellation listeners before publishing the cleared state.
  private clear(): void {
    if (!this.pending) return;
    this.pending.unsubscribe();
    this.pending = undefined;
    this.notify();
  }

  // Keep observer failures from leaving a question unresolved or consuming its answer.
  private notify(): void {
    try { this.options.onChange?.(this.snapshot()); } catch {}
  }
}
