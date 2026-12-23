/**
 * The owner's PIN (OWNER_PIN), checked on every page that needs the owner:
 * connecting an app, setup, approving an order. Wrong guesses lock one
 * address out after 5 in 15 minutes and everyone after 20 a day; setting a
 * new OWNER_PIN lifts the lockout. Where a certificate's password is asked
 * instead, its wrong tries have the same limits.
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

/** For phones: whether the PIN can be typed on the number keys. */
export function pinIsDigits(env: Env): boolean {
  return /^\d+$/.test(env.OWNER_PIN ?? "");
}

export type PinCheck = { ok: true } | { ok: false; message: string };

/**
 * Runs `check` if there's a try left. The try counts before it's checked, so
 * many at once gain nothing, and is taken back when it was right (not null).
 */
export async function limitedTry<T>(env: Env, request: Request, what: "pin" | "certificate", check: () => Promise<T | null>): Promise<{ answer: T | null } | { lockedFor: string }> {
  const vault = vaultOf(env);
  const client = `${await clientKey(request)}${what === "pin" ? "" : `:${what}`}`;
  // Names the current PIN without revealing it, so a new PIN clears old lockouts
  const tag = (await sha256Hex(`esun-mcp-app:pin-tag:${await encryptionKey(env)}:${env.OWNER_PIN}`)).slice(0, 32);
  const attempt = await vault.pinAttempt(client, tag);
  if (!attempt.ok) return { lockedFor: inWords(attempt.retryAfterMs) };
  const answer = await check();
  if (answer !== null) await vault.pinCorrect(client, attempt.at);
  return { answer };
}

export async function checkPin(env: Env, request: Request, input: string): Promise<PinCheck> {
  const pin = env.OWNER_PIN ?? "";
  if (pin.length < PIN_MIN_LENGTH) {
    const how = env.OWN_COMPUTER ? "Choose one on the setup page first." : `Set OWNER_PIN (at least ${PIN_MIN_LENGTH} characters) in Cloudflare and deploy again.`;
    return { ok: false, message: `This server has no PIN yet. ${how}` };
  }
  const tried = await limitedTry(env, request, "pin", async () => (await constantTimeEqual(input, pin)) || null);
  if ("lockedFor" in tried) return { ok: false, message: `Too many wrong PINs. Try again in ${tried.lockedFor}.` };
  return tried.answer ? { ok: true } : { ok: false, message: "That PIN isn't right. Try again." };
}

function inWords(ms: number): string {
  const minutes = Math.ceil(ms / 60_000);
  if (minutes > 90) return `${Math.ceil(minutes / 60)} hours`;
  return minutes === 1 ? "a minute" : `${minutes} minutes`;
}

/** A form post from one of this server's own pages, not another site. */
export function sameOrigin(request: Request): boolean {
  return request.headers.get("Origin") === new URL(request.url).origin;
}
