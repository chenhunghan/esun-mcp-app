/**
 * The owner's PIN (OWNER_PIN), checked on every page that needs the owner:
 * connecting an app, setup, approving an order. Wrong guesses lock one
 * address out after 5 in 15 minutes and everyone after 20 a day; setting a
 * new OWNER_PIN lifts the lockout.
 */
import { constantTimeEqual, ipNetwork } from "./crypto.js";
import { encryptionKey, vaultOf, type Env } from "./env.js";

export const PIN_MIN_LENGTH = 6;

async function sha256Hex(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The caller's network, hashed: rate-limit buckets never hold an address. */
export async function clientKey(request: Request): Promise<string> {
  return (await sha256Hex(ipNetwork(request.headers.get("CF-Connecting-IP") ?? ""))).slice(0, 32);
}

export function pinConfigured(env: Env): boolean {
  return (env.OWNER_PIN ?? "").length >= PIN_MIN_LENGTH;
}

export type PinCheck = { ok: true } | { ok: false; message: string };

export async function checkPin(env: Env, request: Request, input: string): Promise<PinCheck> {
  const pin = env.OWNER_PIN ?? "";
  if (pin.length < PIN_MIN_LENGTH) {
    return { ok: false, message: `This server has no PIN yet. Set OWNER_PIN (at least ${PIN_MIN_LENGTH} characters) in Cloudflare and deploy again.` };
  }
  const vault = vaultOf(env);
  const client = await clientKey(request);
  // Names the current PIN without revealing it, so a new PIN clears old lockouts
  const tag = (await sha256Hex(`esun-mcp-app:pin-tag:${await encryptionKey(env)}:${pin}`)).slice(0, 32);
  const attempt = await vault.pinAttempt(client, tag);
  if (!attempt.ok) {
    return { ok: false, message: `Too many wrong PINs. Try again in ${Math.ceil(attempt.retryAfterMs / 60_000)} minutes, or set a new OWNER_PIN in Cloudflare.` };
  }
  if (!(await constantTimeEqual(input, pin))) return { ok: false, message: "That PIN isn't right." };
  await vault.pinCorrect(client, attempt.at);
  return { ok: true };
}

/** A form post from one of this server's own pages, not another site. */
export function sameOrigin(request: Request): boolean {
  return request.headers.get("Origin") === new URL(request.url).origin;
}
