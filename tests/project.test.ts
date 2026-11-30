import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, expect, it } from "vitest";
import { dockerEnv } from "../src/sandbox/docker.ts";
import { createProject } from "../src/sandbox/project.ts";

const root = () => mkdtempSync(join(tmpdir(), "ws-"));

describe("createProject", () => {
  it("copies the template", () => {
    const p = createProject("demo", root());
    for (const f of ["app/package.json", "e2e/fixtures.ts", "compose.yaml", "db-init.sql"]) {
      expect(existsSync(join(p.dir, f)), f).toBe(true);
    }
  });
  it("restores the harness-owned test files of an existing project", () => {
    const r = root();
    const p = createProject("demo", r);
    writeFileSync(join(p.e2eDir, "fixtures.ts"), "weakened");
    createProject("demo", r);
    expect(readFileSync(join(p.e2eDir, "fixtures.ts"), "utf8")).toContain("console error");
    expect(existsSync(join(p.e2eDir, "snapshot.mjs"))).toBe(true);
    writeFileSync(join(p.dir, "compose.yaml"), "old");
    createProject("demo", r);
    expect(readFileSync(join(p.dir, "compose.yaml"), "utf8")).toContain("web-test");
  });
  it("keeps an existing project", () => {
    const r = root();
    const p = createProject("demo", r);
    writeFileSync(join(p.appDir, "package.json"), "edited");
    createProject("demo", r);
    expect(readFileSync(join(p.appDir, "package.json"), "utf8")).toBe("edited");
  });
  it.each(["../x", "A", "a/b", "", "x".repeat(41)])("rejects the name %j", (name) => {
    expect(() => createProject(name, root())).toThrow();
  });
  it("gives containers no model keys or harness .env file", () => {
    const compose = readFileSync(join(createProject("demo", root()).dir, "compose.yaml"), "utf8");
    expect(compose).not.toMatch(/OPENROUTER|VERCEL_TOKEN|serviceRoleKey|SUPABASE_SECRET/);
    expect(compose).not.toMatch(/env_file:\s*\n\s*- \.env/);
    expect(compose).toContain(".builder/runtime/development.env");
  });
});

describe("dockerEnv", () => {
  it("does not hand the model key to docker", () => {
    const env = dockerEnv({ PATH: "/bin", OPENROUTER_API_KEY: "secret" });
    expect(env.PATH?.split(delimiter)[0]).toBe("/bin");
    expect(JSON.stringify(env)).not.toContain("secret");
  });
});
