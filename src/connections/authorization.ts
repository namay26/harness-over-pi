import { createDecipheriv, createECDH, randomUUID, type ECDH } from "node:crypto";
import { ConnectionStore, type Provider, type ProviderAuthorization } from "./store.ts";

// Public client identifier used by the provider's local CLI device-login protocol.
const VERCEL_CLIENT = "cl_HYyOPBNtFMfHhaUn9L4QPfTZz6TP47bp";
const VERCEL_TOKEN = "https://api.vercel.com/login/oauth/token";
interface PendingLogin {
  id: string;
  expiresAt: number;
  url: string;
  deviceCode?: string;
  userCode?: string;
  key?: ECDH;
  nextPoll: number;
  interval: number;
  attempts: number;
}
export interface CloudProject { id: string; name: string; teamId?: string }
const refreshes = new Map<string, Promise<string>>();

// Read bounded provider JSON without leaking transport errors or response bodies.
export async function cloudJson(request: typeof fetch, url: string, init: RequestInit = {}): Promise<any> {
  let response: Response;
  try { response = await request(url, { ...init, redirect: "error", signal: AbortSignal.timeout(30000) }); }
  catch { throw new Error("Provider request failed. Check network access and sign in again if needed."); }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Provider returned no metadata.");
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 512000) throw new Error();
      chunks.push(value);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!response.ok) {
      const code = ["authorization_pending", "slow_down"].includes(data?.error) ? data.error : undefined;
      if (code) return { pending: code };
      throw new Error(`Provider access failed (HTTP ${response.status}). Check permissions or sign in again.`);
    }
    return data;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Provider access failed")) throw error;
    throw new Error("Provider returned invalid or oversized metadata.");
  } finally { await reader.cancel().catch(() => {}); }
}

// Validate credential fields before accepting login results from either provider.
function token(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 4096 || /\s/.test(value)) throw new Error("Provider returned an invalid credential. Sign in again.");
  return value;
}

// Keep login sessions in host memory and persist only completed authorization in private local storage.
export class ProviderLogin {
  private pending = new Map<Provider, PendingLogin>();
  private inFlight = new Set<Provider>();
  private generation = new Map<Provider, number>();
  constructor(private store: ConnectionStore, private request: typeof fetch, private authorize: () => void) {}

  status(provider: Provider) {
    const saved = this.store.read().authorizations?.[provider];
    return { connected: !!saved, expiresAt: saved?.expiresAt };
  }

  async start(provider: Provider, beforeSave: () => void = () => {}) {
    this.authorize();
    if (this.inFlight.has(provider)) throw new Error("A login request is already in progress.");
    this.inFlight.add(provider);
    const generation = (this.generation.get(provider) ?? 0) + 1;
    this.generation.set(provider, generation);
    try {
      let login: PendingLogin;
      if (provider === "vercel") {
        const data = await cloudJson(this.request, "https://api.vercel.com/login/oauth/device-authorization", {
          method: "POST", body: new URLSearchParams({ client_id: VERCEL_CLIENT, scope: "openid offline_access" }),
        });
        const url = new URL(data.verification_uri_complete);
        if (url.origin !== "https://vercel.com" || url.username || url.password) throw new Error("Provider returned an invalid login URL.");
        if (!Number.isFinite(data.expires_in) || data.expires_in <= 0) throw new Error("Provider returned an invalid login expiry.");
        login = { id: randomUUID(), deviceCode: token(data.device_code), userCode: token(data.user_code), url: url.href,
          expiresAt: Date.now() + Math.min(data.expires_in, 900) * 1000, interval: Math.max(5, Math.min(Number(data.interval) || 5, 30)) * 1000,
          nextPoll: 0, attempts: 0 };
      } else {
        const key = createECDH("prime256v1");
        key.generateKeys();
        const id = randomUUID();
        const url = new URL("https://supabase.com/dashboard/cli/login");
        url.search = new URLSearchParams({ session_id: id, token_name: `local_harness_${Date.now()}`, public_key: key.getPublicKey("hex", "uncompressed") }).toString();
        login = { id, key, url: url.href, expiresAt: Date.now() + 10 * 60000, nextPoll: 0, interval: 5000, attempts: 0 };
      }
      this.authorize();
      beforeSave();
      if (this.generation.get(provider) !== generation) throw new Error("Login was cancelled. Start login again.");
      this.pending.set(provider, login);
      return { id: login.id, url: login.url, userCode: login.userCode, expiresAt: login.expiresAt, needsCode: provider === "supabase" };
    } finally { this.inFlight.delete(provider); }
  }

