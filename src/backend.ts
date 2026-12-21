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

export function clientFor(env: Env): EsunClient {
  return demoMode(env) ? (demo ??= new FakeEsun()) : new SessionClient(env);
}

export function accountFor(env: Env): Account {
  return new Account(env, clientFor(env));
}
