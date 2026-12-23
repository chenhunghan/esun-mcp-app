/**
 * The owner's visit to /setup after the PIN: a sealed cookie (HttpOnly,
 * SameSite=Strict, Path=/setup, 15 minutes) stands in for it.
 */
import type { Connecting } from "./authorize.js";
import { demoMode } from "./backend.js";
import { randomId, Sealer } from "./crypto.js";
import { encryptionKey, type Env } from "./env.js";

/** Demo mode on the owner's own computer has another: browsers would send both servers there the same one */
const cookieName = (env: Env) => (env.OWN_COMPUTER && demoMode(env) ? "esun_setup_demo" : "esun_setup");
export const VISIT_MS = 15 * 60_000;

export interface Visit {
  until: number;
  /** The app whose connection brought the owner here: allowed with the PIN, let in once E.SUN's login works */
  connect?: Connecting & { id: string };
}

function sealer(env: Env) {
  return new Sealer(() => encryptionKey(env));
}

/** Not Secure on http://127.0.0.1: Safari would drop it */
function cookie(env: Env, value: string, maxAgeSeconds: number): string {
  return `${cookieName(env)}=${value}; HttpOnly; ${env.OWN_COMPUTER ? "" : "Secure; "}SameSite=Strict; Path=/setup; Max-Age=${maxAgeSeconds}`;
}

/** The cookie for a visit that starts now. Only after a right PIN. */
export async function startVisit(env: Env, connect?: Connecting): Promise<string> {
  const visit: Visit = { until: Date.now() + VISIT_MS, ...(connect && { connect: { ...connect, id: randomId() } }) };
  return cookie(env, await sealer(env).seal("setup-session", visit), VISIT_MS / 1000);
}

export const endedVisit = (env: Env): string => cookie(env, "", 0);

export async function currentVisit(request: Request, env: Env): Promise<Visit | null> {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name !== cookieName(env)) continue;
    const visit = await sealer(env)
      .open<Visit>("setup-session", value.join("="))
      .catch(() => null);
    return visit && visit.until > Date.now() ? visit : null;
  }
  return null;
}
