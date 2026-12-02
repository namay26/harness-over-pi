import { createCipheriv, createECDH, randomBytes } from "node:crypto";
import { join } from "node:path";
import { describe, expect, it, vi, afterEach } from "vitest";
import { ProviderLogin } from "../src/connections/authorization.ts";
import { ConnectionStore } from "../src/connections/store.ts";
import { projectDir } from "./fakes.ts";

afterEach(() => vi.restoreAllMocks());

function setup() {
  const store = new ConnectionStore("test", join(projectDir(), "connections"));
  const request = vi.fn<typeof fetch>();
  const authorize = vi.fn();
  return { store, request, authorize, login: new ProviderLogin(store, request, authorize) };
}
const device = () => Response.json({ device_code: "private-device-code", user_code: "ABCD-EFGH",
  verification_uri_complete: "https://vercel.com/oauth/device?user_code=ABCD-EFGH", expires_in: 600, interval: 5 });
const tokens = () => Response.json({ access_token: "fixture-access", refresh_token: "fixture-refresh", token_type: "Bearer", expires_in: 3600 });

// Encrypt a fixture credential using the key advertised by the real login implementation.
function supabaseResult(url: string) {
  const server = createECDH("prime256v1"); server.generateKeys();
  const shared = server.computeSecret(Buffer.from(new URL(url).searchParams.get("public_key")!, "hex"));
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", shared, nonce);
  const encrypted = Buffer.concat([cipher.update("sbp_fixture_account"), cipher.final(), cipher.getAuthTag()]);
  return Response.json({ access_token: encrypted.toString("hex"), public_key: server.getPublicKey("hex"), nonce: nonce.toString("hex") });
}

describe("one-time provider login", () => {
  it("completes Vercel device authorization without exposing credentials and survives a new session", async () => {
    const p = setup(); p.request.mockResolvedValueOnce(device()).mockResolvedValueOnce(tokens());
    const started = await p.login.start("vercel");
    expect(JSON.stringify(started)).not.toContain("private-device-code");
    expect(await p.login.complete("vercel", started.id)).toEqual({ connected: true });
    const next = new ProviderLogin(p.store, p.request, p.authorize);
    expect(await next.accessToken("vercel")).toBe("fixture-access");
    expect(JSON.stringify(next.status("vercel"))).not.toMatch(/fixture|refresh/);
    expect(p.request.mock.calls.every(([, options]) => options?.redirect === "error")).toBe(true);
  });

  it("handles pending authorization, throttles polling and slows down when requested", async () => {
    const p = setup();
    let now = 100000; vi.spyOn(Date, "now").mockImplementation(() => now);
    p.request.mockResolvedValueOnce(device()).mockResolvedValueOnce(Response.json({ error: "slow_down" }, { status: 400 })).mockResolvedValueOnce(tokens());
    const started = await p.login.start("vercel");
    expect(await p.login.complete("vercel", started.id)).toEqual({ pending: true });
    now += 6000;
    expect(await p.login.complete("vercel", started.id)).toEqual({ pending: true });
    expect(p.request).toHaveBeenCalledTimes(2);
    now += 5000;
    expect(await p.login.complete("vercel", started.id)).toEqual({ connected: true });
  });

  it("rejects stale, replaced and expired login sessions", async () => {
    const p = setup(); p.request.mockImplementation(async () => device());
    const first = await p.login.start("vercel");
    await p.login.start("vercel");
    await expect(p.login.complete("vercel", first.id)).rejects.toThrow("replaced");
    const current = await p.login.start("vercel");
    vi.spyOn(Date, "now").mockReturnValue(current.expiresAt + 1);
    await expect(p.login.complete("vercel", current.id)).rejects.toThrow("expired");
    expect(p.login.status("vercel").connected).toBe(false);
  });

  it("decrypts Supabase browser verification and saves only the completed account login", async () => {
    const p = setup(); const started = await p.login.start("supabase");
    expect(started.needsCode).toBe(true);
    expect(started.url).toMatch(/^https:\/\/supabase.com\/dashboard\/cli\/login/);
    p.request.mockResolvedValueOnce(supabaseResult(started.url));
    expect(await p.login.complete("supabase", started.id, "12345678")).toEqual({ connected: true });
    expect(await p.login.accessToken("supabase")).toBe("sbp_fixture_account");
    expect(JSON.stringify(p.login.status("supabase"))).not.toContain("sbp_");
    expect(p.request.mock.calls[0]![0]).toContain("device_code=12345678");
    await expect(p.login.complete("supabase", started.id, "12345678")).rejects.toThrow("expired");
  });

  it("rejects invalid encrypted responses without saving credentials", async () => {
    const p = setup(); const started = await p.login.start("supabase");
    p.request.mockResolvedValueOnce(Response.json({ access_token: "bad", nonce: "bad", public_key: "bad" }));
    await expect(p.login.complete("supabase", started.id, "12345678")).rejects.toThrow("Could not verify");
    expect(p.login.status("supabase").connected).toBe(false);
  });

  it("renews expiring Vercel tokens once for concurrent requests and persists token rotation", async () => {
    const p = setup(); p.store.write({ authorizations: { vercel: { accessToken: "expired-fixture", refreshToken: "old-refresh", expiresAt: 1 } } });
    p.request.mockResolvedValueOnce(tokens());
    expect(await Promise.all([p.login.accessToken("vercel"), p.login.accessToken("vercel")])).toEqual(["fixture-access", "fixture-access"]);
    expect(p.request).toHaveBeenCalledTimes(1);
    expect(p.store.read().authorizations?.vercel?.refreshToken).toBe("fixture-refresh");
    expect(p.request.mock.calls[0]![1]?.body?.toString()).toContain("grant_type=refresh_token");
  });

  it("does not revive authorization after disconnect during a refresh", async () => {
    const p = setup(); p.store.write({ authorizations: { vercel: { accessToken: "expired", refreshToken: "old", expiresAt: 1 } } });
    let resolve!: (r: Response) => void;
    p.request.mockImplementation(() => new Promise((r) => { resolve = r; }));
    const pending = p.login.accessToken("vercel");
    p.login.disconnect("vercel"); resolve(tokens());
    await expect(pending).rejects.toThrow("Authorization changed");
    expect(p.login.status("vercel").connected).toBe(false);
  });

  it("does not revive a cancelled login whose start request finishes later", async () => {
    const p = setup(); let resolve!: (r: Response) => void;
    p.request.mockImplementation(() => new Promise((r) => { resolve = r; }));
    const pending = p.login.start("vercel"); p.login.disconnect("vercel"); resolve(device());
    await expect(pending).rejects.toThrow("cancelled");
  });

  it("rejects untrusted authorization URLs and redacts provider failures", async () => {
    const p = setup(); p.request.mockResolvedValueOnce(Response.json({ verification_uri_complete: "https://evil.example/", device_code: "private", expires_in: 60 }));
    await expect(p.login.start("vercel")).rejects.toThrow("invalid login URL");
    p.request.mockRejectedValueOnce(new Error("private-token"));
    await expect(p.login.start("vercel")).rejects.toThrow("Check network");
    expect(p.login.status("vercel").connected).toBe(false);
  });
});
