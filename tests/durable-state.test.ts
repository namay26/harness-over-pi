import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bindStateStore, loadDraft, loadSpec, loadState, saveDraft, saveSpec, saveState } from "../src/state.ts";
import { RunStore } from "../src/runs/store.ts";
import { bindExecution } from "../src/runs/context.ts";
import { projectDir } from "./fakes.ts";
import { spec } from "./helpers.ts";

describe("SQLite state authority and JSON migration", () => {
  it("imports legacy state, approved spec and draft once while retaining original JSON", () => {
    const dir = projectDir();
    const base = join(dir, ".builder");
    mkdirSync(base);
    const state = { ...loadState(dir), stage: "build" as const, messages: ["legacy requirements"], specVersion: 1 };
    const approved = spec();
    const draft = { ...approved, idea: "Updated draft" };
    writeFileSync(join(base, "state.json"), JSON.stringify(state));
    writeFileSync(join(base, "spec.json"), JSON.stringify(approved));
    writeFileSync(join(base, "draft.json"), JSON.stringify(draft));
    expect(loadState(dir)).toEqual(state);
    expect(loadSpec(dir)).toEqual(approved);
    expect(loadDraft(dir)).toEqual(draft);
    writeFileSync(join(base, "state.json"), JSON.stringify({ ...state, messages: ["stale JSON"] }));
    writeFileSync(join(base, "spec.json"), JSON.stringify({ ...approved, idea: "stale spec" }));
    expect(loadState(dir).messages).toEqual(["legacy requirements"]);
    expect(loadSpec(dir)).toEqual(approved);
    expect(JSON.parse(readFileSync(join(base, "draft.json"), "utf8"))).toEqual(draft);
  });

  it("persists new state and spec changes in SQLite rather than updating legacy files", () => {
    const dir = projectDir();
    const base = join(dir, ".builder");
    mkdirSync(base);
    const initial = { ...loadState(dir), messages: ["original"] };
    writeFileSync(join(base, "state.json"), JSON.stringify(initial));
    loadState(dir);
    const next = { ...initial, stage: "verify" as const, messages: ["updated"] };
    saveState(dir, next);
    saveSpec(dir, spec());
    saveDraft(dir, { ...spec(), idea: "new draft" });
    const store = new RunStore(dir);
    try {
      expect(store.getValue("state")).toEqual(next);
      expect(store.getValue("spec")).toEqual(spec());
      expect(store.getValue<{ idea: string }>("draft")?.idea).toBe("new draft");
      expect(JSON.parse(readFileSync(join(base, "state.json"), "utf8"))).toEqual(initial);
    } finally { store.close(); }
  });

  it("rejects stale bound-worker state mutations after takeover", () => {
    const dir = projectDir();
    let now = 1000;
    const first = new RunStore(dir, () => now);
    const second = new RunStore(dir, () => now);
    const lease = first.acquire("first", 100);
    const unbind = bindStateStore(dir, first, () => lease);
    try {
      const state = { ...loadState(dir), messages: ["owned"] };
      saveState(dir, state);
      now += 101;
      second.acquire("second", 100);
      expect(() => saveState(dir, { ...state, messages: ["stale"] })).toThrow("lost or expired");
      expect(second.getValue<{ messages: string[] }>("state")?.messages).toEqual(["owned"]);
    } finally { unbind(); first.close(); second.close(); }
  });

  it("rejects cancelled execution writes while preserving the prior saved state", () => {
    const dir = projectDir();
    const store = new RunStore(dir);
    const lease = store.acquire("worker", 1000);
    const unbindState = bindStateStore(dir, store, () => lease);
    const abort = new AbortController();
    const unbindRun = bindExecution(dir, { id: "run", signal: abort.signal, authorize: () => store.assertLease(lease) });
    try {
      const state = { ...loadState(dir), messages: ["saved"] };
      saveState(dir, state);
      abort.abort(new Error("cancelled"));
      expect(() => saveState(dir, { ...state, messages: ["after cancellation"] })).toThrow("cancelled");
      expect(store.getValue<{ messages: string[] }>("state")?.messages).toEqual(["saved"]);
    } finally { unbindRun(); unbindState(); store.close(); }
  });
});
