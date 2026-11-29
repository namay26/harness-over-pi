import { assertStorageOrigin, attachmentDisposition, createStorage, storageFailure } from "@/lib/storage";
import { getStorageOwner } from "@/lib/storage-user";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const storage = createStorage();
type Context = { params: Promise<{ id: string }> };

// Download an owned file as an attachment rather than executable browser content.
export async function GET(_request: Request, context: Context) {
  try {
    const owner = await getStorageOwner();
    const { id } = await context.params;
    const { entry, data } = await storage.read(owner, id);
    return new Response(new Uint8Array(data), { headers: {
      "Content-Type": entry.type, "Content-Disposition": attachmentDisposition(entry.name),
      "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store",
    } });
  } catch (error) { return storageFailure(error); }
}

// Remove an owned file without accepting a caller-selected storage path.
export async function DELETE(request: Request, context: Context) {
  try {
    assertStorageOrigin(request);
    const owner = await getStorageOwner();
    const { id } = await context.params;
    await storage.remove(owner, id);
    return Response.json({ deleted: true });
  } catch (error) { return storageFailure(error); }
}
