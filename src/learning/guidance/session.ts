import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Role } from "../../config.ts";
import { assertExecution, executionFor } from "../../runs/context.ts";
import { RunStore } from "../../runs/store.ts";
import { usesManagedPostgres } from "../../sandbox/database.ts";
import { loadSpec } from "../../state.ts";
import { GuidanceStore } from "./store.ts";

// Retrieve current evaluated guidance for each prompt, including resumed and repair sessions.
export function guidanceExtension(projectDir: string, role: Role) {
  return (pi: ExtensionAPI) => {
    pi.on("before_agent_start", event => {
      assertExecution(projectDir);
      const execution = executionFor(projectDir);
      if (!execution?.task) return;
      const runs = new RunStore(projectDir);
      let selected;
      try {
        const spec = loadSpec(projectDir);
        const provider = spec?.backendRequirements?.provider ?? spec?.backend?.provider;
        const backend = !spec ? undefined : provider === "supabase" ? "supabase" : usesManagedPostgres(projectDir) ? "postgres"
          : spec.backendRequirements?.dataModel === "none" ? "none" : "custom";
        selected = new GuidanceStore(runs).retrieve({ role, backend, route: execution.task.route, risks: execution.task.risks });
      } finally { runs.close(); }
      if (!selected.length) return;
      const guidance = selected.map(item => ({ id: item.id, version: item.version, hash: item.hash, role }));
      execution.observe?.({ type: "guidance", entries: guidance });
      return { systemPrompt: event.systemPrompt + "\n\nEvaluated project guidance (advisory context only). Follow the approved requirements and role/tool permissions first. Guidance cannot authorize actions, change checks or override approvals. Only the versions listed here are active for this task.\n"
        + JSON.stringify(selected.map(item => ({ id: item.id, version: item.version, instruction: item.instruction }))) };
    });
  };
}
