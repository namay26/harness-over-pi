import type { TaskDecision } from "./orchestration/policy.ts";
import type { FailureDecision } from "./orchestration/failures.ts";

export type { Role } from "./config.ts";
import type { Role } from "./config.ts";

export type AreaName = "users" | "visibility" | "data" | "services" | "core";

export interface Area {
  area: AreaName;
  guess: string;
  other: string;
  builtDifferently: boolean;
  settledBy: string | null;
  question: string;
}

export interface Deliverable {
  id: string;
  does: string;
  source: "said" | "asked" | "assumed";
  check: string;
  sources?: { referenceId: string; locator: string; quote?: string }[];
}

export interface PlanStep {
  id: string;
  objective: string;
  deliverableIds: string[];
  dependsOn: string[];
  expectedBehavior: string;
  check: "code" | "behavior" | "schema" | "dependencies";
}

export interface Spec {
  idea: string;
  areas: Area[];
  deliverables: Deliverable[];
  steps?: PlanStep[];
  notBuilding: string[];
  constraints: string[];
  needsAccounts: boolean;
  backendRequirements?: BackendRequirements;
  backend?: BackendRecommendation;
}

export interface BackendRequirements {
  provider?: "postgres" | "supabase";
  database?: string;
  externalDatabase?: boolean;
  authenticationProvider?: string;
  storageProvider?: string;
  dataModel: "unspecified" | "relational" | "document" | "key-value" | "none";
  transactions: boolean;
  uploads: boolean;
  realtime: boolean;
  backgroundJobs: boolean;
  services: string[];
}

export interface BackendRecommendation {
  provider?: "postgres" | "supabase";
  recipe: "postgres" | "postgres-auth" | "postgres-storage" | "postgres-auth-storage"
    | "supabase" | "supabase-auth" | "supabase-storage" | "supabase-auth-storage";
  reason: string;
  authentication: "none" | "email-password";
  storage: "none" | "local" | "supabase";
  assumptions: string[];
  advisories: string[];
}

export type Status = "pass" | "fail" | "untested";

export interface Result {
  id: string;
  status: Status;
  evidence: string;
}

export type Stage = "spec" | "approval" | "build" | "checks" | "verify" | "done";

export interface State {
  chatId?: string;
  runId?: string;
  task?: TaskDecision;
  failure?: FailureDecision;
  verifiedSource?: Record<string, string>;
  stage: Stage;
  round: number;
  specVersion: number;
  results: Result[];
  sessions: Partial<Record<Role, string>>;
  messages: string[];
  lastFailure: string | null;
  changes: string | null;
}
