import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DeploymentManager, validateDeployConfig, type DeployArtifact, type DeployConfig, type DeployExec, type DeploymentRecord } from "../src/deploy/index.ts";
import { projectDir } from "./fakes.ts";

const config: DeployConfig = {
  sshHost: "production", directory: "/srv/harness/demo", projectName: "demo", port: 3100,
  baseUrl: "https://demo.example.com", environmentFile: "/srv/secrets/demo.env",
};

// Create frozen source, an in-memory deployment journal, and a controllable SSH transport.
function setup() {
  const project = projectDir();
  const sourceDir = join(project, "frozen");
  mkdirSync(sourceDir);
  writeFileSync(join(sourceDir, "package.json"), '{"name":"app"}');
  writeFileSync(join(sourceDir, "package-lock.json"), '{"lockfileVersion":3}');
  writeFileSync(join(sourceDir, ".env"), "SECRET=local-secret-must-not-copy");
  writeFileSync(join(sourceDir, "page.tsx"), "verified source");
  const artifact: DeployArtifact = { id: "artifact-first", revision: "revision-one", sourceDir, schemaHash: "schema-one", specHash: "spec-one", verifiedAt: new Date().toISOString() };
  const records = new Map<string, DeploymentRecord>();
  const exec = vi.fn<DeployExec>(async (_command, args) => ({
    code: 0, output: args.at(-1)?.includes("information_schema.tables") ? "0\n"
      : args.at(-1)?.includes("drizzle-kit/bin.cjs push") ? "Changes applied" : "",
  }));
  const authorize = vi.fn();
  const manager = new DeploymentManager({ projectDir: project, journal: {
    get: (key) => records.has(key) ? structuredClone(records.get(key)) : undefined,
    put: (key, record) => { records.set(key, structuredClone(record)); },
  }, exec, authorize });
  return { project, artifact, records, exec, manager, authorize };
}

