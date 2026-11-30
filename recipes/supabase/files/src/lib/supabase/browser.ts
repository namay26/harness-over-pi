import { createBrowserClient } from "@supabase/ssr";
import { supabaseConfig } from "./config";

// Use the browser's own cookie session and the public project key.
export function createSupabaseBrowserClient() {
  const { url, key } = supabaseConfig();
  return createBrowserClient(url, key);
}
