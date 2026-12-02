import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { PREFERENCE_CATEGORIES, type PreferenceStatement } from "./preferences.ts";
import { PreferenceStore, preferenceTextProblem, type Preference } from "./store.ts";

const PERSONAL = /^(?:(?:actually|also|by the way|from now on)[,:]?\s+)*(?:I\s+(?:(?:generally|usually|always|typically|now)\s+)*(?:prefer|like|(?:don't|do not)\s+like)\b|my\s+(?:general\s+)?(?:preference|default)\s+is\b|(?:by default[,,:]?\s+(?:please\s+)?(?:use|keep|give|write|choose)|always\s+(?:use|keep|give|write|choose))\b)/i;
const LOCAL = /\b(?:(?:for|in|on)\s+(?:this|the current)\s+(?:app|project|task|request|session|chat|demo|prototype|website|page|screen)|for now|this time|today|only here)\b/i;
const REFERENTIAL = /\b(?:prefer|like|use|keep|choose)\s+(?:this|that|these|those|it)\b|\bthe (?:current|existing) (?:design|layout|approach|implementation|version)\b/i;
const UNCERTAIN = /\b(?:maybe|perhaps|might|hypothetically|suppose|for example|e\.g\.|used to|no longer prefer)\b/i;
const OPTOUT = /\b(?:don't|do not|never)\s+(?:automatically\s+)?(?:save|remember|store|record|capture)\b/i;

// Exclude quoted examples and code while retaining character positions for source validation.
function unquoted(message: string): string {
  return message.replace(/```[\s\S]*?```|`[^`\n]*`|"[^"\n]*"|“[^”\n]*”|'[^'\n]*'|^\s*>[^\n]*/gm,
    text => text.replace(/[^\n]/g, " "));
}

// Require a complete, direct general statement rather than a cropped task instruction or quotation.
export function isGeneralPreference(message: string, statement: string): boolean {
  if (!statement || statement !== statement.trim() || preferenceTextProblem(statement) || OPTOUT.test(message)) return false;
  const normalized = statement.replace(/’/g, "'");
  if (!PERSONAL.test(normalized) || REFERENTIAL.test(normalized) || LOCAL.test(normalized) || UNCERTAIN.test(normalized) || normalized.includes("?")) return false;
  const plain = unquoted(message);
  for (let start = message.indexOf(statement); start !== -1; start = message.indexOf(statement, start + 1)) {
    if (plain[start] !== message[start]) continue;
    const prefix = message.slice(0, start).split(/[.!?\n]/).at(-1) ?? "";
    if (!/^\s*(?:[-*]\s*)?$/.test(prefix)) continue;
    const rest = message.slice(start + statement.length);
    if (rest.trim() && !(/[.!;]$/.test(statement) && /^\s/.test(rest)) && !/^(?:[.!;]\s|[.!;]$|\s*\n)/.test(rest)) continue;
    return true;
  }
  return false;
}

export interface PreferenceCapture {
  saved: Preference[];
  ignored: number;
}

// Validate planner candidates against the current user message before writing user-level memory.
export function capturePreferences(o: {
  projectDir: string;
  message: string;
  sourceId: string;
  sourceChat?: string;
  sourceMessage?: string;
  candidates?: PreferenceStatement[];
  memoryFile?: string;
}): PreferenceCapture {
  const candidates = Array.isArray(o.candidates) ? o.candidates.slice(0, 3) : [];
  const valid = candidates.filter(candidate => candidate && typeof candidate.statement === "string"
    && PREFERENCE_CATEGORIES.includes(candidate.category) && typeof candidate.topic === "string" && candidate.topic.length <= 80
    && /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)+$/.test(candidate.topic) && candidate.topic.startsWith(`${candidate.category}.`)
    && isGeneralPreference(o.message, candidate.statement));
  if (!valid.length) return { saved: [], ignored: candidates.length };
  const memory = new PreferenceStore(o.memoryFile);
  try {
    const sourceKey = createHash("sha256").update(JSON.stringify([resolve(o.projectDir), o.sourceChat, o.sourceId, o.message])).digest("hex");
    const saved = memory.capture(o.projectDir, { sourceKey, sourceChat: o.sourceChat, sourceMessage: o.sourceMessage,
      statements: valid.map(candidate => ({ text: candidate.statement, category: candidate.category, topic: candidate.topic })) });
    return { saved, ignored: candidates.length - saved.length };
  } finally { memory.close(); }
}
