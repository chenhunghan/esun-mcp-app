import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { EsunSession } from "./session.js";
import type { EsunStream } from "./stream.js";
import type { EsunVault } from "./vault-do.js";

/** The key that signs orders, encrypted with a key made from the certificate's password. All base64. */
export interface LockedKey {
  salt: string;
  rounds: number;
  iv: string;
  sealed: string;
}

/**
 * Where the server runs on the owner's own computer, its files are within
 * reach of every program that runs as the owner. There the key that signs
 * orders is kept only locked, and approving an order takes the certificate's
 * password instead of the PIN.
 */
export interface OwnComputer {
  /** The command that forgets everything, to start over with a new PIN */
  reset: string;
  lockKey(pkcs8: Uint8Array, password: string): Promise<LockedKey>;
  /** Null when the password isn't right */
  openKey(locked: LockedKey, password: string): Promise<CryptoKey | null>;
}

export interface Env {
  /** The owner's PIN: asked before an app is connected, on the setup page and to approve orders */
  OWNER_PIN?: string;
  /**
   * Optional: seals the E.SUN key and passwords at rest (`openssl rand -hex 32`,
   * Worker secret). Without it the Worker generates a key once and keeps it.
   */
  TOKEN_ENCRYPTION_KEY?: string;
  /** Set to "1" to serve made-up data instead of E.SUN's (development and demos) */
  ESUN_DEMO?: string;
  /** Set by the build while the copy lacks its update workflow: "owner/repo#branch" or "unknown" */
  UPDATES_OFF?: string;
  /** Set only on the owner's own computer, never on Cloudflare */
  OWN_COMPUTER?: OwnComputer;
  VAULT: DurableObjectNamespace<EsunVault>;
  ESUN: DurableObjectNamespace<EsunSession>;
  /** E.SUN's order/fill WebSocket, open while orders can change */
  STREAM: DurableObjectNamespace<EsunStream>;
  /** The OAuth provider's clients and grants */
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
}

export function demoMode(env: Env): boolean {
  return env.ESUN_DEMO === "1";
}

/**
 * On Cloudflare the demo keeps everything apart, so nothing that's set in it is
 * there for the real account. On the owner's own computer it has a folder of its
 * own. The login and the order stream have no demo: made-up data needs neither.
 */
export function vaultOf(env: Env) {
  return env.VAULT.get(env.VAULT.idFromName(demoMode(env) && !env.OWN_COMPUTER ? "demo" : "owner"));
}

export type VaultStub = ReturnType<typeof vaultOf>;

/**
 * Only the call that creates an object heeds the hint, and the object never
 * moves afterwards; without it, it stays near whoever opened the server first.
 */
const NEAR_TAIWAN = { locationHint: "apac-ne" } as const;

export function sessionOf(env: Env) {
  return env.ESUN.get(env.ESUN.idFromName("owner"), NEAR_TAIWAN);
}

export function streamOf(env: Env) {
  return env.STREAM.get(env.STREAM.idFromName("owner"), NEAR_TAIWAN);
}

let generatedKey: Promise<string> | undefined;

/**
 * The key that seals the vault: TOKEN_ENCRYPTION_KEY when it's set, else one
 * generated on first use and kept in its own Durable Object ("keyring"), so
 * deploying asks for nothing but the PIN.
 */
export function encryptionKey(env: Env): Promise<string> {
  const secret = env.TOKEN_ENCRYPTION_KEY?.trim();
  if (secret) return Promise.resolve(secret);
  generatedKey ??= env.VAULT.get(env.VAULT.idFromName("keyring"))
    .generatedKey()
    .catch((err: unknown) => {
      generatedKey = undefined;
      throw err;
    });
  return generatedKey;
}
