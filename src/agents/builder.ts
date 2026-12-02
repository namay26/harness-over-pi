import { type BashOperations, createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Budget } from "../budget.ts";
import { hashFolder } from "../files.ts";
import { compose } from "../sandbox/docker.ts";
import type { PreviewSupervisor } from "../preview/supervisor.ts";
import { createBrowserTools } from "../tools/browser.ts";
import type { ToolEvent } from "../tools/registry.ts";
import { createRoleSession } from "./session.ts";
import { appLogsTool, describeSpec, fileBlocks } from "./shared.ts";
import type { Agents } from "./types.ts";
import { ReferenceStore, referenceContext } from "../references/store.ts";
import { createCheckpoints } from "../checkpoints/controller.ts";
import { runCheckpointChecks } from "../checkpoints/runner.ts";
import { ensureTestPackages } from "../verify/runner.ts";
import { CheckFailure } from "../orchestration/failures.ts";

const PROMPT = readFileSync(new URL("./prompts/builder.md", import.meta.url), "utf8");
const DEFAULT_TIMEOUT_S = 300;
// Sent with the first task: each file the model has to read itself costs one of the daily requests.
const STARTER_FILES = [
  "package.json", "src/db/schema.ts", "src/db/index.ts", "src/app/layout.tsx", "src/app/page.tsx",
  "src/app/globals.css", "drizzle.config.ts", "tsconfig.json",
  "src/lib/auth.ts", "src/lib/require-user.ts", "src/lib/storage.ts", "src/lib/storage-user.ts", "src/db/auth-schema.ts",
];

/** pi's bash tool, executed in the shell container. The host environment is never forwarded. */
export function containerBash(dir: string, exec = compose): BashOperations {
  return {
    async exec(command, _cwd, { onData, signal, timeout }) {
      const seconds = Math.min(timeout ?? DEFAULT_TIMEOUT_S, DEFAULT_TIMEOUT_S);
      if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("Shell timeout must be a positive number.");
      // The limit is enforced inside the container: killing the docker client would leave the process running.
      const { code } = await exec(
        dir, ["exec", "-T", "shell", "timeout", "-k", "5", String(seconds), "bash", "-c", command], { onData, signal });
      if (code === 124) throw new Error(`timeout:${seconds}`);
      return { exitCode: code };
    },
  };
}