describe("single-host deployment workflow", () => {
  it("stages verified source without local secrets and uses harness-owned build commands", async () => {
    const d = setup();
    const result = await d.manager.deploy(d.artifact, config);
    expect(result.stage).toBe("deployed");
    const tar = d.exec.mock.calls.find(([command]) => command === "tar")!;
    const staged = tar[1][3]!;
    expect(readFileSync(join(staged, "app", "page.tsx"), "utf8")).toBe("verified source");
    expect(existsSync(join(staged, "app", ".env"))).toBe(false);
    const dockerfile = readFileSync(join(staged, "Dockerfile"), "utf8");
    expect(dockerfile).toContain("npm ci --include=dev --ignore-scripts");
    expect(dockerfile).not.toContain("local-secret");
    const commands = d.exec.mock.calls.map(([, args]) => args.at(-1) ?? "").join("\n");
    expect(commands).toContain("next/dist/bin/next build");
    expect(commands).toContain("DATABASE_URL must target the configured managed deployment database");
    expect(commands).not.toContain("local-secret");
    expect(commands).not.toContain("push --force");
    expect(d.exec.mock.calls.filter(([command]) => command === "ssh").every(([, args]) => args.includes("BatchMode=yes"))).toBe(true);
  });

  it("does not repeat a completed promotion for an equivalent artifact/configuration", async () => {
    const d = setup();
    await d.manager.deploy(d.artifact, config);
    const calls = d.exec.mock.calls.length;
    const reordered = Object.fromEntries(Object.entries(config).reverse()) as unknown as DeployConfig;
    await d.manager.deploy(d.artifact, reordered);
    expect(d.exec).toHaveBeenCalledTimes(calls);
  });

  it("serializes mutating remote scripts and uploads into unique archive paths", async () => {
    const d = setup();
    await d.manager.deploy(d.artifact, config);
    const scripts = d.exec.mock.calls.filter(([command]) => command === "ssh").map(([, args]) => args.at(-1)!);
    for (const script of scripts.filter((value) => !value.includes("information_schema.tables") && !value.includes("curl"))) {
      expect(script).toContain("flock -w 30");
      expect(script).toContain("/srv/harness/demo/.deploy.lock");
    }
    expect(d.exec.mock.calls.find(([command]) => command === "scp")?.[1].at(-1)).toMatch(/\.[a-f0-9-]{36}\.tar\.gz$/);
  });

  it("removes stale staging files before rebuilding an interrupted package", async () => {
    const d = setup();
    d.exec.mockImplementationOnce(async () => ({ code: 1, output: "packaging interrupted" }));
    await expect(d.manager.deploy(d.artifact, config)).rejects.toThrow("action failed");
    const staging = d.exec.mock.calls[0]![1][3]!;
    writeFileSync(join(staging, "app", "stale.ts"), "not part of verified source");
    await d.manager.deploy(d.artifact, config);
    expect(existsSync(join(staging, "app", "stale.ts"))).toBe(false);
  });

  it("blocks production schema drift before any external action, including after configuration changes", async () => {
    const d = setup();
    await d.manager.deploy(d.artifact, config);
    d.exec.mockClear();
    await expect(d.manager.deploy({ ...d.artifact, id: "artifact-second", schemaHash: "new-schema" }, { ...config, baseUrl: "https://new.example.com" })).rejects.toThrow("operator-reviewed");
    expect(d.exec).not.toHaveBeenCalled();
  });

  it("refuses initial schema setup on an existing nonempty database", async () => {
    const d = setup();
    d.exec.mockImplementation(async (_command, args) => ({ code: 0, output: args.at(-1)?.includes("information_schema.tables") ? "4" : "" }));
    await expect(d.manager.deploy(d.artifact, config)).rejects.toThrow("not empty");
    expect(d.exec.mock.calls.some(([, args]) => args.at(-1)?.includes("drizzle-kit/bin.cjs push"))).toBe(false);
    expect(d.exec.mock.calls.some(([, args]) => args.at(-1)?.includes("stop app"))).toBe(false);
  });

  it("requires confirmed schema application even when drizzle exits zero", async () => {
    const d = setup();
    d.exec.mockImplementation(async (_command, args) => ({ code: 0, output: args.at(-1)?.includes("information_schema.tables") ? "0" : "ERROR: migration failed" }));
    await expect(d.manager.deploy(d.artifact, config)).rejects.toThrow("not confirmed");
    expect(d.exec.mock.calls.some(([, args]) => args.at(-1)?.includes("next/dist/bin/next build"))).toBe(false);
  });

  it("checks a candidate before stopping the healthy application and retains it after candidate failure", async () => {
    const d = setup();
    const first = await d.manager.deploy(d.artifact, config);
    d.exec.mockClear();
    d.exec.mockImplementation(async (_command, args) => ({ code: args.at(-1)?.includes("curl") ? 1 : 0, output: "" }));
    await expect(d.manager.deploy({ ...d.artifact, id: "artifact-second" }, config)).rejects.toThrow("action failed");
    const oldStops = d.exec.mock.calls.filter(([, args]) => args.at(-1)?.includes(`${first.id}-${first.configHash.slice(0, 8)}`) && args.at(-1)?.includes("stop app"));
    expect(oldStops).toHaveLength(0);
    expect([...d.records.entries()].find(([key]) => key.endsWith(":current"))?.[1].id).toBe(first.id);
    expect(d.exec.mock.calls.some(([, args]) => args.at(-1)?.includes("artifact-second") && args.at(-1)?.includes("stop app"))).toBe(true);
  });

  it("restores the previous application if promotion fails", async () => {
    const d = setup();
    const first = await d.manager.deploy(d.artifact, config);
    d.exec.mockClear();
    d.exec.mockImplementation(async (_command, args) => ({
      code: args.at(-1)?.includes("artifact-second") && args.at(-1)?.includes("DEPLOY_BIND=0.0.0.0") && args.at(-1)?.includes(" up ") ? 1 : 0,
      output: "",
    }));
    await expect(d.manager.deploy({ ...d.artifact, id: "artifact-second" }, config)).rejects.toThrow();
    expect(d.exec.mock.calls.some(([, args]) => args.at(-1)?.includes(`${first.id}-${first.configHash.slice(0, 8)}`) && args.at(-1)?.includes("DEPLOY_BIND=0.0.0.0") && args.at(-1)?.includes(" up "))).toBe(true);
    expect([...d.records.entries()].find(([key]) => key.endsWith(":current"))?.[1].id).toBe(first.id);
  });

  it("rolls back to the previous same-schema version without applying migrations", async () => {
    const d = setup();
    await d.manager.deploy(d.artifact, config);
    await d.manager.deploy({ ...d.artifact, id: "artifact-second", revision: "revision-two" }, config);
    d.exec.mockClear();
    const result = await d.manager.rollback(config);
    expect(result.id).toBe("artifact-first");
    expect(result.stage).toBe("deployed");
    expect(d.exec.mock.calls.some(([, args]) => args.at(-1)?.includes("drizzle-kit"))).toBe(false);
  });

  it("refuses rollback without a previous release or across schema versions", async () => {
    const d = setup();
    await expect(d.manager.rollback(config)).rejects.toThrow("No previous");
    await d.manager.deploy(d.artifact, config);
    await d.manager.deploy({ ...d.artifact, id: "artifact-second" }, config);
    const current = [...d.records.entries()].find(([key]) => key.endsWith(":current"))!;
    current[1].schemaHash = "different";
    d.exec.mockClear();
    await expect(d.manager.rollback(config)).rejects.toThrow("schema versions");
    expect(d.exec).not.toHaveBeenCalled();
  });

  it("resumes an uploaded artifact without repeating transfer actions", async () => {
    const d = setup();
    await d.manager.deploy(d.artifact, config);
    for (const [key, record] of d.records) {
      if (key.endsWith(":current")) d.records.delete(key);
      else if (!key.endsWith(":schema")) d.records.set(key, { ...record, stage: "uploaded" });
    }
    d.exec.mockClear();
    await d.manager.deploy(d.artifact, config);
    expect(d.exec.mock.calls.some(([command]) => command === "scp" || command === "tar")).toBe(false);
    expect(d.exec.mock.calls.some(([, args]) => args.at(-1)?.includes("drizzle-kit"))).toBe(false);
  });

  it("requires execution authorization and honors cancellation before external mutations", async () => {
    const d = setup();
    d.authorize.mockImplementation(() => { throw new Error("Lease lost"); });
    await expect(d.manager.deploy(d.artifact, config)).rejects.toThrow("Lease lost");
    expect(d.exec).not.toHaveBeenCalled();
    d.authorize.mockReset();
    const controller = new AbortController();
    controller.abort();
    await expect(d.manager.deploy(d.artifact, config, controller.signal)).rejects.toThrow();
    expect(d.exec).not.toHaveBeenCalled();
  });

  it("reports live status rather than assuming persisted deployment metadata means running", async () => {
    const d = setup();
    expect(await d.manager.status(config)).toBeUndefined();
    await d.manager.deploy(d.artifact, config);
    expect(await d.manager.status(config)).toMatchObject({ healthy: true });
    d.exec.mockResolvedValue({ code: 1, output: "private diagnostic" });
    expect(await d.manager.status(config)).toMatchObject({ healthy: false });
  });
});

describe("deployment configuration boundaries", () => {
  it.each([
    { sshHost: "host;touch /tmp/x" }, { sshHost: "-oProxyCommand=x" }, { projectName: "bad;name" },
    { directory: "/srv/app;id" }, { directory: "/srv/../secrets" }, { directory: "/" },
    { environmentFile: "/srv/secret$(id).env" }, { environmentFile: "relative.env" },
    { port: 65535 }, { port: 80 }, { baseUrl: "file:///etc/passwd" }, { baseUrl: "https://user:secret@example.com" },
  ])("rejects unsafe configuration %j", (change) => {
    expect(() => validateDeployConfig({ ...config, ...change })).toThrow();
  });
});
