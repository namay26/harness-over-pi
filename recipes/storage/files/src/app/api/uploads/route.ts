import { assertStorageOrigin, createStorage, MAX_UPLOAD_BYTES, StorageError, storageFailure } from "@/lib/storage";
import { getStorageOwner } from "@/lib/storage-user";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const storage = createStorage();

// List only the current storage owner's uploads.
export async function GET() {
  try {
    return Response.json({ files: await storage.list(await getStorageOwner()) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return storageFailure(error); }
}

// Save a bounded multipart upload after resolving its owner on the server.
export async function POST(request: Request) {
  try {
    assertStorageOrigin(request);
    const owner = await getStorageOwner();
    if (Number(request.headers.get("content-length")) > MAX_UPLOAD_BYTES + 65_536) throw new StorageError(413, "File exceeds the 5 MB limit.");
    const reader = request.body?.getReader();
    if (!reader) throw new StorageError(400, "Choose a file to upload.");
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > MAX_UPLOAD_BYTES + 65_536) throw new StorageError(413, "File exceeds the 5 MB limit.");
        chunks.push(chunk.value);
      }
    } finally { await reader.cancel().catch(() => {}); }
    const body = Buffer.concat(chunks);
    const form = await new Response(new Uint8Array(body), { headers: { "Content-Type": request.headers.get("content-type") ?? "" } }).formData();
    const file = form.get("file");
    if (!(file instanceof File)) throw new StorageError(400, "Choose a file to upload.");
    if (file.size > MAX_UPLOAD_BYTES) throw new StorageError(413, "File exceeds the 5 MB limit.");
    const saved = await storage.save(owner, { name: file.name, data: new Uint8Array(await file.arrayBuffer()) });
    return Response.json({ file: saved }, { status: 201 });
  } catch (error) { return storageFailure(error); }
}
