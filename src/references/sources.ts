import type { Spec } from "../types.ts";
import { ReferenceStore } from "./store.ts";

// Reject invented document citations and quotes before a spec can be approved.
export function validateReferenceSources(spec: Spec, store: ReferenceStore): string[] {
  const problems: string[] = [];
  for (const deliverable of spec.deliverables) {
    for (const source of deliverable.sources ?? []) {
      try {
        const reference = store.read(source.referenceId);
        if (reference.kind === "image") {
          if (source.locator !== "image" || source.quote) problems.push(`${deliverable.id}: image citations use locator 'image' without a text quote`);
          continue;
        }
        const section = reference.sections.find((section) => section.locator === source.locator);
        if (!section || !source.quote?.trim() || !section.text.includes(source.quote)) {
          problems.push(`${deliverable.id}: source quote must appear exactly in the cited reference section`);
        }
      } catch {
        problems.push(`${deliverable.id}: unknown or unreadable reference ${source.referenceId}`);
      }
    }
  }
  return problems;
}
