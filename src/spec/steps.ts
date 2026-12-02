import type { PlanStep, Spec } from "../types.ts";

// Supply deterministic working slices for approved specs created before checkpoints existed.
export function planSteps(spec: Spec): PlanStep[] {
  return spec.steps ?? spec.deliverables.map((deliverable, index) => ({
    id: `S${index + 1}`, objective: deliverable.does, deliverableIds: [deliverable.id],
    dependsOn: index ? [`S${index}`] : [], expectedBehavior: deliverable.check, check: "behavior",
  }));
}

// Show the same implementation plan to the approver and the builder.
export function describeSteps(spec: Spec): string {
  return "Implementation checkpoints:\n" + planSteps(spec).map(step =>
    `  ${step.id}: ${step.objective} (${step.deliverableIds.join(", ")}; ${step.check})\n    Expected: ${step.expectedBehavior}\n    After: ${step.dependsOn.join(", ") || "start"}`).join("\n");
}

// Reject ambiguous plans before either approval or checkpoint execution.
export function validateSteps(spec: Spec): string[] {
  const problems: string[] = [];
  const seen = new Set(spec.deliverables.map(d => d.id));
  if (spec.steps) {
    const steps = new Set<string>();
    const covered = new Set<string>();
    if (!spec.steps.length || spec.steps.length > 20) problems.push("plan needs 1 to 20 steps");
    for (const step of spec.steps) {
      if (!/^S[1-9]\d*$/.test(step.id) || steps.has(step.id)) problems.push(`invalid or duplicate step: ${step.id}`);
      if (!step.objective.trim() || !step.expectedBehavior.trim()) problems.push(`${step.id}: describe the objective and expected behavior`);
      if (!["code", "behavior", "schema", "dependencies"].includes(step.check)) problems.push(`${step.id}: invalid check category`);
      if (!step.deliverableIds.length || step.deliverableIds.some(id => !seen.has(id))) problems.push(`${step.id}: reference approved deliverables`);
      if (step.dependsOn.some(id => !steps.has(id))) problems.push(`${step.id}: dependencies must reference earlier steps`);
      step.deliverableIds.forEach(id => covered.add(id));
      steps.add(step.id);
    }
    if (spec.deliverables.some(d => !covered.has(d.id))) problems.push("plan must cover every deliverable");
  }
  return problems;
}
