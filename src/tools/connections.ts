import { resolve } from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Role } from "../config.ts";
import type { ProjectConnections } from "../connections/service.ts";

const projects = new Map<string, ProjectConnections>();

// Bind host services to one project without making credentials part of agent session options.
export function bindConnectionTools(project: string, service: ProjectConnections): () => void {
  const key = resolve(project);
  if (projects.has(key)) throw new Error("Host connection tools are already bound to this project.");
  projects.set(key, service);
  return () => { if (projects.get(key) === service) projects.delete(key); };
}

// Expose metadata and host-backed actions; credentials are never valid tool parameters or results.
export function connectionTools(project: string, role: Role) {
  const service = projects.get(resolve(project));
  if (!service) return [];
  const result = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], details: {} });
  return [
    defineTool({
      name: "connections_list", label: "List project connections", description: "List configured Supabase and Vercel metadata and setup prerequisites. No keys or tokens are returned. Configure credentials using the Connections tab, never chat.",
      parameters: Type.Object({}, { additionalProperties: false }),
      async execute() { return result(service.list()); },
    }),
    defineTool({
      name: "connections_validate", label: "Validate project connection", description: "Check read-only access to a saved Supabase environment or Vercel project. Does not apply SQL, provision resources or reset data.",
      parameters: Type.Object({ provider: Type.Union([Type.Literal("supabase"), Type.Literal("vercel")]),
        environment: Type.Optional(Type.Union([Type.Literal("development"), Type.Literal("test"), Type.Literal("production")])) }, { additionalProperties: false }),
      async execute(_id, { provider, environment }, signal) {
        const target = environment ?? (role === "verifier" ? "test" : "development");
        if (role === "verifier" && provider === "supabase" && target !== "test") throw new Error("Verifier connection checks are limited to the test environment.");
        return result(await service.validate(provider, provider === "supabase" ? target : undefined, signal));
      },
    }),
    defineTool({
      name: "connections_schema", label: "Inspect connected Supabase schema", description: "Inspect table and column metadata exposed by the saved Supabase project's public API role. No rows, SQL execution or administrative credential access.",
      parameters: Type.Object({ environment: Type.Union([Type.Literal("development"), Type.Literal("test"), Type.Literal("production")]) }, { additionalProperties: false }),
      async execute(_id, { environment }, signal) {
        if (role === "verifier" && environment !== "test") throw new Error("Verifier schema inspection is limited to the test environment.");
        return result(await service.inspectSchema(environment, signal));
      },
    }),
    defineTool({
      name: "supabase_apply_migration", label: "Review and apply Supabase migration",
      description: "Show complete pending source SQL and the exact Supabase environment to the user for explicit approval, then apply through the host. Applied SQL files are immutable; add new numbered files for later changes. Never supply credentials or raw SQL in arguments.",
      parameters: Type.Object({ environment: Type.Union([Type.Literal("development"), Type.Literal("test"), Type.Literal("production")]) }, { additionalProperties: false }),
      async execute(_id, { environment }, signal) { return result(await service.applyMigration(environment, signal)); },
    }),
    defineTool({
      name: "deployment_status", label: "Inspect deployment", description: "Read the configured deployment journal and provider status without publishing.",
      parameters: Type.Object({}, { additionalProperties: false }),
      async execute(_id, _params, signal) { return result(await service.deployment("status", false, signal)); },
    }),
    ...(["deploy", "rollback"] as const).map((action) => defineTool({
      name: `deployment_${action}`, label: action === "deploy" ? "Deploy verified application" : "Roll back application",
      description: action === "deploy" ? "Deploy the latest frozen verified artifact using the saved connection. Requires explicit user confirmation; unverified working source cannot be deployed."
        : "Request explicit user confirmation to roll back the recorded release using the existing schema compatibility guards.",
      parameters: Type.Object({}, { additionalProperties: false }),
      async execute(_id, _params, signal) { return result(await service.deployment(action, true, signal)); },
    })),
  ];
}
