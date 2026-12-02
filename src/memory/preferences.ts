import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";

export const PREFERENCE_CATEGORIES = ["interface", "technology", "workflow", "communication", "other"] as const;
export type PreferenceCategory = typeof PREFERENCE_CATEGORIES[number];
export interface PreferenceStatement { statement: string; category: PreferenceCategory; topic: string }

export const PreferenceStatementsSchema = Type.Optional(Type.Array(Type.Object({
  statement: Type.String({ minLength: 1, maxLength: 1200, description: "Exact complete quote from the latest user message, preserving exceptions and conditions." }),
  category: StringEnum(PREFERENCE_CATEGORIES),
  topic: Type.String({ minLength: 3, maxLength: 80, pattern: "^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)+$", description: "Stable category-prefixed topic, e.g. interface.theme, interface.density, technology.database, communication.detail. Reuse existing topics." }),
}), { maxItems: 3, description: "Direct general user preferences only. Omit for task-specific requirements, questions, examples, hypotheticals, or uncertainty." }));
