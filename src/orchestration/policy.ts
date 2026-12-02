import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { captureSource } from "../preview/source.ts";
import { diffSpec, type SpecDiff } from "../spec/diff.ts";
import type { Spec } from "../types.ts";

export type TaskRoute = "discussion" | "small-change" | "feature";
export type TaskRisk = "authentication" | "authorization" | "schema" | "dependencies" | "deployment";
export interface TaskDecision {
  policy: string;
  request: string;
  baselineVerified: boolean;
  route: TaskRoute;
  checks: "none" | "visual" | "full";
  risks: TaskRisk[];
  reasons: string[];
  affectedIds: string[];
  capabilityBudget: number;
  sourceBaseline?: Record<string, string>;
}

const RISK_WORDS: Record<TaskRisk, RegExp> = {
  authentication: /\b(auth(?:entication)?|sign[ -]?(?:in|up)|log[ -]?in|password|session|oauth)\b/i,
  authorization: /\b(authori[sz]ation|permissions?|ownership|access control|roles?|private|public|tenant|isolation)\b/i,
  schema: /\b(schema|migration|database|tables?|columns?|drizzle|sql|nosql|postgres|mongodb|supabase)\b/i,
  dependencies: /\b(dependenc(?:y|ies)|packages?|npm|libraries|framework|upgrade|install)\b/i,
  deployment: /\b(deploy(?:ment)?|production|hosting|docker|environment variables?|secrets?)\b/i,
};
const CHANGE = /\b(add|build|create|implement|change|update|replace|remove|delete|fix|make|set|move|connect|integrate|install|deploy|enable|disable|redesign|adjust|increase|decrease|rename)\b/i;
const MIXED_CHANGE = new RegExp(`(?:\\b(?:and|then|also|please|now)\\s+|[;,.]\\s*)(?:${CHANGE.source}|\\b(?:run|apply|execute)\\b)`, "i");
const DIRECT_CHANGE = new RegExp(`\\b(?:can|could|would|will)\\s+you\\s+(?:${CHANGE.source}|\\b(?:run|apply|execute)\\b)`, "i");
const VISUAL = /\b(colou?r|background|font|spacing|padding|margin|border|radius|size|width|height|alignment|align|css|style|styling|typography)\b/i;

