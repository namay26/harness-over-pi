import type { Result } from "../types.ts";
import type { FailureKind } from "../orchestration/failures.ts";
import type { TaskDecision } from "../orchestration/policy.ts";
import type { MetricEvent, RunMetrics } from "../learning/metrics.ts";
import { resolve } from "node:path";

export interface ExecutionContext {
  chatId?: string;
  checkpoint?(): void;
  contextUsed?: { id: string; updatedAt: number }[];
  id: string;
  task?: TaskDecision;
  observation?: { verified: boolean; results: Result[]; repairs: number; failureKind?: FailureKind };
  feedback?: { scopeApprovals: number; scopeCorrections: number };
  persist?(): void;
  signal: AbortSignal;
  metrics?: RunMetrics;
  observe?(event: MetricEvent): void;
  authorize(): void;
  step?(key: string, status: "running" | "complete" | "failed", data?: unknown): void;
}

const executions = new Map<string, ExecutionContext>();

// Bind one active run to its project for tool, process and state guards.
export function bindExecution(dir: string, context: ExecutionContext): () => void {
  const key = resolve(dir);
  if (executions.has(key)) throw new Error("Project already has an active execution context.");
  executions.set(key, context);
  return () => { if (executions.get(key) === context) executions.delete(key); };
}

export function executionFor(dir: string): ExecutionContext | undefined {
  return executions.get(resolve(dir));
}

// Check ownership before mutations and propagate cancellation immediately.
export function assertExecution(dir: string, ignoreCancellation = false): void {
  const context = executionFor(dir);
  context?.authorize();
  if (!ignoreCancellation) context?.signal.throwIfAborted();
}

// Record execution attempts around resumable workflow operations.
export async function runStep<T>(dir: string, key: string, work: () => Promise<T>): Promise<T> {
  assertExecution(dir);
  const context = executionFor(dir);
  context?.step?.(key, "running");
  try {
    const result = await work();
    assertExecution(dir);
    context?.step?.(key, "complete");
    return result;
  } catch (error) {
    context?.step?.(key, "failed", { error: (error as Error).message.slice(0, 1000) });
    throw error;
  }
}

// Wait without keeping cancelled model requests in the rate-limit queue.
export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const aborted = () => { clearTimeout(timer); reject(signal?.reason ?? new Error("Execution aborted.")); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", aborted); resolve(); }, ms);
    signal?.addEventListener("abort", aborted, { once: true });
  });
}