export function createBuilderAgent(o: {
  projectDir: string;
  budget: Budget;
  exec?: typeof compose;
  createSession?: typeof createRoleSession;
  onTool?: (line: string) => void;
  onEvent?: (event: ToolEvent) => void;
  preview?: PreviewSupervisor;
  onScreenshot?: (result: { data: string; revision: string; role: "builder" | "verifier" }) => void;
}): Agents["build"] {
  const exec = o.exec ?? compose;
  const appDir = join(o.projectDir, "app");
  const appHash = () => hashFolder(appDir, ["node_modules", ".next", "next-env.d.ts", "tsconfig.tsbuildinfo"]);

  return async ({ spec, failure, changes }) => {
    const up = await exec(o.projectDir, ["up", "-d", "--wait", "shell"], { timeoutMs: 600_000 });
    if (up.code !== 0) throw new Error(`Could not start the sandbox:\n${up.output.slice(-2000)}`);
    await ensureTestPackages(o.projectDir, exec);

    const bash = createBashToolDefinition(appDir, {
      operations: containerBash(o.projectDir, exec), exposeSessionEnvironment: false,
    });
    const appLogs = appLogsTool(o.projectDir, exec, "web-dev");
    const browser = createBrowserTools({
      projectDir: o.projectDir, role: "builder", exec,
      revision: () => o.preview?.revision() ?? appHash(),
      prepare: o.preview ? () => o.preview!.refresh() : undefined,
      onScreenshot: o.onScreenshot,
    });

    const checkpoints = createCheckpoints({
      projectDir: o.projectDir, spec, changes, repair: !!failure,
      check: input => runCheckpointChecks(o.projectDir, input, exec), onProgress: o.onTool,
    });
    const session = await (o.createSession ?? createRoleSession)({
      role: "builder", projectDir: o.projectDir, root: appDir, containerRoot: "/app", systemPrompt: PROMPT,
      tools: ["read", "write", "edit", "bash", "app_logs", "complete_step"], customTools: [bash, appLogs, checkpoints.tool, ...browser, ...o.preview?.tools() ?? []],
      resume: true, budget: o.budget, onTool: o.onTool, onEvent: o.onEvent,
    });
    /** Runs a task and insists that it changes the app, so "done" is never just a claim. */
    const mustChange = async (task: string, before: string) => {
      const referenceIds = [...new Set(spec.deliverables.flatMap((deliverable) => deliverable.sources?.map((source) => source.referenceId) ?? []))];
      const context = referenceContext(new ReferenceStore(o.projectDir), `${spec.idea}\n${changes ?? ""}`, referenceIds);
      await session.run(`${task}\n\n${context}\n\nImplement only the active checkpoint, then call complete_step. Checkpoint progress: ${JSON.stringify(checkpoints.status())}`);
      const reminders = new Set<string>();
      while (!checkpoints.complete()) {
        const progress = checkpoints.status();
        if (progress.steps.some(step => step.status === "blocked")) break;
        const id = progress.next_step ?? progress.steps.at(-1)!.id;
        const step = progress.steps.find(step => step.id === id)!;
        const reminder = `${id}:${step.attempts}`;
        if (reminders.has(reminder)) break;
        reminders.add(reminder);
        await session.run(`Implement only checkpoint ${id}: ${progress.steps.find(step => step.id === id)?.objective}. Leave later steps for their own prompts. Repair any reported failure and call complete_step before starting other work. If all steps passed but source changed, revalidate the final step. Progress: ${JSON.stringify(progress)}`);
      }
      if (appHash() === before && !checkpoints.status().steps.some(step => step.status === "blocked")) {
        await session.run("You have not changed any file. Make the change now using the write and edit tools, then call complete_step for the active or final step.");
        if (appHash() === before) throw new Error("The builder finished without changing the app. Try again or change the model.");
      }
      if (!checkpoints.complete()) {
        const progress = checkpoints.status();
        const failure = progress.steps.find(step => step.failure)?.failure;
        const message = `Builder checkpoints incomplete; resolve failures and continue. ${JSON.stringify(progress)}`;
        if (failure) throw new CheckFailure(message, failure.kind, failure.checks[0]?.detail ?? {
          operation: `Checkpoint ${progress.next_step}`, expected: "All required checks pass", observed: failure.checks.map(check => check.evidence).join("\n"),
        });
        throw new Error(message);
      }
    };

    try {
      if (failure) {
        await mustChange(
          `A check failed after your last change. Find the cause and fix it.\n\n${failure}\n\nThe spec:\n${describeSpec(spec)}`,
          appHash());
        return;
      }
      // The baseline outlives an interrupted run, so work done before the interruption still counts.
      const marker = join(o.projectDir, ".builder", "build-baseline");
      const job = createHash("sha256").update(JSON.stringify([spec, changes])).digest("hex");
      const saved = existsSync(marker) ? readFileSync(marker, "utf8").split("\n") : [];
      const interrupted = saved[0] === job;
      const before = interrupted ? saved[1]! : appHash();
      if (!interrupted) {
        mkdirSync(dirname(marker), { recursive: true });
        writeFileSync(marker, `${job}\n${before}`);
      }
      const task = changes
        ? `Change the existing app. What changed:\n${changes}\n\nThe full spec now:\n${describeSpec(spec)}\n\nCurrent files:\n`
        : `Build this app.\n\n${describeSpec(spec)}\n\nThe starter files, so you do not need to read them:\n`;
      await mustChange(interrupted
        ? `You were interrupted partway. Continue only the active checkpoint. Do not implement later steps or reread unchanged files already in context. Fix outstanding compiler errors and call complete_step before proceeding.\n\n${describeSpec(spec)}`
        : task + fileBlocks(appDir, STARTER_FILES), before);
      rmSync(marker);
    } finally {
      session.dispose();
    }
  };
}
