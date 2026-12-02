import { randomUUID } from "node:crypto";
import type { Lease, RunStore } from "../runs/store.ts";

export interface Chat { id: string; title: string; createdAt: number; updatedAt: number; archived: boolean }
export interface ChatMessage { id: string; role: "user" | "assistant" | "system"; text: string; at: string }
export interface ChatCheckpoint { goal: string; decisions: string[]; latestRequest: string; stage: string; completed: string[]; unresolved: string[]; nextAction: string; updatedAt: number }
const KEY = "chats:index";

// Store isolated conversations while preserving the existing project as their shared workspace.
export class ChatStore {
  constructor(private runs: RunStore, private lease?: () => Lease) {}

  initialize(legacy: ChatMessage[] = []): void {
    if (this.runs.getValue(KEY)) {
      if (legacy.length && this.runs.getValue("chat:main:messages") === undefined) this.runs.setValue("chat:main:messages", legacy, this.lease?.());
      return;
    }
    const now = Date.now();
    this.runs.setValue(KEY, [{ id: "main", title: legacy.length ? "Original chat" : "New chat", createdAt: now, updatedAt: now, archived: false }], this.lease?.());
    this.runs.setValue("chat:main:messages", legacy, this.lease?.());
  }

  list(): Chat[] { return this.runs.getValue<Chat[]>(KEY) ?? []; }

  get(id: string): Chat {
    const chat = this.list().find(item => item.id === id);
    if (!chat) throw new Error("Chat not found.");
    return chat;
  }

  create(): Chat {
    const list = this.list();
    if (list.length >= 200) throw new Error("The MVP supports up to 200 chats per project.");
    const now = Date.now();
    const chat = { id: randomUUID(), title: "New chat", createdAt: now, updatedAt: now, archived: false };
    this.runs.setValue(KEY, [...list, chat], this.lease?.());
    return chat;
  }

  update(id: string, input: { title?: string; archived?: boolean }): Chat {
    const chat = this.get(id);
    if (input.title !== undefined && (typeof input.title !== "string" || !input.title.trim() || input.title.length > 80)) throw new Error("Chat names must contain 1–80 characters.");
    if (input.archived !== undefined && typeof input.archived !== "boolean") throw new Error("Invalid archive setting.");
    const next = { ...chat, ...input, title: input.title?.trim() ?? chat.title, updatedAt: Date.now() };
    this.runs.setValue(KEY, this.list().map(item => item.id === id ? next : item), this.lease?.());
    return next;
  }

  messages(id: string): ChatMessage[] { this.get(id); return this.runs.getValue<ChatMessage[]>(`chat:${id}:messages`) ?? []; }

  append(id: string, role: ChatMessage["role"], text: string): ChatMessage {
    const chat = this.get(id);
    const previous = this.messages(id);
    const message = { id: randomUUID(), role, text: text.slice(0, 12000), at: new Date().toISOString() };
    this.runs.setValue(`chat:${id}:messages`, [...previous, message], this.lease?.());
    this.update(id, { title: chat.title === "New chat" && role === "user" ? text.replace(/\s+/g, " ").slice(0, 60) || "New chat" : chat.title });
    return message;
  }

  checkpoint(id: string): ChatCheckpoint | undefined { return this.runs.getValue(`chat:${this.get(id).id}:checkpoint`); }
  saveCheckpoint(id: string, checkpoint: ChatCheckpoint): void { this.get(id); this.runs.setValue(`chat:${id}:checkpoint`, checkpoint, this.lease?.()); }
}