// Recognize explicit questions conservatively; uncertain requests use the full route.
export function isDiscussion(message: string): boolean {
  const text = message.replace(/^Feedback(?: on preview revision [^\n]+)?:\s*/i, "").trim().replace(/’/g, "'");
  if (/^(?:hi|hello|hey|thanks|thank you)[!. ]*$/i.test(text)) return true;
  if (MIXED_CHANGE.test(text) || DIRECT_CHANGE.test(text)) return false;
  const greeting = /^(?:hi|hello|hey)\b[!,. ]*/i;
  const content = text.replace(greeting, "").trim();
  if (/^(?:(?:help me|(?:can|could|would) you)\s+)?(?:plan|brainstorm|discuss|outline|suggest|recommend)\b/i.test(content)) return true;
  if (greeting.test(text) && !CHANGE.test(text)
    && !/\b(want|need|looking for|help me|app|website|dashboard|system|tool|feature)\b/i.test(content)) return true;
  if (/\b(?:do not|don't|without)\s+(?:change|modify|build|implement)\b/i.test(text)) return /^(?:explain|describe|compare|what|why|how|can|could|tell me)\b/i.test(content);
  return /^(?:explain|describe|compare|what|why|how|does|is|are|should|tell me about)\b/i.test(content) && !CHANGE.test(text);
}

// Identify mandatory verification risks from the user's request.
export function requestRisks(message: string): TaskRisk[] {
  return (Object.keys(RISK_WORDS) as TaskRisk[]).filter((risk) => RISK_WORDS[risk].test(message));
}

// Classify tasks with a structured, versioned decision and conservative defaults.
export function classifyTask(message: string, previous: Spec | null, next?: Spec, baselineVerified = false): TaskDecision {
  const risks = requestRisks(message);
  let diff: SpecDiff | undefined;
  if (previous && next) {
    diff = diffSpec(previous, next);
    if (previous.needsAccounts !== next.needsAccounts) risks.push("authentication");
    if (JSON.stringify(previous.backendRequirements) !== JSON.stringify(next.backendRequirements)) risks.push("schema");
    const changed = [...diff.added, ...diff.changed].map((item) => `${item.does}\n${item.check}`).join("\n");
    risks.push(...requestRisks(changed), ...requestRisks(diff.decisions.join("\n")));
  }
  const uniqueRisks = [...new Set(risks)];
  if (!next && isDiscussion(message)) return {
    policy: "mvp-routes-v1", request: message, baselineVerified, route: "discussion", checks: "none", risks: uniqueRisks,
    reasons: ["Read-only question or discussion; application execution is disabled."], affectedIds: [], capabilityBudget: 2,
  };
  const bounded = previous && baselineVerified && CHANGE.test(message) && VISUAL.test(message) && uniqueRisks.length === 0
    && (!diff || (diff.added.length === 0 && diff.removed.length === 0 && diff.changed.length <= 2 && diff.decisions.length === 0));
  return {
    policy: "mvp-routes-v1", request: message, baselineVerified, route: bounded ? "small-change" : "feature", checks: bounded ? "visual" : "full",
    risks: uniqueRisks, affectedIds: diff ? [...diff.added, ...diff.changed].map((item) => item.id) : [],
    reasons: [bounded ? "Bounded visual request against a verified application; source changes must confirm this scope."
      : uniqueRisks.length ? `Mandatory full checks: ${uniqueRisks.join(", ")}.` : "New, broad or uncertain scope uses the full build route."],
    capabilityBudget: bounded ? 3 : 5,
  };
}

// Capture source fingerprints so a resumed build cannot evade the visual-change boundary.
export function sourceBaseline(projectDir: string): Record<string, string> | undefined {
  const root = join(projectDir, "app");
  if (!existsSync(root)) return undefined;
  return Object.fromEntries([...captureSource(root).files].map(([name, body]) => [name, createHash("sha256").update(body).digest("hex")]));
}

// Escalate from visual checks when actual edited files cross the bounded CSS-only path.
export function assessChanges(task: TaskDecision, current: Record<string, string> | undefined): TaskDecision {
  if (!task.sourceBaseline || !current) return task.route === "small-change"
    ? { ...task, route: "feature", checks: "full", reasons: [...task.reasons, "Source baseline unavailable; full checks required."] } : task;
  const changed = [...new Set([...Object.keys(task.sourceBaseline), ...Object.keys(current)])]
    .filter((name) => task.sourceBaseline![name] !== current[name]);
  const risks = new Set(task.risks);
  for (const name of changed) {
    if (/auth|session|sign-in|sign-up|password/i.test(name)) risks.add("authentication");
    if (/permission|require-user|middleware|ownership|tenant/i.test(name)) risks.add("authorization");
    if (name.startsWith("src/db/") || name.startsWith("drizzle/") || (name.startsWith("supabase/") && name.endsWith(".sql")) || /drizzle\.config\./.test(name)) risks.add("schema");
    if (/(?:^|\/)(?:package(?:-lock)?\.json|.*lock.*|next\.config\.[^/]+)$/.test(name)) risks.add("dependencies");
    if (/docker|compose|\.env|deploy|runtime/i.test(name)) risks.add("deployment");
  }
  const visualOnly = changed.length > 0 && changed.length <= 3 && changed.every((name) => /^src\/.*\.css$/.test(name));
  const escalated = task.route === "small-change" && (!visualOnly || risks.size > 0);
  return { ...task, risks: [...risks], ...(escalated ? {
    route: "feature" as const, checks: "full" as const,
    reasons: [...task.reasons, "Actual changes exceed the CSS-only boundary; full checks required."],
  } : {}) };
}
