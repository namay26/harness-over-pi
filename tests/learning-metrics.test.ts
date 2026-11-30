import { describe, expect, it } from "vitest";
import { addMetric, metricTotals, newMetrics } from "../src/learning/metrics.ts";

describe("measured model and tool metadata", () => {
  it("keeps missing usage and cost unknown", () => {
    const metrics = newMetrics(1);
    addMetric(metrics, { type: "request" });
    expect(metricTotals(metrics)).toMatchObject({ modelRequests: 1, costUsd: null, tokens: undefined, costSource: "unknown" });
    addMetric(metrics, { type: "response" });
    expect(metricTotals(metrics).costUsd).toBe(null);
  });

  it("distinguishes provider billing from catalog estimates including measured free calls", () => {
    const metrics = newMetrics();
    addMetric(metrics, { type: "request" });
    addMetric(metrics, { type: "response", input: 100, output: 20, costUsd: 0, fromProvider: false });
    expect(metricTotals(metrics)).toMatchObject({ tokens: { input: 100, output: 20 }, costUsd: 0, costSource: "catalog-estimate" });
    addMetric(metrics, { type: "request" });
    addMetric(metrics, { type: "response", input: 20, output: 5, costUsd: 0.01, fromProvider: true });
    expect(metricTotals(metrics)).toMatchObject({ tokens: { input: 120, output: 25 }, costUsd: 0.01, costSource: "mixed" });
  });

  it("does not present partially known totals as the cost of all model attempts", () => {
    const metrics = newMetrics();
    addMetric(metrics, { type: "request" });
    addMetric(metrics, { type: "response", input: 100, output: 20, costUsd: 1, fromProvider: true });
    addMetric(metrics, { type: "request" });
    addMetric(metrics, { type: "response" });
    expect(metricTotals(metrics)).toMatchObject({ modelRequests: 2, costUsd: null, tokens: undefined });
  });

  it("records bounded names by role without tool argument payloads", () => {
    const metrics = newMetrics();
    addMetric(metrics, { type: "exposed", role: "builder", tools: ["read", "write", "read"] });
    addMetric(metrics, { type: "used", role: "builder", tool: "write" });
    addMetric(metrics, { type: "used", role: "builder", tool: "write" });
    expect(metricTotals(metrics)).toMatchObject({ exposedTools: ["builder:read", "builder:write"], usedTools: ["builder:write"] });
  });
});
