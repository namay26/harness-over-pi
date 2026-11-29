import type { Result, Spec } from "../types.ts";

export interface SpecTurn {
  spec?: Spec;
  reply?: string;
}

export interface Agents {
  spec(input: { messages: string[]; previous: Spec | null; mode?: "discussion" }): Promise<SpecTurn>;
  build(input: { spec: Spec; failure: string | null; changes: string | null }): Promise<void>;
  writeTests(input: { spec: Spec; ids: string[] }): Promise<void>;
  reviewTests?(input: { spec: Spec; changes: { name: string; before: string; after: string }[]; results: Result[] }): Promise<{ approved: boolean; reason: string }>;
  triage(input: { spec: Spec; failures: Result[] }): Promise<{ testsChanged: boolean; notes: string }>;
}

export interface UI {
  say(text: string): void;
  ask(question: string, fallback: string, kind?: "question" | "approval"): Promise<string>;
  confirm(text: string): Promise<boolean>;
}
