import type { FailureKind, FailureEvidence } from "../orchestration/failures.ts";
import type { PlanStep } from "../types.ts";

export interface CheckpointCheck {
  name: string;
  status: "pass" | "fail" | "untested";
  evidence: string;
  detail?: FailureEvidence;
}

export interface CheckpointReport {
  revision?: string;
  checks: CheckpointCheck[];
  failureKind?: FailureKind;
  fingerprint?: string;
  stopReason?: "external_blocker" | "attempt_limit" | "no_progress";
}

export interface CheckpointAttempt extends CheckpointReport {
  revision: string;
  summary: string;
  at: number;
  durationMs: number;
  changedFiles: string[];
}

export interface StepProgress {
  plan: PlanStep;
  status: "pending" | "active" | "checking" | "passed" | "failed" | "blocked";
  attempts: CheckpointAttempt[];
  revision?: string;
}

export interface CheckpointState {
  job: string;
  sourceFiles?: Record<string, string>;
  steps: StepProgress[];
}
