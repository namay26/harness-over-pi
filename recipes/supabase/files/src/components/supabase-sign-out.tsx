"use client";

import { useState } from "react";
import { createSupabaseBrowserClient } from "@/lib/supabase/browser";

// Clear this browser's Supabase session before returning to sign-in.
export function SupabaseSignOut() {
  const [error, setError] = useState("");
  return <><button className="border px-4 py-2" onClick={async () => {
    const result = await createSupabaseBrowserClient().auth.signOut();
    if (result.error) setError(result.error.message); else window.location.assign("/sign-in");
  }}>Sign out</button><p role="status">{error}</p></>;
}
