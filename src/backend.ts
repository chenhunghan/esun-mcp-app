/** Which E.SUN backend serves this request: the real API, or made-up data in demo mode. */
import { Account } from "./account.js";
import type { Env } from "./env.js";
import type { EsunClient } from "./esun/client.js";
import { FakeEsun } from "./esun/fake.js";
import { SessionClient } from "./session.js";

let demo: FakeEsun | undefined;

export function demoMode(env: Env): boolean {
  return env.ESUN_DEMO === "1";
}

/** Whether approving an order takes the certificate's password. A made-up account has no certificate: there it's the PIN. */
export function asksForCertificate(env: Env): boolean {
  return !!env.OWN_COMPUTER && !demoMode(env);
}

export function clientFor(env: Env): EsunClient {
  return demoMode(env) ? (demo ??= new FakeEsun()) : new SessionClient(env);
}

export function accountFor(env: Env): Account {
  return new Account(env, clientFor(env));
}
