import type { Env } from "../../src/env.js";
import { Vault } from "../../src/vault.js";
import { MemoryStorage } from "./memory-storage.js";

/**
 * An Env whose VAULT namespace hands out in-memory Vaults by name (the
 * Durable Object's methods are the Vault's). TOKEN_ENCRYPTION_KEY is set, so
 * the keyring is never asked.
 */
export function testEnv(extra: Partial<Env> = {}, now: () => number = () => Date.now()): Env & { vaults: Map<string, Vault> } {
  const vaults = new Map<string, Vault>();
  const VAULT = {
    idFromName: (name: string) => name,
    get: (name: string) => {
      let v = vaults.get(name);
      if (!v) vaults.set(name, (v = new Vault(new MemoryStorage(), now)));
      return v;
    },
  };
  return {
    OWNER_PIN: "246810",
    TOKEN_ENCRYPTION_KEY: "a".repeat(64),
    ...extra,
    VAULT,
    vaults,
  } as unknown as Env & { vaults: Map<string, Vault> };
}

export const ORIGIN = "https://esun.example.workers.dev";

/** A form post from this server's own page. */
export function post(path: string, fields: Record<string, string>, headers: Record<string, string> = {}): Request {
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { Origin: ORIGIN, "CF-Connecting-IP": "203.0.113.7", ...headers },
    body: new URLSearchParams(fields),
  });
}
