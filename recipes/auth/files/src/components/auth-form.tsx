"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { authClient } from "@/lib/auth-client";

// Submit maintained email/password sign-in and registration flows.
export function AuthForm({ mode }: { mode: "sign-in" | "sign-up" }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const register = mode === "sign-up";

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const email = String(form.get("email") ?? "");
    const password = String(form.get("password") ?? "");
    setPending(true);
    setError("");
    try {
      const result = register
        ? await authClient.signUp.email({ name: String(form.get("name") ?? ""), email, password })
        : await authClient.signIn.email({ email, password });
      if (result.error) setError(register ? "Could not create account. Check your details or try signing in." : "Could not sign in. Check your email and password.");
      else window.location.assign("/account");
    } catch { setError("Authentication is unavailable. Please try again."); }
    finally { setPending(false); }
  }

  return <main className="mx-auto max-w-md space-y-4 p-6">
    <h1 className="text-2xl font-semibold">{register ? "Create account" : "Sign in"}</h1>
    <form onSubmit={submit} className="space-y-3">
      {register && <label className="block">Name<input className="block w-full rounded border p-2" name="name" autoComplete="name" required maxLength={100} /></label>}
      <label className="block">Email<input className="block w-full rounded border p-2" name="email" type="email" autoComplete="email" required maxLength={254} /></label>
      <label className="block">Password<input className="block w-full rounded border p-2" name="password" type="password" autoComplete={register ? "new-password" : "current-password"} required minLength={8} maxLength={128} /></label>
      {error && <p role="alert">{error}</p>}
      <button className="rounded border px-4 py-2" type="submit" disabled={pending}>{pending ? "Please wait…" : register ? "Create account" : "Sign in"}</button>
    </form>
    <Link className="underline" href={register ? "/sign-in" : "/sign-up"}>{register ? "Already have an account? Sign in" : "Create an account"}</Link>
  </main>;
}
