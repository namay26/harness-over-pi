import type { Role } from "../config.ts";
import type { Capability } from "./registry.ts";

const ALL: Role[] = ["spec", "builder", "verifier"];

export const CAPABILITIES: Record<string, Capability> = {
  "spec.submit": capability("spec.submit", "Submit requirements or an independent test review", ["spec"], ["write"]),
  "spec.answer": capability("spec.answer", "Answer the user without changing requirements or application files", ["spec"], ["read"]),
  "files.read": capability("files.read", "Read permitted project files", ALL, ["read"]),
  "plan.checkpoint": capability("plan.checkpoint", "Verify and advance the active implementation step", ["builder"], ["write"], 1_800_000),
  "app.edit": capability("app.edit", "Edit application files", ["builder"], ["write"]),
  "tests.edit": capability("tests.edit", "Edit verification tests only", ["verifier"], ["write"]),
  "sandbox.shell": capability("sandbox.shell", "Run commands in the development container", ["builder"], ["write", "external"], 310_000),
  "app.diagnostics": capability("app.diagnostics", "Read application logs and accessible page content", ["builder", "verifier"], ["read"], 130_000),
  "preview.manage": capability("preview.manage", "Prepare the development preview", ["builder"], ["write"], 600_000),
  "browser.interact": capability("browser.interact", "Investigate the role's app preview with a persistent browser", ["builder", "verifier"], ["read", "write"], 180_000),
  "database.inspect": capability("database.inspect", "Inspect the isolated test database with read-only queries", ["verifier"], ["read"], 35_000),
  "repository.inspect": capability("repository.inspect", "Search permitted project source and retrieve matching lines", ALL, ["read"]),
  "web.search": capability("web.search", "Search public documentation using Tavily; requires TAVILY_API_KEY", ALL, ["read", "external"]),
  "web.fetch": capability("web.fetch", "Fetch a public documentation page", ALL, ["read", "external"]),
  "capabilities.request": capability("capabilities.request", "Request an eligible capability for this task", ALL, ["read"]),
  "references.inspect": capability("references.inspect", "Read imported project document context", ALL, ["read"]),
  "references.image": capability("references.image", "Inspect imported design images with an image-capable model", ALL, ["read"]),
  "connections.inspect": capability("connections.inspect", "Inspect and validate saved project connection metadata without credentials", ALL, ["read", "external"], 40_000),
  "database.migrate": capability("database.migrate", "Apply pending Supabase source SQL after exact user review and approval", ["spec", "builder"], ["write", "external"], 1_800_000),
  "deployment.inspect": capability("deployment.inspect", "Inspect the configured deployment journal and provider status", ["spec", "builder"], ["read", "external"], 120_000),
  "deployment.manage": capability("deployment.manage", "Deploy verified source or roll back a release after explicit user confirmation", ["spec", "builder"], ["write", "external"], 1_800_000),
};

// Define the MVP capability table with explicit role and environment restrictions.
function capability(id: string, description: string, roles: Role[], effects: Capability["effects"], timeoutMs = 30_000): Capability {
  return {
    id, description, roles, effects, timeoutMs,
    prerequisites: id === "web.search" ? ["TAVILY_API_KEY"] : [],
    environments: id === "database.inspect" || id === "tests.edit" ? ["test"] : ["development", "test"],
    cost: id.startsWith("web.") ? "medium" : "low",
  };
}

// Resolve known tools to capabilities; unknown tools fail closed.
export function capabilityForTool(name: string, role: Role): Capability {
  const ids: Record<string, string> = {
    submit_spec: "spec.submit", submit_test_review: "spec.submit", reply_only: "spec.answer", read: "files.read",
    write: role === "verifier" ? "tests.edit" : "app.edit",
    edit: role === "verifier" ? "tests.edit" : "app.edit",
    complete_step: "plan.checkpoint",
    bash: "sandbox.shell", app_logs: "app.diagnostics", page_snapshot: "app.diagnostics",
    db_query: "database.inspect", db_schema: "database.inspect",
    repo_search: "repository.inspect", web_search: "web.search", web_fetch: "web.fetch",
    request_capabilities: "capabilities.request",
    preview_start: "preview.manage",
    browser_open: "browser.interact", browser_click: "browser.interact", browser_fill: "browser.interact",
    browser_inspect: "browser.interact", browser_screenshot: "browser.interact",
    reference_list: "references.inspect", reference_search: "references.inspect", reference_read: "references.inspect",
    reference_image: "references.image",
    connections_list: "connections.inspect", connections_validate: "connections.inspect", connections_schema: "connections.inspect",
    supabase_apply_migration: "database.migrate",
    deployment_status: "deployment.inspect", deployment_deploy: "deployment.manage", deployment_rollback: "deployment.manage",
  };
  const found = CAPABILITIES[ids[name] ?? ""];
  if (!found) throw new Error(`Tool has no capability policy: ${name}`);
  return found;
}
