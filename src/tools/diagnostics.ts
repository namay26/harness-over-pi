import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { compose } from "../sandbox/docker.ts";

// Read a bounded tail of the selected app service's logs.
export function appLogsTool(dir: string, exec = compose, service = "web") {
  return defineTool({
    name: "app_logs", label: "App logs", description: "Show the last lines of the app server log.",
    parameters: Type.Object({ lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })) }),
    async execute(_id, { lines }, signal) {
      const { code, output } = await exec(dir, ["logs", "--no-color", "--tail", String(lines ?? 60), service],
        { signal, timeoutMs: 15_000 });
      if (code !== 0) throw new Error(`Could not read application logs:\n${output.slice(-2000)}`);
      return { content: [{ type: "text" as const, text: output.slice(-8000) || "(no log yet)" }], details: {} };
    },
  });
}
