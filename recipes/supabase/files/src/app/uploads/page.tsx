import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/require-user";
import { SupabaseUploads } from "@/components/supabase-uploads";

export const dynamic = "force-dynamic";

// Require an authenticated session before rendering the private upload interface.
export default async function UploadsPage() {
  if (!await getCurrentUser()) redirect("/sign-in");
  return <SupabaseUploads />;
}
