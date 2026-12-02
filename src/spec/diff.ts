import type { Deliverable, Spec } from "../types.ts";
import { recommendBackend } from "../backend/recommend.ts";

export interface SpecDiff {
  added: Deliverable[];
  changed: Deliverable[];
  removed: Deliverable[];
  decisions: string[];
}

/** Compares deliverables by id; ids are stable across follow-ups. */
export function diffSpec(previous: Spec, next: Spec): SpecDiff {
  const find = (spec: Spec, id: string) => spec.deliverables.find((d) => d.id === id);
  return {
    added: next.deliverables.filter((d) => !find(previous, d.id)),
    changed: next.deliverables.filter((d) => {
      const old = find(previous, d.id);
      return old && (old.does !== d.does || old.check !== d.check);
    }),
    removed: previous.deliverables.filter((d) => !find(next, d.id)),
    decisions: [
      ...(previous.needsAccounts === next.needsAccounts ? [] : [`people sign in: ${next.needsAccounts ? "yes" : "no"}`]),
      ...(previous.constraints.join() === next.constraints.join() ? [] : [`constraints: ${next.constraints.join(", ") || "none"}`]),
      ...(JSON.stringify(recommendBackend(previous)) === JSON.stringify(recommendBackend(next))
        && JSON.stringify(previous.backendRequirements) === JSON.stringify(next.backendRequirements) ? []
        : [`backend recipe: ${recommendBackend(next).recipe}`]),
    ],
  };
}

export const isUnchanged = (diff: SpecDiff) => Object.values(diff).every((list) => list.length === 0);

export function renderChanges(diff: SpecDiff): string {
  const lines = [
    ...(["added", "changed", "removed"] as const).flatMap((kind) => diff[kind].flatMap((d) => [
      `  ${kind} ${d.id}: ${d.does}`,
      ...(kind === "removed" ? [] : [
        `      check: ${d.check}`,
        ...(d.sources ?? []).map((source) => `      source: ${source.referenceId} / ${source.locator}${source.quote ? ` / ${JSON.stringify(source.quote)}` : ""}`),
      ]),
    ])),
    ...diff.decisions.map((line) => `  ${line}`),
  ];
  return lines.join("\n") || "  nothing";
}
