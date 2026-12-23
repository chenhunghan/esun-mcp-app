/** How a person approves an order: with the PIN, or on their own computer with the certificate's password. */
import { accountFor, asksForCertificate } from "./backend.js";
import { openCredentials } from "./credentials.js";
import { vaultOf, type Env } from "./env.js";
import type { OpenedKey } from "./esun/client.js";
import { execute, type Outcome } from "./orders.js";
import { checkPin, limitedTry } from "./pin.js";
import type { OrderSettings } from "./vault.js";

/** What the approval page asks for, as an assistant is told. */
export function approvalSecret(env: Env): string {
  return asksForCertificate(env) ? "their certificate's password, which they type only on that page and never in a chat" : "their PIN";
}

/** Nobody could type the certificate's password in a chat, so on the owner's own computer it's always the page. */
export function confirmIn(env: Env, settings: OrderSettings): OrderSettings["confirm"] {
  return env.OWN_COMPUTER ? "page" : settings.confirm;
}

/**
 * Sends the order a page showed (its ticket), if what the person typed there
 * is right. If it isn't, nothing is sent or booked and the order still waits.
 */
export async function approve(env: Env, request: Request, ticket: string, typed: string): Promise<{ outcome: Outcome } | { refused: string }> {
  if (!asksForCertificate(env)) {
    const pin = await checkPin(env, request, typed);
    return pin.ok ? { outcome: await execute(env, accountFor(env), ticket) } : { refused: pin.message };
  }
  const key = await openSigningKey(env, request, typed);
  return "refused" in key ? key : { outcome: await execute(env, accountFor(env), ticket, key) };
}

/** For the one order being approved: it's handed on and kept nowhere. */
async function openSigningKey(env: Env, request: Request, password: string): Promise<OpenedKey | { refused: string }> {
  const saved = await vaultOf(env).credentials();
  const locked = saved && (await openCredentials(env, saved.sealed)).lockedKey;
  if (!locked) return { refused: "There's no key to open. Add your E.SUN key on the setup page." };
  const tried = await limitedTry(env, request, "certificate", () => env.OWN_COMPUTER!.openKey(locked, password));
  if ("lockedForMinutes" in tried) return { refused: `Too many wrong passwords. Nothing was sent. Try again in ${tried.lockedForMinutes} minutes.` };
  return tried.answer ? { version: saved.version, key: tried.answer } : { refused: "That isn't the certificate's password. Nothing was sent." };
}
