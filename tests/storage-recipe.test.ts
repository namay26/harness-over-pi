import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachmentDisposition, assertStorageOrigin, createStorage, MAX_UPLOAD_BYTES, StorageError, storageFailure } from "../recipes/storage/files/src/lib/storage.ts";

const fail = vi.hoisted(() => ({ rename: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rename: async (...args: Parameters<typeof actual.rename>) => {
    if (fail.rename) throw new Error("simulated metadata failure");
    return actual.rename(...args);
  } };
});

const directories: string[] = [];
afterEach(async () => {
  fail.rename = false;
  vi.unstubAllEnvs();
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

// Create isolated real filesystem storage for each recipe test.
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "recipe-storage-"));
  directories.push(dir);
  const root = join(dir, "uploads");
  return { dir, root, storage: createStorage(root) };
}

describe("local upload recipe", () => {
  it("persists files across storage instances and supports delete", async () => {
    const { storage, root } = await setup();
    const entry = await storage.save("user-a", { name: "notes.txt", data: Buffer.from("durable notes") });
    expect(entry.id).toMatch(/^[a-f0-9-]{36}$/);
    expect(entry.type).toBe("text/plain");
    const reopened = createStorage(root);
    expect(await reopened.list("user-a")).toEqual([entry]);
    expect((await reopened.read("user-a", entry.id)).data.toString()).toBe("durable notes");
    await reopened.remove("user-a", entry.id);
    expect(await reopened.list("user-a")).toEqual([]);
    await expect(reopened.read("user-a", entry.id)).rejects.toMatchObject({ status: 404 });
  });

  it("isolates list, read, and delete operations by owner", async () => {
    const { storage } = await setup();
    const entry = await storage.save("user-a", { name: "private.txt", data: Buffer.from("private") });
    expect(await storage.list("user-b")).toEqual([]);
    await expect(storage.read("user-b", entry.id)).rejects.toMatchObject({ status: 404 });
    await expect(storage.remove("user-b", entry.id)).rejects.toMatchObject({ status: 404 });
    expect((await storage.read("user-a", entry.id)).data.toString()).toBe("private");
  });

  it("allows deliberately shared public storage", async () => {
    const { storage, root } = await setup();
    const entry = await storage.save("public", { name: "shared.txt", data: Buffer.from("shared") });
    expect(await createStorage(root).list("public")).toEqual([entry]);
  });

  it.each(["../../escape.txt", "folder/file.txt", "folder\\file.txt", "bad\r\nname.txt", ""])(
    "rejects unsafe filename %s", async (name) => {
      const { storage } = await setup();
      await expect(storage.save("public", { name, data: Buffer.from("body") })).rejects.toMatchObject({ status: 400 });
    },
  );

  it("rejects path traversal through file IDs", async () => {
    const { storage } = await setup();
    await expect(storage.read("public", "../../secret")).rejects.toMatchObject({ status: 404 });
    await expect(storage.remove("public", "../secret")).rejects.toMatchObject({ status: 404 });
  });

  it("enforces file size and owner limits", async () => {
    const { storage } = await setup();
    await expect(storage.save("public", { name: "empty.txt", data: Buffer.alloc(0) })).rejects.toMatchObject({ status: 413 });
    await expect(storage.save("public", { name: "huge.txt", data: Buffer.alloc(MAX_UPLOAD_BYTES + 1) })).rejects.toMatchObject({ status: 413 });
    await expect(storage.list("")).rejects.toMatchObject({ status: 401 });
  });

  it.each([
    ["script.html", Buffer.from("<script>alert(1)</script>")],
    ["script.svg", Buffer.from("<svg/>")],
    ["spoof.png", Buffer.from("not a png")],
    ["binary.txt", Buffer.from([0, 1, 2])],
    ["invalid.txt", Buffer.from([0xff, 0xfe])],
  ])("rejects unsupported or mismatched content for %s", async (name, data) => {
    const { storage } = await setup();
    await expect(storage.save("public", { name, data })).rejects.toMatchObject({ status: 415 });
  });

  it.each([
    ["picture.png", Buffer.from("89504e470d0a1a0a", "hex"), "image/png"],
    ["picture.jpeg", Buffer.from("ffd8ffe0", "hex"), "image/jpeg"],
    ["picture.webp", Buffer.from("RIFFxxxxWEBPbody"), "image/webp"],
    ["document.pdf", Buffer.from("%PDF-1.7\nbody"), "application/pdf"],
  ])("derives the served type from supported content for %s", async (name, data, type) => {
    const { storage } = await setup();
    expect((await storage.save("public", { name, data })).type).toBe(type);
  });

  it("rejects data symlinks and corrupt metadata", async () => {
    const { storage, root, dir } = await setup();
    const entry = await storage.save("public", { name: "safe.txt", data: Buffer.from("safe") });
    const ownerDir = join(root, (await readdir(root))[0]!);
    await writeFile(join(dir, "secret"), "secret");
    await rm(join(ownerDir, `${entry.id}.bin`));
    await symlink(join(dir, "secret"), join(ownerDir, `${entry.id}.bin`));
    await expect(storage.read("public", entry.id)).rejects.toMatchObject({ status: 404 });
    await writeFile(join(ownerDir, `${entry.id}.json`), JSON.stringify({ ...entry, owner: "someone-else" }));
    expect(await storage.list("public")).toEqual([]);
  });

  it("refuses a symlink storage root", async () => {
    const { dir } = await setup();
    const path = join(dir, "linked");
    await symlink(dir, path);
    await expect(createStorage(path).list("public")).rejects.toMatchObject({ status: 500 });
  });

  it("cleans uncommitted file data when metadata commit fails", async () => {
    const { storage, root } = await setup();
    fail.rename = true;
    await expect(storage.save("public", { name: "notes.txt", data: Buffer.from("notes") })).rejects.toThrow("simulated metadata failure");
    const ownerDir = join(root, (await readdir(root))[0]!);
    expect(await readdir(ownerDir)).toEqual([]);
  });

  it("bounds listing results", async () => {
    const { storage } = await setup();
    for (let i = 0; i < 102; i++) await storage.save("public", { name: `${i}.txt`, data: Buffer.from("body") });
    expect(await storage.list("public")).toHaveLength(100);
  });

  it("formats attachment filenames without header injection", () => {
    const header = attachmentDisposition('résumé "one".txt');
    expect(header).toContain('filename="r_sum_ _one_.txt"');
    expect(header).toContain("filename*=UTF-8''r%C3%A9sum%C3%A9%20%22one%22.txt");
  });

  it("rejects cross-origin writes and reports safe authentication/storage failures", async () => {
    expect(() => assertStorageOrigin(new Request("https://app.test/api/uploads", { headers: { origin: "https://other.test" } })))
      .toThrow("Cross-origin");
    expect(() => assertStorageOrigin(new Request("https://app.test/api/uploads", { headers: { origin: "https://app.test" } }))).not.toThrow();
    expect(storageFailure(new Error("Unauthorized")).status).toBe(401);
    expect(storageFailure(new StorageError(404, "Upload not found.")).status).toBe(404);
    const response = storageFailure(new Error("/private/server/path failed"));
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("/private/server");
  });

  it("accepts exact configured browser origins across Docker port mappings", () => {
    vi.stubEnv("STORAGE_TRUSTED_ORIGINS", "http://127.0.0.1:3001, http://localhost:3001");
    expect(() => assertStorageOrigin(new Request("http://web-dev:3000/api/uploads", {
      headers: { origin: "http://127.0.0.1:3001" },
    }))).not.toThrow();
    expect(() => assertStorageOrigin(new Request("http://web-dev:3000/api/uploads", {
      headers: { origin: "https://attacker.example" },
    }))).toThrow("Cross-origin");
    expect(() => assertStorageOrigin(new Request("http://web-dev:3000/api/uploads", {
      headers: { origin: "http://web-dev:3000" },
    }))).toThrow("Cross-origin");
  });

  it("does not treat wildcard or non-origin configuration as trust", () => {
    vi.stubEnv("STORAGE_TRUSTED_ORIGINS", "*,http://*.example.com,http://example.com/path");
    expect(() => assertStorageOrigin(new Request("http://app.test/api/uploads", {
      headers: { origin: "http://example.com" },
    }))).toThrow("Cross-origin");
    expect(() => assertStorageOrigin(new Request("http://app.test/api/uploads", {
      headers: { origin: "http://*.example.com" },
    }))).toThrow("Cross-origin");
  });
});
