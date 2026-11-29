import { describe, expect, it, vi } from "vitest";
import { stopExecutionContainers } from "../src/sandbox/docker.ts";

describe("execution cleanup", () => {
  it("stops project-labelled one-off and service containers without deleting data", async () => {
    const exec = vi.fn().mockResolvedValueOnce({ code: 0, output: "abcdef123456\n123456abcdef\n" }).mockResolvedValue({ code: 0, output: "" });
    await stopExecutionContainers("/projects/app", exec);
    expect(exec.mock.calls[0]?.[1]).toEqual(["ps", "-aq", "--filter", "label=com.docker.compose.project=builder-app"]);
    expect(exec.mock.calls[1]?.[1]).toEqual(["stop", "-t", "2", "abcdef123456", "123456abcdef"]);
    expect(exec.mock.calls[1]?.[2].ignoreCancellation).toBe(true);
  });

  it("refuses malformed container IDs and failed cleanup", async () => {
    await expect(stopExecutionContainers("/projects/app", vi.fn().mockResolvedValue({ code: 0, output: "--all" }))).rejects.toThrow("Unexpected Docker");
    await expect(stopExecutionContainers("/projects/app", vi.fn().mockResolvedValue({ code: 1, output: "daemon down" }))).rejects.toThrow("Could not list");
  });
});
