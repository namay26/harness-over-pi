import { headers } from "next/headers";
import { getAuth } from "@/lib/auth";

// Resolve the current user from a validated server-side session.
export async function getCurrentUser() {
  const session = await getAuth().api.getSession({ headers: await headers() });
  return session?.user ?? null;
}

// Require authentication before an application data operation.
export async function requireUser() {
  const user = await getCurrentUser();
  if (!user) throw new Error("Unauthorized");
  return user;
}
