import { listUploads, uploadFromRequest, uploadFailure } from "@/lib/supabase/uploads";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try { return Response.json({ files: await listUploads() }, { headers: { "Cache-Control": "no-store" } }); }
  catch (error) { return uploadFailure(error); }
}

export async function POST(request: Request) {
  try { return Response.json({ file: await uploadFromRequest(request) }, { status: 201 }); }
  catch (error) { return uploadFailure(error); }
}
