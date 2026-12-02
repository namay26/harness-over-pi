import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";

export const AREA_NAMES = ["users", "visibility", "data", "services", "core"] as const;

export const SpecSchema = Type.Object({
  idea: Type.String({ description: "One line: what the app is" }),
  areas: Type.Array(Type.Object({
    area: StringEnum(AREA_NAMES),
    guess: Type.String({ description: "Your best reading" }),
    other: Type.String({ description: "The other likely reading" }),
    builtDifferently: Type.Boolean({ description: "Would the two readings be built differently?" }),
    settledBy: Type.Union([Type.String(), Type.Null()], {
      description: "Exact quote of the user's words that settle it, else null",
    }),
    question: Type.String({ description: "Short plain question to ask the user" }),
  }), { description: "One entry for each of the five areas" }),
  deliverables: Type.Array(Type.Object({
    id: Type.String({ description: "D1, D2, ..." }),
    does: Type.String(),
    source: StringEnum(["said", "asked", "assumed"] as const),
    check: Type.String({ description: "What a browser can do and observe to prove it works" }),
    sources: Type.Optional(Type.Array(Type.Object({
      referenceId: Type.String({ pattern: "^ref_[a-f0-9]{24}$" }),
      locator: Type.String({ minLength: 1, maxLength: 200 }),
      quote: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
    }), { maxItems: 5, description: "Cite imported documents using exact section quotes. Images use locator image with no text quote." })),
  })),
  steps: Type.Optional(Type.Array(Type.Object({
    id: Type.String({ pattern: "^S[1-9]\\d*$" }),
    objective: Type.String({ minLength: 1, maxLength: 500 }),
    deliverableIds: Type.Array(Type.String({ pattern: "^D[1-9]\\d*$" }), { minItems: 1, uniqueItems: true }),
    dependsOn: Type.Array(Type.String({ pattern: "^S[1-9]\\d*$" }), { uniqueItems: true }),
    expectedBehavior: Type.String({ minLength: 1, maxLength: 1000 }),
    check: StringEnum(["code", "behavior", "schema", "dependencies"] as const),
  }), { minItems: 1, maxItems: 20, description: "Sequential working slices covering all deliverables; dependencies must refer to earlier steps. No shell commands." })),
  notBuilding: Type.Array(Type.String()),
  constraints: Type.Array(Type.String()),
  needsAccounts: Type.Boolean(),
  backendRequirements: Type.Object({
    provider: Type.Optional(StringEnum(["postgres", "supabase"] as const)),
    database: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
    externalDatabase: Type.Optional(Type.Boolean({ description: "True when the user requires an externally hosted database rather than the local starter container." })),
    authenticationProvider: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
    storageProvider: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
    dataModel: StringEnum(["unspecified", "relational", "document", "key-value", "none"] as const),
    transactions: Type.Boolean(), uploads: Type.Boolean(), realtime: Type.Boolean(), backgroundJobs: Type.Boolean(),
    services: Type.Array(Type.String({ minLength: 1, maxLength: 100 }), { maxItems: 10 }),
  }, { description: "Preserve all in-scope requirements, including custom databases and services beyond the starters. Use unspecified for no database preference; identify setup dependencies without dropping requested features." }),
});
