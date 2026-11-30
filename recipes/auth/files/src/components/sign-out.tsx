"use client";

import { useState } from "react";
import { authClient } from "@/lib/auth-client";

// End the current session and return to sign-in.
export function SignOut() {
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  async function signOut() {
    setPending(true);
    setError("");
    try {
      const result = await authClient.signOut();
      if (result.error) setError("Could not sign out. Please try again.");
      else window.location.assign("/sign-in");
    } catch { setError("Could not sign out. Please try again."); }
    finally { setPending(false); }
  }
  return <div><button className="rounded border px-4 py-2" onClick={signOut} disabled={pending}>{pending ? "Signing out…" : "Sign out"}</button>{error && <p role="alert">{error}</p>}</div>;
}
