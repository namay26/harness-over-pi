import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { supabaseConfig } from "./config";

// Create a client for this request so sessions and RLS identity are never shared globally.
export async function createSupabaseServerClient() {
  const { url, key } = supabaseConfig();
  const cookieStore = await cookies();
  return createServerClient(url, key, { cookies: {
    getAll: () => cookieStore.getAll(),
    setAll(values) {
      try { for (const { name, value, options } of values) cookieStore.set(name, value, options); }
      catch {}
    },
  } });
}
