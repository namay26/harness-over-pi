import { lstatSync, readFileSync } from "node:fs";
import type { Lease, RunStore } from "../../runs/store.ts";
import { listOutcomes } from "../outcomes.ts";
import { GuidanceStore, type GuidanceCandidate } from "./store.ts";
import { evaluateGuidance } from "./evaluate.ts";

// Provide host-only candidate administration without adding an agent mutation tool.
export async function guidanceCommand(runs: RunStore, lease: () => Lease, args: string[], signal?: AbortSignal): Promise<unknown> {
  const store = new GuidanceStore(runs, lease);
  const [action = "list", ...rest] = args;
  if (action === "list" && !rest.length) return store.list().map(record => ({ id: record.id, version: record.version,
    hash: record.hash, scope: record.scope, eligible: store.eligible(record), evaluatedAt: record.evaluation?.at, expiresAt: record.evaluation?.expiresAt }));
  if (action === "usage" && !rest.length) return listOutcomes(runs).filter(outcome => outcome.guidanceUsed?.length)
    .map(outcome => ({ runId: outcome.runId, attempt: outcome.attempt, status: outcome.status, verified: outcome.verified,
      userSignal: outcome.userSignal, guidanceUsed: outcome.guidanceUsed }));
  if (action === "add" && rest.length) {
    const file = rest.join(" ");
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16000) throw new Error("Use an ordinary candidate JSON file of at most 16 KB.");
    const record = store.add(JSON.parse(readFileSync(file, "utf8")) as GuidanceCandidate);
    return { id: record.id, version: record.version, hash: record.hash, eligible: false };
  }
  if (action === "disable" && rest.length === 1) { store.disable(rest[0]!); return { disabled: rest[0] }; }
  if (action === "evaluate" && rest.length === 3 && /^[1-9]\d*$/.test(rest[1]!)) {
    await evaluateGuidance(store, rest[0]!, Number(rest[1]), rest[2]!, signal);
    return { id: rest[0], version: Number(rest[1]), evaluated: true };
  }
  throw new Error("Usage: /guidance [list|usage|add <JSON path>|disable <id>|evaluate <id> <version> <host-suite>]");
}
