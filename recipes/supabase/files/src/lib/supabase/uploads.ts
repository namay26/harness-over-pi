import { randomUUID } from "node:crypto";
import { createSupabaseServerClient } from "./server";

const MAX_BYTES = 4 * 1024 * 1024;
const BUCKET = "uploads";
const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

class UploadError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

// Resolve a request-local client and authenticated identity for private RLS operations.
async function context() {
  const client = await createSupabaseServerClient();
  const { data, error } = await client.auth.getUser();
  if (error || !data.user) throw new UploadError(401, "Unauthorized");
  return { client, user: data.user };
}

// Reject cross-origin browser uploads and deletes.
function checkOrigin(request: Request) {
  const origin = request.headers.get("origin");
  const allowed = process.env.STORAGE_TRUSTED_ORIGINS?.split(",").map((item) => item.trim()) ?? [new URL(request.url).origin];
  if (origin && !allowed.includes(origin)) throw new UploadError(403, "Cross-origin writes are not allowed.");
}

// Determine allowed download types from file signatures rather than a supplied MIME value.
function fileType(name: string, bytes: Buffer): string {
  const extension = name.split(".").at(-1)?.toLowerCase();
  if (extension === "png" && bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png";
  if (["jpg", "jpeg"].includes(extension ?? "") && bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) return "image/jpeg";
  if (extension === "webp" && bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP") return "image/webp";
  if (extension === "pdf" && bytes.subarray(0, 5).toString() === "%PDF-") return "application/pdf";
  if (extension === "txt" && !bytes.includes(0)) {
    try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); return "text/plain"; } catch {}
  }
  throw new UploadError(415, "Use a valid PNG, JPEG, WebP, PDF, or UTF-8 text file.");
}

// List metadata visible to this user's RLS identity.
export async function listUploads() {
  const { client } = await context();
  const { data, error } = await client.from("app_uploads").select("id,name,size").order("created_at", { ascending: false }).limit(100);
  if (error) throw new UploadError(503, "File storage is temporarily unavailable. Try again later.");
  return data;
}

// Bound the multipart body and store file bytes and metadata under the authenticated owner.
export async function uploadFromRequest(request: Request) {
  checkOrigin(request);
  const { client, user } = await context();
  if (Number(request.headers.get("content-length")) > MAX_BYTES + 65_536) throw new UploadError(413, "File exceeds 4 MB.");
  const reader = request.body?.getReader();
  if (!reader) throw new UploadError(400, "Choose a file.");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > MAX_BYTES + 65_536) throw new UploadError(413, "File exceeds 4 MB.");
      chunks.push(part.value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const form = await new Response(new Uint8Array(Buffer.concat(chunks)), { headers: { "Content-Type": request.headers.get("content-type") ?? "" } }).formData();
  const file = form.get("file");
  if (!(file instanceof File) || !file.size || file.size > MAX_BYTES) throw new UploadError(400, "Choose a file between 1 byte and 4 MB.");
  if (!file.name || file.name.length > 255 || /[/\\\x00-\x1f\x7f]/.test(file.name)) throw new UploadError(400, "Invalid filename.");
  const bytes = Buffer.from(await file.arrayBuffer());
  const type = fileType(file.name, bytes);
  const id = randomUUID();
  const path = `${user.id}/${id}`;
  const uploaded = await client.storage.from(BUCKET).upload(path, bytes, { contentType: type, upsert: false });
  if (uploaded.error) throw new UploadError(503, "Could not upload this file. Try again later.");
  const metadata = { id, owner_id: user.id, name: file.name, size: bytes.length, type, object_path: path };
  const saved = await client.from("app_uploads").insert(metadata);
  if (saved.error) {
    await client.storage.from(BUCKET).remove([path]);
    throw new UploadError(503, "Could not save this file. Try again later.");
  }
  return { id, name: file.name, size: bytes.length };
}

// Read metadata only when its ID and object owner match the authenticated request.
async function ownedUpload(id: string) {
  if (!ID.test(id)) throw new UploadError(404, "Upload not found.");
  const { client, user } = await context();
  const { data, error } = await client.from("app_uploads").select("id,name,type,size,object_path,owner_id").eq("id", id).maybeSingle();
  if (error || !data || data.owner_id !== user.id || data.object_path !== `${user.id}/${id}`) throw new UploadError(404, "Upload not found.");
  return { client, file: data };
}

// Download private bytes as an attachment with a safe filename.
export async function downloadUpload(id: string) {
  const { client, file } = await ownedUpload(id);
  const { data, error } = await client.storage.from(BUCKET).download(file.object_path);
  if (error || !data) throw new UploadError(404, "Upload not found.");
  if (data.size > MAX_BYTES) throw new UploadError(413, "File exceeds 4 MB.");
  const name = String(file.name);
  const fallback = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16)}`);
  return new Response(await data.arrayBuffer(), { headers: { "Content-Type": String(file.type),
    "Content-Disposition": `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`,
    "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store" } });
}

// Delete only this owner's object and metadata through the request-scoped RLS client.
export async function deleteUpload(request: Request, id: string) {
  checkOrigin(request);
  const { client, file } = await ownedUpload(id);
  const removed = await client.storage.from(BUCKET).remove([file.object_path]);
  if (removed.error) throw new UploadError(503, "Could not delete this file.");
  const metadata = await client.from("app_uploads").delete().eq("id", id);
  if (metadata.error) throw new UploadError(503, "Could not delete this file's metadata.");
}

// Keep provider internals and credentials out of user-facing API errors.
export function uploadFailure(error: unknown) {
  return Response.json({ error: error instanceof UploadError ? error.message : "Upload request failed." }, { status: error instanceof UploadError ? error.status : 500 });
}
