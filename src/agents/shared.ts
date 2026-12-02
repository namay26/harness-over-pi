import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Spec } from "../types.ts";
import { describeBackend } from "../backend/recommend.ts";
import { describeSteps } from "../spec/steps.ts";
export { appLogsTool } from "../tools/diagnostics.ts";

export function describeSpec(spec: Spec): string {
  return [
    `Idea: ${spec.idea}`,
    "Deliverables:",
    ...spec.deliverables.map((d) => `- ${d.id}: ${d.does}\n  check: ${d.check}${(d.sources ?? []).map((source) => `\n  source: ${source.referenceId} / ${source.locator}${source.quote ? ` / ${JSON.stringify(source.quote)}` : ""}`).join("")}`),
    describeSteps(spec),
    `Decisions: ${spec.areas.map((a) => `${a.area}: ${a.guess}`).join("; ")}`,
    `People sign in: ${spec.needsAccounts ? "yes" : "no"}`,
    ...describeBackend(spec),
    `Not building: ${spec.notBuilding.join(", ") || "-"}`,
    `Constraints: ${spec.constraints.join(", ") || "-"}`,
  ].join("\n");
}

/** Files placed in a prompt up front, because each read the model makes costs a request. */
export function fileBlocks(base: string, files: string[]): string {
  return files.filter((file) => existsSync(join(base, file)))
    .map((file) => `<file path="${file}">\n${readFileSync(join(base, file), "utf8")}</file>`)
    .join("\n");
}

export const textResult = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
