import { normalizeGuidanceUses, type GuidanceUse } from "./guidance/store.ts";
import type { Role } from "../config.ts";

export type MetricEvent = { type: "guidance"; entries: GuidanceUse[] } | { type: "request" } | { type: "exposed"; role: Role; tools: string[] }
  | { type: "used"; role: Role; tool: string }
  | { type: "response"; input?: number; output?: number; costUsd?: number; fromProvider?: boolean };

export interface RunMetrics {
  startedAt: number;
  modelRequests: number;
  responses: number;
  inputTokens: number;
  outputTokens: number;
  knownUsage: number;
  knownCosts: number;
  providerCosts: number;
  totalCostUsd: number;
  exposedTools: string[];
  usedTools: string[];
  guidanceUsed?: GuidanceUse[];
}

// Start one measurement record per durable execution attempt.
export function newMetrics(now = Date.now()): RunMetrics {
  return { startedAt: now, modelRequests: 0, responses: 0, inputTokens: 0, outputTokens: 0, knownUsage: 0,
    knownCosts: 0, providerCosts: 0, totalCostUsd: 0, exposedTools: [], usedTools: [] };
}

// Aggregate metadata without storing prompts, tool arguments, or secrets.
export function addMetric(metrics: RunMetrics, event: MetricEvent): void {
  if (event.type === "guidance") { metrics.guidanceUsed = normalizeGuidanceUses([...(metrics.guidanceUsed ?? []), ...event.entries]); return; }
  if (event.type === "request") { metrics.modelRequests++; return; }
  if (event.type === "exposed") { metrics.exposedTools = [...new Set([...metrics.exposedTools, ...event.tools.map((name) => `${event.role}:${name}`)])]; return; }
  if (event.type === "used") { metrics.usedTools = [...new Set([...metrics.usedTools, `${event.role}:${event.tool}`])]; return; }
  metrics.responses++;
  if (event.input !== undefined && event.output !== undefined && Number.isFinite(event.input) && Number.isFinite(event.output) && event.input >= 0 && event.output >= 0) {
    metrics.knownUsage++;
    metrics.inputTokens += event.input;
    metrics.outputTokens += event.output;
  }
  if (event.costUsd !== undefined && Number.isFinite(event.costUsd) && event.costUsd >= 0) {
    metrics.knownCosts++;
    metrics.totalCostUsd += event.costUsd;
    if (event.fromProvider) metrics.providerCosts++;
  }
}

// Report complete usage and costs only when every request has a measured response.
export function metricTotals(metrics: RunMetrics) {
  const complete = metrics.modelRequests > 0 && metrics.responses === metrics.modelRequests;
  const costKnown = complete && metrics.knownCosts === metrics.responses;
  return {
    modelRequests: metrics.modelRequests,
    tokens: complete && metrics.knownUsage === metrics.responses ? { input: metrics.inputTokens, output: metrics.outputTokens } : undefined,
    costUsd: costKnown ? metrics.totalCostUsd : null,
    costSource: !costKnown ? "unknown" as const : metrics.providerCosts === metrics.responses ? "provider" as const
      : metrics.providerCosts === 0 ? "catalog-estimate" as const : "mixed" as const,
    exposedTools: metrics.exposedTools, usedTools: metrics.usedTools, guidanceUsed: metrics.guidanceUsed ?? [],
  };
}