  async complete(provider: Provider, id: unknown, code?: unknown, beforeSave: () => void = () => {}) {
    this.authorize();
    const login = this.pending.get(provider);
    if (!login || login.id !== id || login.expiresAt <= Date.now()) throw new Error("Login expired or was replaced. Start login again.");
    if (this.inFlight.has(provider)) return { pending: true };
    if (Date.now() < login.nextPoll) return { pending: true };
    this.inFlight.add(provider);
    login.nextPoll = Date.now() + login.interval;
    try {
      let saved: ProviderAuthorization;
      if (provider === "vercel") {
        const data = await cloudJson(this.request, VERCEL_TOKEN, { method: "POST", body: new URLSearchParams({
          client_id: VERCEL_CLIENT, grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: login.deviceCode!,
        }) });
        if (data.pending) {
          if (data.pending === "slow_down") { login.interval += 5000; login.nextPoll = Date.now() + login.interval; }
          return { pending: true };
        }
        saved = this.vercelTokens(data);
      } else {
        if (typeof code !== "string" || !/^[a-zA-Z0-9-]{4,128}$/.test(code)) throw new Error("Enter the verification code shown by Supabase.");
        if (++login.attempts > 5) { this.pending.delete(provider); throw new Error("Too many attempts. Start login again."); }
        const data = await cloudJson(this.request, `https://api.supabase.com/platform/cli/login/${login.id}?device_code=${encodeURIComponent(code)}`);
        try {
          const encrypted = Buffer.from(token(data.access_token), "hex");
          const shared = login.key!.computeSecret(Buffer.from(token(data.public_key), "hex"));
          const decipher = createDecipheriv("aes-256-gcm", shared, Buffer.from(token(data.nonce), "hex"));
          decipher.setAuthTag(encrypted.subarray(-16));
          saved = { accessToken: token(Buffer.concat([decipher.update(encrypted.subarray(0, -16)), decipher.final()]).toString("utf8")) };
        } catch { throw new Error("Could not verify Supabase login. Check the code or start login again."); }
      }
      this.authorize();
      beforeSave();
      if (this.pending.get(provider) !== login || login.expiresAt <= Date.now()) throw new Error("Login was cancelled, expired or replaced.");
      const current = this.store.read();
      current.authorizations = { ...current.authorizations, [provider]: saved };
      this.store.write(current);
      this.pending.delete(provider);
      return { connected: true };
    } finally { this.inFlight.delete(provider); }
  }

  disconnect(provider: Provider) {
    this.authorize();
    this.pending.delete(provider);
    this.generation.set(provider, (this.generation.get(provider) ?? 0) + 1);
    const saved = this.store.read();
    if (saved.authorizations) delete saved.authorizations[provider];
    this.store.write(saved);
  }

  async accessToken(provider: Provider): Promise<string> {
    this.authorize();
    const saved = this.store.read().authorizations?.[provider];
    if (!saved) throw new Error(`Sign in to ${provider} in Connections first.`);
    if (provider !== "vercel" || !saved.expiresAt || saved.expiresAt > Date.now() + 60000) return saved.accessToken;
    if (!saved.refreshToken) throw new Error("Vercel authorization expired. Sign in again.");
    const key = this.store.revision();
    const active = refreshes.get(key);
    if (active) return active;
    const refresh = (async () => {
      const data = await cloudJson(this.request, VERCEL_TOKEN, { method: "POST", body: new URLSearchParams({
        client_id: VERCEL_CLIENT, grant_type: "refresh_token", refresh_token: saved.refreshToken!,
      }) });
      const renewed = this.vercelTokens(data);
      this.authorize();
      const current = this.store.read();
      if (current.authorizations?.vercel?.accessToken !== saved.accessToken) throw new Error("Authorization changed. Retry the operation.");
      current.authorizations.vercel = { ...renewed, refreshToken: renewed.refreshToken ?? saved.refreshToken };
      this.store.write(current);
      return renewed.accessToken;
    })();
    refreshes.set(key, refresh);
    try { return await refresh; } finally { refreshes.delete(key); }
  }

  private vercelTokens(data: any): ProviderAuthorization {
    if (data.token_type !== "Bearer" || !Number.isFinite(data.expires_in) || data.expires_in <= 0) throw new Error("Provider returned an invalid login result.");
    return { accessToken: token(data.access_token), refreshToken: data.refresh_token ? token(data.refresh_token) : undefined,
      expiresAt: Date.now() + data.expires_in * 1000 };
  }
}
