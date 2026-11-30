import { createSupabaseServerClient } from "./supabase/server";

// Resolve the user through Supabase Auth rather than trusting unvalidated session cookies.
export async function getCurrentUser() {
  const client = await createSupabaseServerClient();
  const { data, error } = await client.auth.getUser();
  if (error || !data.user) return null;
  return { id: data.user.id, email: data.user.email ?? "", name: String(data.user.user_metadata?.name ?? data.user.email ?? "") };
}

// Require a validated user before private application operations.
export async function requireUser() {
  const user = await getCurrentUser();
  if (!user) throw new Error("Unauthorized");
  return user;
}
