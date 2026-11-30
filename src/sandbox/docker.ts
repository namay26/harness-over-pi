import { existsSync } from "node:fs";
import { basename, delimiter, join } from "node:path";
import { usesSupabase } from "../backend/supabase.ts";
import { spawn } from "node:child_process";
import { assertExecution, executionFor, delay } from "../runs/context.ts";

const PASSED_THROUGH = ["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONFIG", "XDG_RUNTIME_DIR", "WEB_PORT", "DEV_PORT"];

/** Only what docker needs. The model key must never reach docker or a container. */
export function dockerEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOST_UID: String(process.getuid?.() ?? 1000),
    HOST_GID: String(process.getgid?.() ?? 1000),
  };
  for (const key of PASSED_THROUGH) if (source[key]) env[key] = source[key];
  const desktopBin = "/Applications/Docker.app/Contents/Resources/bin";
  if (process.platform === "darwin" && existsSync(join(desktopBin, "docker")) && !env.PATH?.split(delimiter).includes(desktopBin)) {
    env.PATH = [env.PATH, desktopBin].filter(Boolean).join(delimiter);
  }
  return env;
}

export interface ComposeOptions {
  onData?: (data: Buffer) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxOutputChars?: number;
  ignoreCancellation?: boolean;
}

export function dockerCommand(dir: string, args: string[], opts: ComposeOptions = {}): Promise<{ code: number; output: string }> {
  assertExecution(dir, opts.ignoreCancellation);
  const active = opts.ignoreCancellation ? undefined : executionFor(dir)?.signal;
  const signal = active && opts.signal ? AbortSignal.any([active, opts.signal]) : active ?? opts.signal;
  signal?.throwIfAborted();
  return new Promise((done, fail) => {
    const child = spawn("docker", args, {
      cwd: dir, env: dockerEnv(), signal, timeout: opts.timeoutMs, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const collect = (data: Buffer) => {
      output = (output + data.toString()).slice(-(opts.maxOutputChars ?? 200_000));
      opts.onData?.(data);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.on("error", fail);
    child.on("close", (code) => {
      try { assertExecution(dir, opts.ignoreCancellation); done({ code: code ?? 1, output }); }
      catch (error) { fail(error); }
    });
  });
}

// Run Compose commands in this project's isolated namespace.
export function compose(dir: string, args: string[], opts: ComposeOptions = {}) {
  const overrides = usesSupabase(dir) && existsSync(join(dir, ".builder", "runtime", "supabase-compose.yaml"))
    ? ["-f", "compose.yaml", "-f", ".builder/runtime/supabase-compose.yaml"] : [];
  return dockerCommand(dir, ["compose", "-p", `builder-${basename(dir)}`, ...overrides, ...args], opts);
}

// Stop all project containers, including orphaned one-off build processes, without deleting volumes.
export async function stopExecutionContainers(dir: string, exec = dockerCommand): Promise<void> {
  const opts = { ignoreCancellation: true, timeoutMs: 30_000 };
  const listed = await exec(dir, ["ps", "-aq", "--filter", `label=com.docker.compose.project=builder-${basename(dir)}`], opts);
  if (listed.code !== 0) throw new Error(`Could not list project containers: ${listed.output.slice(-2000)}`);
  const ids = listed.output.trim().split(/\s+/).filter(Boolean);
  if (ids.some((id) => !/^[a-f0-9]{12,64}$/.test(id))) throw new Error("Unexpected Docker container ID.");
  if (!ids.length) return;
  const result = await exec(dir, ["stop", "-t", "2", ...ids], opts);
  if (result.code !== 0) throw new Error(`Could not quiesce project containers: ${result.output.slice(-2000)}`);
}

async function must(dir: string, args: string[]): Promise<string> {
  const { code, output } = await compose(dir, args, { timeoutMs: 600_000 });
  if (code !== 0) throw new Error(`docker compose ${args.join(" ")} failed:\n${output.slice(-2000)}`);
  return output;
}

export async function startDb(dir: string): Promise<void> {
  await must(dir, ["up", "-d", "--wait", "db"]);
}

/** Waits for the preview to answer; status 0 means it never did. */
export async function waitForWeb(signal?: AbortSignal): Promise<{ url: string; status: number }> {
  const url = `http://localhost:${process.env.WEB_PORT ?? 3000}`;
  for (let attempt = 0; attempt < 60; attempt++) {
    signal?.throwIfAborted();
    try {
      const timeout = AbortSignal.timeout(10_000);
      const response = await fetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      await response.body?.cancel();
      return { url, status: response.status };
    } catch {
      await delay(1000, signal);
    }
  }
  return { url, status: 0 };
}

/** Restart the preview server and return its address. */
export async function restartWeb(dir: string): Promise<string> {
  await must(dir, ["up", "-d", "--force-recreate", "web"]);
  const { url, status } = await waitForWeb(executionFor(dir)?.signal);
  if (status === 0) throw new Error(`Preview did not answer at ${url}:\n${await logs(dir, "web", 40)}`);
  return url;
}

export async function logs(dir: string, service: string, lines: number): Promise<string> {
  return must(dir, ["logs", "--no-color", "--tail", String(lines), service]);
}
