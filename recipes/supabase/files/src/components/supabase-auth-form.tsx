"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { createSupabaseBrowserClient } from "@/lib/supabase/browser";

// Sign in or register using the configured Supabase email/password provider.
export function SupabaseAuthForm({ mode }: { mode: "sign-in" | "sign-up" }) {
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    try {
      const form = new FormData(event.currentTarget);
      const credentials = { email: String(form.get("email")), password: String(form.get("password")) };
      const client = createSupabaseBrowserClient();
      const { data, error } = mode === "sign-up" ? await client.auth.signUp({ ...credentials,
        options: { data: { name: String(form.get("name") ?? "") } } }) : await client.auth.signInWithPassword(credentials);
      if (error) throw error;
      if (data.session) window.location.assign("/account");
      else setMessage("Check your email to confirm your account, then sign in.");
    } catch (error) { setMessage(error instanceof Error ? error.message : "Authentication failed."); }
    finally { setBusy(false); }
  };
  return <main className="mx-auto max-w-md space-y-4 p-6"><h1 className="text-2xl font-semibold">{mode === "sign-up" ? "Create account" : "Sign in"}</h1>
    <form onSubmit={submit} className="space-y-3">
      {mode === "sign-up" && <label className="block">Name<input name="name" required maxLength={100} className="block border p-2" /></label>}
      <label className="block">Email<input name="email" type="email" required autoComplete="email" className="block border p-2" /></label>
      <label className="block">Password<input name="password" type="password" minLength={8} required autoComplete={mode === "sign-up" ? "new-password" : "current-password"} className="block border p-2" /></label>
      <button disabled={busy} className="border px-4 py-2">{mode === "sign-up" ? "Create account" : "Sign in"}</button>
    </form><p role="status">{message}</p><Link href={mode === "sign-up" ? "/sign-in" : "/sign-up"} className="underline">{mode === "sign-up" ? "Sign in instead" : "Create an account"}</Link>
  </main>;
}
