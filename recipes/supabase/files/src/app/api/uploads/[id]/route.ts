import { downloadUpload, deleteUpload, uploadFailure } from "@/lib/supabase/uploads";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ id: string }> };

export async function GET(_request: Request, context: Context) {
  try { return await downloadUpload((await context.params).id); }
  catch (error) { return uploadFailure(error); }
}

export async function DELETE(request: Request, context: Context) {
  try { await deleteUpload(request, (await context.params).id); return Response.json({ deleted: true }); }
  catch (error) { return uploadFailure(error); }
}
