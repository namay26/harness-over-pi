import { readFileSync } from "node:fs";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { db } from "@/db";
import { authUser, authSession, authAccount, authVerification } from "@/db/auth-schema";

// Build authentication only when a runtime request needs it.
function createAuth() {
  const secret = process.env.BETTER_AUTH_SECRET_FILE
    ? readFileSync(process.env.BETTER_AUTH_SECRET_FILE, "utf8").trim()
    : process.env.BETTER_AUTH_SECRET;
  if (!secret || secret.length < 32 || !process.env.BETTER_AUTH_URL) throw new Error("Authentication runtime configuration is missing.");
  const baseURL = new URL(process.env.BETTER_AUTH_URL);
  const trustedOrigins = (process.env.BETTER_AUTH_TRUSTED_ORIGINS ?? "").split(",").map((origin) => origin.trim()).filter(Boolean);
  for (const origin of [baseURL.origin, ...trustedOrigins]) {
    const url = new URL(origin);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.origin !== origin) throw new Error("Invalid authentication origin configuration.");
  }
  return betterAuth({
    secret,
    baseURL: baseURL.origin,
    trustedOrigins: [baseURL.origin, ...trustedOrigins],
    database: drizzleAdapter(db, {
      provider: "pg",
      schema: { user: authUser, session: authSession, account: authAccount, verification: authVerification },
    }),
    rateLimit: { enabled: process.env.HARNESS_TEST_MODE === "1" ? false : process.env.NODE_ENV !== "development" },
    emailAndPassword: { enabled: true, minPasswordLength: 8 },
    advanced: { useSecureCookies: baseURL.protocol === "https:" },
  });
}

let instance: ReturnType<typeof createAuth> | undefined;

// Reuse the configured server instance without reading runtime secrets during builds.
export function getAuth() {
  return instance ??= createAuth();
}
