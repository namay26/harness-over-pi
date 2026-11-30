import type { BackendRecommendation, BackendRequirements, Spec } from "../types.ts";

// Recover conservative requirements for specs saved before backend selection existed.
export function inferRequirements(spec: Spec): BackendRequirements {
  const text = [spec.idea, ...spec.deliverables.map((d) => d.does), ...spec.constraints].join(" ");
  return {
    provider: /\bsupabase\b/i.test(text) ? "supabase" : undefined,
    database: text.match(/\b(sqlite|mysql|mariadb|sql server|mongodb|firestore|dynamodb)\b/i)?.[0],
    dataModel: /\b(mongodb|nosql|document database|firestore|dynamodb)\b/i.test(text) ? "document"
      : /\b(redis|key-value database)\b/i.test(text) ? "key-value" : "unspecified",
    transactions: /\b(booking|inventory|orders?|payments?|transactions?)\b/i.test(text),
    uploads: /\b(upload|uploads|attachments?|avatars?)\b/i.test(text),
    realtime: /\b(real[ -]?time|live updates)\b/i.test(text),
    backgroundJobs: /\b(cron|scheduled|background jobs?|reminders?)\b/i.test(text),
    services: [...new Set(text.match(/\b(stripe|paypal|google calendar|gmail|firebase|supabase)\b/ig) ?? [])],
  };
}

// Suggest starter recipes and identify requirements needing custom implementation or setup.
export function recommendBackend(spec: Spec): BackendRecommendation {
  const requirements = spec.backendRequirements ?? inferRequirements(spec);
  const provider = requirements.provider ?? (/^supabase$/i.test(requirements.database ?? "")
    || requirements.services.some((service) => /^supabase$/i.test(service)) ? "supabase" : "postgres");
  const customDatabase = !!requirements.database && !/^(?:postgres(?:ql)?|supabase)$/i.test(requirements.database);
  const advisories: string[] = [];
  if (customDatabase) advisories.push(`Database '${requirements.database}' needs a custom implementation and runtime configuration; preserve the requested database rather than substituting the starter.`);
  if (requirements.dataModel === "document") advisories.push("Document/NoSQL storage needs a custom data model or database integration beyond the maintained recipe.");
  if (requirements.dataModel === "key-value") advisories.push("Dedicated key-value storage needs a custom implementation or configured service.");
  if (requirements.realtime) advisories.push("Realtime behavior needs custom implementation; the recipe does not provision a managed realtime service.");
  if (requirements.backgroundJobs) advisories.push("Background jobs need custom implementation and a suitable runtime or scheduler.");
  for (const service of requirements.services) {
    if (provider === "supabase" && /^supabase$/i.test(service)) continue;
    advisories.push(`External service '${service}' needs custom integration and may need user-supplied credentials or account setup. Do not claim it works until verified.`);
  }
  if (provider === "supabase" && requirements.uploads && !spec.needsAccounts) {
    advisories.push("The maintained private Supabase upload recipe assumes signed-in accounts; implement the approved shared upload behavior separately without silently adding authentication.");
  }
  const authentication = !customDatabase && spec.needsAccounts ? "email-password" : "none";
  const storage = !customDatabase && requirements.uploads
    ? provider === "supabase" ? spec.needsAccounts ? "supabase" : "none" : "local" : "none";
  return {
    provider,
    recipe: `${provider}${authentication !== "none" ? "-auth" : ""}${storage !== "none" ? "-storage" : ""}` as BackendRecommendation["recipe"],
    authentication, storage, advisories,
    reason: customDatabase ? `The starter does not provision '${requirements.database}'; implement and configure the explicitly requested database.`
      : provider === "supabase" ? "Use the explicitly selected Supabase project's Postgres API, request-scoped clients, and reviewed row-level security."
      : requirements.transactions
      ? "Postgres supports the relationships and transactional changes this app needs."
      : requirements.dataModel === "document" || requirements.dataModel === "key-value"
        ? "Postgres is an available starter; preserve explicit database requirements and implement the approved data model."
        : "Postgres with Drizzle is the maintained database recipe for this MVP.",
    assumptions: [
      ...(provider === "supabase" ? ["An operator supplies separate development, test, and production Supabase projects and applies the reviewed SQL before execution."]
        : !customDatabase && requirements.dataModel === "unspecified" ? ["Postgres is the default; no database preference was specified."] : []),
      ...(requirements.uploads ? [spec.needsAccounts ? "Uploads are private to the signed-in owner." : "Uploads are shared by all visitors; no accounts were requested."] : []),
      ...(spec.needsAccounts ? [customDatabase ? "Implement the approved account behavior against the requested database; the Postgres auth recipe is not installed."
        : provider === "supabase" ? "Use Supabase email/password sign-in. Email confirmation settings are operator-controlled; social OAuth is not configured."
        : "Use email/password sign-in. Social OAuth and email delivery are deferred."] : []),
    ],
  };
}

// Recompute derived recommendations rather than trusting a model-supplied recipe.
export function withBackend(spec: Spec): Spec {
  return { ...spec, backend: recommendBackend(spec) };
}

// Render the backend choice consistently for approval, builder and verifier context.
export function describeBackend(spec: Spec): string[] {
  const backend = recommendBackend(spec);
  return [
    `Suggested starter: ${backend.recipe}`, `Why: ${backend.reason}`,
    `Starter authentication: ${backend.authentication}; storage: ${backend.storage}`,
    ...backend.assumptions.map((line) => `Assumption: ${line}`),
    ...backend.advisories.map((line) => `Implementation note: ${line}`),
  ];
}
