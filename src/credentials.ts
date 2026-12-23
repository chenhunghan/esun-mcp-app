/**
 * The owner's E.SUN key: the key file (config.ini) from E.SUN's key site, the
 * login password, and the certificate's private key and certificate (taken
 * out of the .p12 on the setup page; its password isn't kept). Stored sealed
 * with the server's key.
 */
import { Sealer } from "./crypto.js";
import { encryptionKey, vaultOf, type Env, type LockedKey } from "./env.js";
import type { CredentialInfo } from "./vault.js";

export interface Credentials {
  entry: string;
  environment: "simulation" | "production";
  apiKey: string;
  apiSecret: string;
  account: string;
  password: string;
  /** PKCS#8 DER, base64: signs orders */
  keyPkcs8?: string;
  /** Instead of it on the owner's own computer: opened with the certificate's password for each order */
  lockedKey?: LockedKey;
  /** DER, base64: travels inside each signed order */
  certificate: string;
  /** E.SUN checks it starts with the account holder's national ID */
  certificateCN: string;
}

/** E.SUN's own API hosts: a key file naming anything else is refused. */
const ESUN_HOSTS = new Set(["esuntradingapi.esunsec.com.tw", "esuntradingapi-simulation.esunsec.com.tw"]);

export class KeyFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeyFileError";
  }
}

/** Sections and keys of an INI file; section and key names compared case-insensitively. */
export function parseIni(text: string): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  let section = "";
  for (const raw of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith(";") || line.startsWith("#")) continue;
    const head = /^\[(.+)\]$/.exec(line);
    if (head) {
      section = head[1]!.trim().toLowerCase();
      if (!out.has(section)) out.set(section, new Map());
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    if (!out.has(section)) out.set(section, new Map());
    out.get(section)!.set(line.slice(0, eq).trim().toLowerCase(), line.slice(eq + 1).trim());
  }
  return out;
}

export type KeyFile = Pick<Credentials, "entry" | "environment" | "apiKey" | "apiSecret" | "account">;

/** An account number as typed or written in the key file, or null when it can't be one. */
export function readAccount(text: string): string | null {
  const account = text.trim();
  return /^[0-9A-Z-]{4,20}$/i.test(account) && /\d{4}/.test(account) ? account : null;
}

/** The parts of E.SUN's config.ini this server uses ([Cert] Path is ignored: the .p12 comes separately). */
export function readKeyFile(text: string): KeyFile {
  const key = readDownloadedKey(text);
  if (!key.account) throw new KeyFileError("The key file has no account number: [User] Account.");
  return key;
}

/** The same, for a file as E.SUN gives it: `account` is empty until its owner has written it in. */
export function readDownloadedKey(text: string): KeyFile {
  const ini = parseIni(text);
  const get = (s: string, k: string) => ini.get(s)?.get(k) ?? "";
  const entry = get("core", "entry");
  const apiKey = get("api", "key");
  const apiSecret = get("api", "secret");
  // A placeholder isn't an account number
  const account = readAccount(get("user", "account")) ?? "";
  if (!entry || !apiKey || !apiSecret) {
    throw new KeyFileError("This doesn't look like E.SUN's key file: it needs [Core] Entry, and [Api] Key and Secret.");
  }
  let url: URL;
  try {
    url = new URL(entry);
  } catch {
    throw new KeyFileError("The key file's [Core] Entry isn't an address.");
  }
  if (url.protocol !== "https:" || !ESUN_HOSTS.has(url.hostname)) {
    throw new KeyFileError(`The key file's [Core] Entry must be one of E.SUN's API addresses, not ${url.host}.`);
  }
  // The address decides whose money it is, whatever [Core] Environment says: orders go there
  const simulation = url.hostname.includes("simulation");
  return { entry, environment: simulation ? "simulation" : "production", apiKey, apiSecret, account };
}

function sealer(env: Env): Sealer {
  return new Sealer(() => encryptionKey(env));
}

/** What a login was made from: the setup steps, which are used up with it, or the version it changes. */
export type MadeFrom = { steps: string } | { version: number };

/** False when what it was made from is gone already, and nothing is saved. */
export async function saveCredentials(env: Env, c: Credentials, certExpires?: string, from?: MadeFrom): Promise<boolean> {
  const sealed = await sealer(env).seal("credentials", c);
  const info: Omit<CredentialInfo, "savedAt"> = {
    account: c.account,
    environment: c.environment,
    entry: c.entry,
    ...(certExpires ? { certExpires } : {}),
  };
  const vault = vaultOf(env);
  if (!from) {
    await vault.saveCredentials(sealed, info);
    return true;
  }
  const version = "steps" in from ? await vault.finishSetup(from.steps, sealed, info) : await vault.replaceCredentials(from.version, sealed, info);
  return version !== null;
}

export function openCredentials(env: Env, sealed: string): Promise<Credentials> {
  return sealer(env).open<Credentials>("credentials", sealed);
}

/** "12345678" → "1234••78" */
export function maskAccount(account: string): string {
  return account.length <= 4 ? "••••" : `${account.slice(0, 4)}${"•".repeat(Math.max(2, account.length - 6))}${account.slice(-2)}`;
}
