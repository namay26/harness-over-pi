import { redirect } from "next/navigation";
import Link from "next/link";
import { getCurrentUser } from "@/lib/require-user";
import { SupabaseSignOut } from "@/components/supabase-sign-out";

export const dynamic = "force-dynamic";

export default async function AccountPage() {
  const user = await getCurrentUser();
  if (!user) redirect("/sign-in");
  return <main className="mx-auto max-w-md space-y-4 p-6"><h1>Account</h1><p>Signed in as {user.name}</p><p>{user.email}</p><Link href="/">Back to app</Link><SupabaseSignOut /></main>;
}
