import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm, type FileHandle } from "node:fs/promises";
import { extname, join } from "node:path";

export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

export interface StoredUpload {
  id: string;
  name: string;
  type: string;
  owner: string;
  size: number;
  createdAt: string;
}

export class StorageError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const TYPES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".pdf": "application/pdf", ".txt": "text/plain",
};
const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

// Read a file with a fixed memory bound even if it grows after its stat check.
async function readBounded(file: FileHandle, limit: number): Promise<Buffer> {
  const buffer = Buffer.alloc(limit + 1);
  let length = 0;
  while (length < buffer.length) {
    const read = await file.read(buffer, length, buffer.length - length, length);
    if (!read.bytesRead) break;
    length += read.bytesRead;
  }
  if (length > limit) throw new Error("File exceeds its size limit");
  return buffer.subarray(0, length);
}

// Validate supported file content instead of trusting its browser-supplied MIME type.
function contentType(name: string, data: Uint8Array): string {
  const type = TYPES[extname(name).toLowerCase()];
  const bytes = Buffer.from(data);
  const valid = type === "image/png" ? bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
    : type === "image/jpeg" ? bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))
    : type === "image/webp" ? bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP"
    : type === "application/pdf" ? bytes.subarray(0, 5).toString() === "%PDF-"
    : type === "text/plain" ? !bytes.includes(0) && (() => { try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); return true; } catch { return false; } })()
    : false;
  if (!type || !valid) throw new StorageError(415, "Use a valid PNG, JPEG, WebP, PDF, or UTF-8 text file.");
  return type;
}

// Format an attachment filename safely for both ASCII and Unicode clients.
export function attachmentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

// Reject cross-origin browser mutations while allowing non-browser API clients.
export function assertStorageOrigin(request: Request): void {
  const origin = request.headers.get("origin");
  const configured = process.env.STORAGE_TRUSTED_ORIGINS;
  const origins = configured === undefined ? [new URL(request.url).origin]
    : configured.split(",").map((value) => value.trim()).filter((value) => {
      try {
        const url = new URL(value);
        return ["http:", "https:"].includes(url.protocol) && !url.hostname.includes("*") && url.origin === value;
      } catch { return false; }
    });
  if (origin && !origins.includes(origin)) throw new StorageError(403, "Cross-origin writes are not allowed.");
}

// Return validation and authentication failures without disclosing filesystem details.
export function storageFailure(error: unknown): Response {
  const status = error instanceof StorageError ? error.status
    : error instanceof Error && error.message === "Unauthorized" ? 401 : 500;
  return Response.json({ error: status < 500 && error instanceof Error ? error.message : "Storage request failed." }, { status });
}

// Keep uploads outside source code in a dedicated, owner-scoped filesystem directory.
export function createStorage(directory = process.env.STORAGE_DIR ?? "/data/uploads") {
  const ownerDirectory = async (owner: string) => {
    if (!owner || owner.length > 256) throw new StorageError(401, "Unauthorized");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if ((await lstat(directory)).isSymbolicLink()) throw new StorageError(500, "Storage directory must not be a symlink.");
    const path = join(directory, createHash("sha256").update(owner).digest("hex"));
    await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new StorageError(500, "Invalid storage directory.");
    return path;
  };

  const metadata = async (owner: string, id: string): Promise<{ dir: string; entry: StoredUpload }> => {
    if (!ID.test(id)) throw new StorageError(404, "Upload not found.");
    const dir = await ownerDirectory(owner);
    try {
      const file = await open(join(dir, `${id}.json`), constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > 4096) throw new Error("Invalid metadata");
        const entry = JSON.parse((await readBounded(file, 4096)).toString("utf8")) as StoredUpload;
        if (entry.id !== id || entry.owner !== owner || typeof entry.name !== "string" || !entry.name
          || /[\x00-\x1f\x7f/\\]/.test(entry.name) || typeof entry.createdAt !== "string"
          || !Object.values(TYPES).includes(entry.type) || !Number.isInteger(entry.size)
          || entry.size < 1 || entry.size > MAX_UPLOAD_BYTES) throw new Error("Invalid metadata");
        return { dir, entry };
      } finally { await file.close(); }
    } catch { throw new StorageError(404, "Upload not found."); }
  };

  return {
    async save(owner: string, input: { name: string; data: Uint8Array }): Promise<StoredUpload> {
      const name = input.name.trim();
      if (!name || name.length > 255 || /[\x00-\x1f\x7f/\\]/.test(name)) throw new StorageError(400, "Invalid filename.");
      if (!input.data.byteLength || input.data.byteLength > MAX_UPLOAD_BYTES) throw new StorageError(413, "Files must contain 1 byte to 5 MB.");
      const type = contentType(name, input.data);
      const dir = await ownerDirectory(owner);
      const id = randomUUID();
      const entry: StoredUpload = { id, name, type, owner, size: input.data.byteLength, createdAt: new Date().toISOString() };
      const dataPath = join(dir, `${id}.bin`);
      const tempPath = join(dir, `${id}.json.tmp`);
      let created = false;
      let tempCreated = false;
      try {
        const data = await open(dataPath, "wx", 0o600);
        created = true;
        try { await data.writeFile(input.data); } finally { await data.close(); }
        const temp = await open(tempPath, "wx", 0o600);
        tempCreated = true;
        try { await temp.writeFile(JSON.stringify(entry)); } finally { await temp.close(); }
        await rename(tempPath, join(dir, `${id}.json`));
        return entry;
      } catch (error) {
        if (created) await rm(dataPath, { force: true });
        if (tempCreated) await rm(tempPath, { force: true });
        throw error;
      }
    },

    async list(owner: string): Promise<StoredUpload[]> {
      const dir = await ownerDirectory(owner);
      const names = (await readdir(dir)).filter((name) => ID.test(name.slice(0, -5)) && name.endsWith(".json")).slice(0, 1000);
      const entries: StoredUpload[] = [];
      for (const name of names) {
        try { entries.push((await metadata(owner, name.slice(0, -5))).entry); } catch {}
      }
      return entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 100);
    },

    async read(owner: string, id: string): Promise<{ entry: StoredUpload; data: Buffer }> {
      const { dir, entry } = await metadata(owner, id);
      try {
        const file = await open(join(dir, `${id}.bin`), constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const stat = await file.stat();
          if (!stat.isFile() || stat.size !== entry.size || stat.size > MAX_UPLOAD_BYTES) throw new Error("Invalid upload");
          const data = await readBounded(file, entry.size);
          if (data.length !== entry.size) throw new Error("Invalid upload");
          return { entry, data };
        } finally { await file.close(); }
      } catch { throw new StorageError(404, "Upload not found."); }
    },

    async remove(owner: string, id: string): Promise<void> {
      const { dir } = await metadata(owner, id);
      await rm(join(dir, `${id}.bin`), { force: true });
      await rm(join(dir, `${id}.json`), { force: true });
    },
  };
}
