import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { CheckpointState } from "./checkpoints/types.ts";
import type { Spec, State } from "./types.ts";
import { RunStore, type Lease } from "./runs/store.ts";
import { assertExecution, assertProjectMutation, executionFor } from "./runs/context.ts";

const stores = new Map<string, { store: RunStore; lease: () => Lease }>();

// Bind production state writes to the worker's fenced SQLite connection.
export function bindStateStore(dir: string, store: RunStore, lease: () => Lease): () => void {
  const key = resolve(dir);
  stores.set(key, { store, lease });
  return () => { stores.delete(key); };
}

// Use SQLite as authority and import legacy JSON once, retaining the old files.
function value<T>(dir: string, key: string, legacy: string, next?: T): T | null {
  const bound = stores.get(resolve(dir));
  const store = bound?.store ?? new RunStore(dir);
  try {
    if (next !== undefined) {
      assertExecution(dir);
      store.setValue(key, next, bound?.lease());
      return next;
    }
    const saved = store.getValue<T>(key);
    if (saved !== undefined) return saved;
    const old = readJson<T>(legacy);
    if (old !== null) store.setValue(key, old, bound?.lease());
    return old;
  } finally { if (!bound) store.close(); }
}

export function readJson<T>(file: string): T | null {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : null;
}

/** Write through a temp file so an interrupted run never leaves half a file. */
export function writeJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2));
  renameSync(`${file}.tmp`, file);
}

const stateFile = (dir: string) => join(dir, ".builder", "state.json");
const specFile = (dir: string) => join(dir, ".builder", "spec.json");
const draftFile = (dir: string) => join(dir, ".builder", "draft.json");

export function loadState(dir: string): State {
  const state = value<State>(dir, "state", stateFile(dir)) ?? {
    stage: "spec", round: 0, specVersion: 0, results: [], sessions: {}, messages: [], lastFailure: null, changes: null,
  };
  const chatId = executionFor(dir)?.chatId;
  if (chatId) {
    const bound = stores.get(resolve(dir));
    const store = bound?.store ?? new RunStore(dir);
    try { state.messages = store.getValue<string[]>(`chat:${chatId}:planning`) ?? ((state.chatId ?? "main") === chatId ? state.messages : []); }
    finally { if (!bound) store.close(); }
  }
  return state;
}

export const saveState = (dir: string, state: State) => {
  assertProjectMutation(dir);
  const chatId = executionFor(dir)?.chatId ?? state.chatId ?? "main";
  value(dir, `chat:${chatId}:planning`, "", state.messages);
  value(dir, "state", stateFile(dir), state);
};
export const loadSpec = (dir: string) => value<Spec>(dir, "spec", specFile(dir));
export const saveSpec = (dir: string, spec: Spec) => { assertProjectMutation(dir); value(dir, "spec", specFile(dir), spec); };
/** A draft waiting for approval. spec.json only ever holds what the user approved. */
export const loadDraft = (dir: string, chatId = executionFor(dir)?.chatId ?? loadState(dir).chatId ?? "main") => value<Spec>(dir, chatId === "main" ? "draft" : `chat:${chatId}:draft`, chatId === "main" ? draftFile(dir) : "");
export const saveDraft = (dir: string, spec: Spec) => { assertProjectMutation(dir); const chatId = executionFor(dir)?.chatId ?? "main"; value(dir, chatId === "main" ? "draft" : `chat:${chatId}:draft`, "", spec); };

// Persist builder checkpoints through the same fenced connection as pipeline state.
export const loadCheckpoints = (dir: string) => value<CheckpointState>(dir, "checkpoints", join(dir, ".builder", "checkpoints.json"));
export const saveCheckpoints = (dir: string, checkpoints: CheckpointState) => { assertProjectMutation(dir); value(dir, "checkpoints", join(dir, ".builder", "checkpoints.json"), checkpoints); };
