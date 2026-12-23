/**
 * Locks the key that signs orders with the certificate's password. The
 * password isn't kept anywhere, so the saved files alone can't sign an order.
 */
import { fromBase64, importSigningKey, toBase64 } from "../esun/sign.js";
import type { LockedKey, OwnComputer } from "../env.js";

/** For PBKDF2 with SHA-256, as OWASP advises */
const ROUNDS = 600_000;
const enc = new TextEncoder();
/** Says what the sealed bytes are, so nothing else sealed can be passed off as them */
const NAME = enc.encode("esun-mcp-app:signing-key");

async function keyFrom(password: string, salt: Uint8Array, rounds: number, use: "encrypt" | "decrypt"): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations: rounds }, base, { name: "AES-GCM", length: 256 }, false, [use]);
}

export const keyLock: Pick<OwnComputer, "lockKey" | "openKey"> = {
  async lockKey(pkcs8, password) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await keyFrom(password, salt, ROUNDS, "encrypt");
    const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: NAME }, key, pkcs8);
    return { salt: toBase64(salt), rounds: ROUNDS, iv: toBase64(iv), sealed: toBase64(new Uint8Array(sealed)) };
  },

  async openKey(locked: LockedKey, password) {
    const key = await keyFrom(password, fromBase64(locked.salt), locked.rounds, "decrypt");
    let pkcs8: Uint8Array;
    try {
      pkcs8 = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(locked.iv), additionalData: NAME }, key, fromBase64(locked.sealed)));
    } catch {
      return null;
    }
    try {
      // Can sign, but its bytes can't be read out again
      return await importSigningKey(pkcs8);
    } finally {
      pkcs8.fill(0);
    }
  },
};
