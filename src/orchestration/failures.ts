export type FailureKind = "application" | "incorrect-test" | "environment" | "unsupported" | "provider";
export interface FailureDecision {
  kind: FailureKind;
  recovery: "builder" | "verifier" | "operator" | "user" | "retry";
  reason: string;
}

export interface FailureEvidence {
  operation: string;
  expected: string;
  observed: string;
}

export class CheckFailure extends Error {
  constructor(message: string, readonly kind: FailureKind, readonly evidence: FailureEvidence) {
    super(message);
    this.name = "CheckFailure";
  }
}

// Keep infrastructure, unsupported scope, and bad evidence out of application repair loops.
export function classifyFailure(failure: string | Error, stage: "build" | "checks" | "verify" = "checks"): FailureDecision {
  if (failure instanceof CheckFailure) {
    const recovery = { application: "builder", "incorrect-test": "verifier", environment: "operator", unsupported: "user", provider: "retry" } as const;
    return { kind: failure.kind, recovery: recovery[failure.kind], reason: failure.message };
  }
  const detail = typeof failure === "string" ? failure : failure.message;
  if (/Test rewrite not accepted:|Test not counted:|No test for this deliverable|test\.(?:skip|only|fixme)|asserts nothing|test.*(?:syntax error|parse error)/i.test(detail)) {
    return { kind: "incorrect-test", recovery: "verifier", reason: "Verification evidence needs correction or independent review." };
  }
  if (/operator-reviewed migration|Supabase test reset failed|Supabase is unconfigured|Supabase (?:development|test|production) (?:requires|needs)|reviewed schemaHash/i.test(detail)) {
    return { kind: "environment", recovery: "operator", reason: "Configure the required backend or review/apply the database migration; preserve the approved requirements." };
  }
  if (/Builder checkpoints incomplete|BudgetExhausted|request limit|rate.?limit|provider (?:returned error|request failed|unavailable)|openrouter|builder finished without changing|model.*(?:unavailable|stalled|without a diagnosis|without changing|without calling|invalid|request failed|not registered)|\b(?:429|502|503)\b.*(?:model|API)/i.test(detail)) {
    return { kind: "provider", recovery: "retry", reason: "Model/provider work stopped; existing bounded fallback applies, then explicit resume is required." };
  }
  if (/cannot connect to the docker|docker.*(?:not found|ENOENT|daemon|permission denied)|spawn docker|Could not start the sandbox|Could not install the test packages|EAI_AGAIN|ENOTFOUND|ENETUNREACH|ECONNREFUSED|ETIMEDOUT|no space left on device|port is already allocated|address already in use|network.*(?:unavailable|timed out)|tests did not produce a report/i.test(detail)) {
    return { kind: "environment", recovery: "operator", reason: "Repair the runtime, network or test environment before resuming." };
  }
  return { kind: "application", recovery: "builder", reason: `${stage === "verify" ? "Browser evidence" : "Application checks"} indicates an application defect.` };
}
