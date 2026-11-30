import { getAuth } from "@/lib/auth";

export const runtime = "nodejs";

// Delegate authentication requests after runtime configuration is available.
export async function GET(request: Request) {
  return getAuth().handler(request);
}

// Delegate account and session mutations to Better Auth.
export async function POST(request: Request) {
  return getAuth().handler(request);
}
