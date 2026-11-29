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

// Select a supported recipe and explicitly report requirements it cannot provision.
export function recommendBackend(spec: Spec): BackendRecommendation {
  const requirements = spec.backendRequirements ?? inferRequirements(spec);
  const provider = requirements.provider ?? (/^supabase$/i.test(requirements.database ?? "")
    || requirements.services.some((service) => /^supabase$/i.test(service)) ? "supabase" : "postgres");
  const unsupported: string[] = [];
  if (requirements.database && !/^(?:postgres(?:ql)?|supabase)$/i.test(requirements.database)) {
    unsupported.push(`Database '${requirements.database}' is not supported; this MVP provisions Postgres only.`);
  }
  if (requirements.dataModel === "document") unsupported.push("Document/NoSQL database provisioning is deferred; this MVP provisions Postgres only.");
  if (requirements.dataModel === "key-value") unsupported.push("A dedicated key-value database is not supported by this MVP.");
  if (requirements.realtime) unsupported.push("Managed realtime subscriptions are not supported by the current recipe.");
  if (requirements.backgroundJobs) unsupported.push("Scheduled/background jobs are not supported by the current recipe.");
  for (const service of requirements.services) {
    if (provider === "supabase" && /^supabase$/i.test(service)) continue;
    unsupported.push(`External service '${service}' requires a connector; connectors are deferred.`);
  }
  if (provider === "supabase" && requirements.uploads && !spec.needsAccounts) {
    unsupported.push("Private Supabase uploads require signed-in accounts; approve email/password authentication before building.");
  }
  return {
    provider,
    recipe: `${provider}${spec.needsAccounts ? "-auth" : ""}${requirements.uploads ? "-storage" : ""}` as BackendRecommendation["recipe"],
    authentication: spec.needsAccounts ? "email-password" : "none",
    storage: requirements.uploads ? provider === "supabase" ? "supabase" : "local" : "none", unsupported,
    reason: provider === "supabase" ? "Use the explicitly selected Supabase project's Postgres API, request-scoped clients, and reviewed row-level security."
      : requirements.transactions
      ? "Postgres supports the relationships and transactional changes this app needs."
      : requirements.dataModel === "document" || requirements.dataModel === "key-value"
        ? "The requested database cannot be provisioned yet. Postgres is available if you approve changing that requirement."
        : "Postgres with Drizzle is the maintained database recipe for this MVP.",
    assumptions: [
      ...(provider === "supabase" ? ["An operator supplies separate development, test, and production Supabase projects and applies the reviewed SQL before execution."]
        : requirements.dataModel === "unspecified" ? ["Postgres is the default; no database preference was specified."] : []),
      ...(requirements.uploads ? [spec.needsAccounts ? "Uploads are private to the signed-in owner." : "Uploads are shared by all visitors; no accounts were requested."] : []),
      ...(spec.needsAccounts ? [provider === "supabase" ? "Use Supabase email/password sign-in. Email confirmation settings are operator-controlled; social OAuth is not configured."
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
    `Backend: ${backend.recipe}`, `Why: ${backend.reason}`,
    `Authentication: ${backend.authentication}; storage: ${backend.storage}`,
    ...backend.assumptions.map((line) => `Assumption: ${line}`),
    ...backend.unsupported.map((line) => `Unsupported: ${line}`),
  ];
}
