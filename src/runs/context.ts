import { AsyncLocalStorage } from "node:async_hooks";
import type { Result } from "../types.ts";
import type { FailureKind } from "../orchestration/failures.ts";
import type { TaskDecision } from "../orchestration/policy.ts";
import type { MetricEvent, RunMetrics } from "../learning/metrics.ts";
import { resolve } from "node:path";

export interface ExecutionContext {
  chatId?: string;
  readOnly?: boolean;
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
const scope = new AsyncLocalStorage<{ dir: string; context: ExecutionContext }>();

// Bind one active run to its project for tool, process and state guards.
export function bindExecution(dir: string, context: ExecutionContext): () => void {
  const key = resolve(dir);
  if (executions.has(key)) throw new Error("Project already has an active execution context.");
  executions.set(key, context);
  return () => { if (executions.get(key) === context) executions.delete(key); };
}

export function executionFor(dir: string): ExecutionContext | undefined {
  const current = scope.getStore();
  return current?.dir === resolve(dir) ? current.context : executions.get(resolve(dir));
}

// Isolate concurrent chat execution across asynchronous model calls and tool callbacks.
export function withExecution<T>(dir: string, context: ExecutionContext, work: () => T): T {
  return scope.run({ dir: resolve(dir), context }, work);
}

// Keep conversational runs from modifying project requirements or workflow state.
export function assertProjectMutation(dir: string): void {
  assertExecution(dir);
  if (executionFor(dir)?.readOnly) throw new Error("Read-only discussion cannot change project state. Submit an implementation request to the project queue.");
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
