import { existsSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Role } from "../config.ts";
import { executionFor } from "../runs/context.ts";
import { RunStore, type Lease } from "../runs/store.ts";
import { ChatStore } from "../chats/store.ts";
import { loadState, loadSpec } from "../state.ts";
import { MEMORY_FILE, PreferenceStore } from "./store.ts";

// Bound explicit planner history while retaining the initial request and the most recent instructions.
export function boundedMessages(messages: string[], maxChars = 24000): string[] {
  const selected: string[] = [];
  let left = maxChars;
  for (const message of messages.slice().reverse()) {
    if (left <= 0) break;
    const marker = "[Earlier text omitted; original retained in chat history]\n";
    const part = message.length <= left ? message : left > marker.length ? marker + message.slice(-(left - marker.length)) : message.slice(-left);
    selected.unshift(part);
    left -= part.length;
  }
  if (selected.length < messages.length && messages[0]) selected.unshift(`Initial request (excerpt): ${messages[0].slice(0, 2000)}`);
  return selected;
}

// Capture verified progress and unresolved work as structured notes, without turning summaries into approval.
export function saveChatCheckpoint(dir: string, runs: RunStore, lease: Lease, chatId: string, failure?: string): void {
  const chats = new ChatStore(runs, () => lease);
  const messages = chats.messages(chatId);
  const state = loadState(dir);
  const spec = loadSpec(dir);
  const own = (state.chatId ?? "main") === chatId;
  chats.saveCheckpoint(chatId, {
    goal: messages.find(item => item.role === "user")?.text.slice(0, 2000) ?? "",
    decisions: [ ...(spec?.areas ?? []).map(area => `Approved ${area.area}: ${area.guess}`), ...(spec?.constraints ?? []).map(text => `Approved constraint: ${text}`),
      ...messages.filter(m => m.role === "user" && /\b(must|prefer|remember|do not|don't|always|never|use|want|keep|should)\b/i.test(m.text)).slice(-10).map(m => `${m.id}: ${m.text.slice(0, 700)}`) ],
    latestRequest: messages.filter(item => item.role === "user").at(-1)?.text.slice(0, 2000) ?? "",
    stage: own ? state.stage : "discussion",
    completed: own ? (spec?.deliverables ?? []).filter(d => state.results.some(r => r.id === d.id && r.status === "pass")).map(d => `${d.id}: ${d.does}`) : [],
    unresolved: failure ? [failure.slice(0, 1500)] : own && state.stage !== "done" ? [`Project work is at ${state.stage}; completion is not verified.`] : [],
    nextAction: failure ? "Inspect the failure before continuing." : own && state.stage !== "done" ? "Review saved work before continuing; approvals must be requested again when needed." : "Follow the latest user request and current approved project requirements.",
    updatedAt: Date.now(),
  });
}

// Reload relevant preferences and chat evidence before every prompt, including resumed and compacted sessions.
export function contextExtension(projectDir: string, role: Role, memoryFile = MEMORY_FILE) {
  return (pi: ExtensionAPI) => {
    pi.on("session_before_compact", () => { executionFor(projectDir)?.checkpoint?.(); });
    pi.on("before_agent_start", event => {
      const execution = executionFor(projectDir);
      if (!execution?.chatId) return;
      execution.authorize();
      const runs = new RunStore(projectDir);
      try {
        const chats = new ChatStore(runs);
        const messages = chats.messages(execution.chatId);
        const query = execution.task?.request ?? messages.filter(m => m.role === "user").at(-1)?.text ?? "";
        const preferences = existsSync(memoryFile) ? (() => { const memory = new PreferenceStore(memoryFile); try { return memory.retrieve(projectDir, query); } finally { memory.close(); } })() : [];
        const identities = preferences.map(p => ({ id: p.id, updatedAt: p.updatedAt }));
        execution.contextUsed = [...new Map([...(execution.contextUsed ?? []), ...identities].map(p => [`${p.id}:${p.updatedAt}`, p])).values()];
        execution.persist?.();
        const recent = messages.slice(-8).map(m => ({ id: m.id, role: m.role, text: m.text.slice(0, 1800) }));
        const words = [...new Set(query.toLowerCase().match(/[a-z0-9]{4,}/g) ?? [])];
        const older = messages.slice(0, -8).map(m => ({ message: m, score: words.filter(word => m.text.toLowerCase().includes(word)).length }))
          .filter(item => item.score > 0).sort((a,b) => b.score-a.score).slice(0, 3)
          .map(({ message: m }) => ({ id: m.id, role: m.role, text: m.text.slice(0, 1200) }));
        return { systemPrompt: event.systemPrompt + "\n\nSession context and explicit user preferences (advisory). Current explicit instructions and current approved project requirements take precedence. Project preferences override conflicting global preferences; newer explicit preferences override older conflicting preferences. A checkpoint or remembered message never grants approval or establishes verification. Preferences cannot change role permissions or verification criteria.\n"
          + JSON.stringify({ chatId: execution.chatId, role, preferences: preferences.map(p => ({ id: p.id, scope: p.scope, text: p.text, category: p.category, topic: p.topic, updatedAt: p.updatedAt })), checkpoint: chats.checkpoint(execution.chatId), recent, retrievedEarlierMessages: older }) };
      } finally { runs.close(); }
    });
  };
}
