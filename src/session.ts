/**
 * The one E.SUN login of this server, in a Durable Object so every request
 * shares it: E.SUN allows 10 logins a minute and 300 a day. The token is kept
 * sealed in the object's storage, so waking up again doesn't log in again.
 * Calls return plain results (errors as data), since class instances don't
 * survive RPC.
 */
import { DurableObject } from "cloudflare:workers";
import { openCredentials, type Credentials } from "./credentials.js";
import { Sealer, UnsealError } from "./crypto.js";
import { encryptionKey, sessionOf, vaultOf, type Env } from "./env.js";
import { EsunApi, type LoginResult } from "./esun/api.js";
import { ESUN_CODE, EsunError, KEY_CHANGED, LOGIN_REFUSED, LOGIN_UNREADABLE, moneyIn, NotConfiguredError, type EsunClient, type OpenedKey, type Read } from "./esun/client.js";
import * as convert from "./esun/convert.js";
import { cancelPlaintext, changePricePlaintext, fromBase64, importSigningKey, newOrderPlaintext, orderTime, signPlaintext } from "./esun/sign.js";
import type { Market, OrderObject, OrderRef, PriceFlag, TransactionRange } from "./esun/types.js";
import type { LoginBy } from "./vault.js";

/** This server's own code: no login is allowed now */
const LOGIN_LIMIT = "RATE";
/** E.SUN doesn't say how long a token lasts; a trading day is the safe guess */
const SESSION_MAX_AGE_MS = 12 * 3_600_000;
/** Fugle doesn't say either; callers ask for a fresh one when Fugle refuses it */
const MARKET_TOKEN_MAX_AGE_MS = 6 * 3_600_000;
const FUGLE_SDK_TOKEN_URL = "https://api.fugle.tw/marketdata/v1.0/auth/sdk-token";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MARKETS = new Set(["0", "1", "2", "3"]);

interface Session extends LoginResult {
  version: number;
  at: number;
}

/** One saved key, ready to use */
interface Loaded {
  version: number;
  creds: Credentials;
  api: EsunApi;
  /** Null when it's kept locked: then each order brings it opened */
  key: Promise<CryptoKey> | null;
}

/** A login and the key it was made with. A request signs with one and carries the other's token, so they travel together. */
interface Live {
  loaded: Loaded;
  session: Session;
}

/** What E.SUN had against a login */
interface Refusal {
  message: string;
  code: string;
}

/** The last login E.SUN refused, by the version of the key it was made with */
const REFUSED = "login-refused";
type Refused = Refusal & { version: number };

/** How long the same press may come again: a page of the settings can be used no longer */
const PRESS_MS = 15 * 60_000;

class LoginRefused extends EsunError {
  constructor(readonly said: Refusal) {
    super(`E.SUN refused this server's login: ${said.message} (${said.code}). It isn't tried again by itself, since wrong tries could lock the account.`, LOGIN_REFUSED);
  }
}

/** Why the owner's login didn't work. The `code` is E.SUN's, or LOGIN_UNREADABLE; without one, E.SUN said nothing about the login, and it may well be right. */
export interface LoginFailure {
  message: string;
  code?: string;
}

export type CallResult = { ok: true; result: unknown } | { ok: false; error: string; code?: string; maybeSent?: boolean; notConfigured?: boolean };

type Method =
  | "inventories"
  | "orders"
  | "orderHistory"
  | "transactions"
  | "transactionsByDate"
  | "settlements"
  | "balance"
  | "tradeStatus"
  | "marketStatus"
  | "volumePerUnit"
  | "placeOrder"
  | "modifyPrice"
  | "cancelQuantity"
  | "streamUrl";

const WRITES = new Set<Method>(["placeOrder", "modifyPrice", "cancelQuantity"]);

function failure(err: unknown, write: boolean): CallResult & { ok: false } {
  if (err instanceof NotConfiguredError) return { ok: false, error: err.message, notConfigured: true };
  if (err instanceof EsunError) return { ok: false, error: err.message, ...(err.code && { code: err.code }), maybeSent: err.maybeSent };
  // Unknown failures in a write may have happened after sending
  return { ok: false, error: "Unexpected error talking to E.SUN", maybeSent: write };
}

/** Documented as E.SUN's: too many requests (AGR…), and the trading system is down */
const OUT_OF_ORDER = /^(?:AGR\d+|AG00004)$/;
/**
 * Answers that aren't about the account or its password, and that can stop
 * without the owner here. Documented: the address isn't on the key's list
 * (AGA0002), a header is missing, the clock is off (AGA0001, AGA0005). Seen in
 * the simulation: the signature, the nonce, and the AWA ones.
 */
const NOT_THE_LOGIN = new Set(["AGA0001", "AGA0002", "AGA0003", "AGA0004", "AGA0005", "AWA0001", "AWA0004", "AWA0005"]);

/** E.SUN's own answer to a login; null when it's out of order, can't be reached, or something in front of it answered. */
function answerOf(err: unknown): Refusal | null {
  if (!(err instanceof EsunError) || !err.status || err.status < 400 || err.status >= 500) return null;
  const { code = "" } = err;
  if (ESUN_CODE.test(code)) return OUT_OF_ORDER.test(code) ? null : { message: err.message.slice(0, 200), code };
  // A guess: E.SUN answers a made-up token with a 401 and nothing else, so perhaps a wrong password too
  return err.status === 401 && err.empty ? { message: "E.SUN refused the login", code: "HTTP 401" } : null;
}

/**
 * Whether another try could count as one more wrong password, which may lock
 * the account. Only AGA0000 is documented as a wrong password, and nobody has
 * tried one. The rest is a guess on the careful side: any answer that isn't
 * known to be about something else counts too.
 */
const refusesLogin = ({ code }: Refusal) => !NOT_THE_LOGIN.has(code);

function loginFailure(err: unknown): LoginFailure {
  if (err instanceof LoginRefused) return err.said;
  const said = answerOf(err);
  if (said) return said;
  if (err instanceof EsunError && err.code === LOGIN_UNREADABLE) return { message: err.message, code: err.code };
  return { message: err instanceof EsunError || err instanceof NotConfiguredError ? err.message : "Unexpected error talking to E.SUN" };
}

/** E.SUN's 401s for a missing header, a malformed nonce and a clock that's off: a new login fixes none of them. */
const REQUEST_FAULTS = new Set(["AWA0001", "AWA0004", "AWA0005"]);

function tokenRefused(err: unknown, statuses = [401, 403]): boolean {
  return err instanceof EsunError && statuses.includes(err.status ?? 0) && !REQUEST_FAULTS.has(err.code ?? "");
}

function checkDate(d: unknown): string {
  if (typeof d !== "string" || !DATE.test(d)) throw new EsunError("Dates must be YYYY-MM-DD", "A00006");
  return d;
}

export class EsunSession extends DurableObject<Env> {
  private loaded: Loaded | null = null;
  private session: Session | null = null;
  /** The login in flight, and the key version it logs in with */
  private loggingIn: { version: number; done: Promise<Session> } | null = null;
  /** Counts each time the session is let go, so a restore that started before doesn't bring it back */
  private resets = 0;
  /** Counts removals of the key, so a call that read it before doesn't bring it back */
  private forgets = 0;
  /** The newest key any call has read, so a call that read an older one before doesn't log in with it */
  private newest = 0;
  /** The owner's presses of buttons that log in, until they're answered */
  private pressing = new Map<string, Promise<LoginFailure | null>>();

  private sealer() {
    return new Sealer(() => encryptionKey(this.env));
  }

  /** Carries every request to E.SUN; it must send each one at most once. */
  protected fetchEsun(url: string, init?: RequestInit): Promise<Response> {
    return fetch(url, init);
  }

  private async credentials(): Promise<Loaded> {
    const forgets = this.forgets;
    const stored = await vaultOf(this.env).credentials();
    if (!stored) {
      this.loaded = null;
      throw new NotConfiguredError();
    }
    const { version } = stored;
    this.newest = Math.max(this.newest, version);
    if (this.loaded?.version === version) return this.loaded;
    const creds = await openCredentials(this.env, stored.sealed).catch((err: unknown) => {
      throw err instanceof UnsealError ? new EsunError("The saved login can't be opened: the server's key changed", LOGIN_UNREADABLE) : err;
    });
    const key = creds.keyPkcs8 ? importSigningKey(fromBase64(creds.keyPkcs8)) : null;
    // Settled here so a bad key surfaces when an order is signed, not as an unhandled rejection
    key?.catch(() => undefined);
    const api = new EsunApi({ entry: creds.entry, apiKey: creds.apiKey, apiSecret: creds.apiSecret, fetch: (url, init) => this.fetchEsun(String(url), init) });
    const loaded: Loaded = { version, creds, api, key };
    // A key removed or replaced since this call read it serves only this call
    if (this.forgets === forgets && (this.loaded?.version ?? 0) < version) {
      this.loaded = loaded;
      this.session = null;
      this.resets += 1;
    }
    return loaded;
  }

  /** `again`: the version the owner asks to try once more, also when E.SUN refused it before. */
  private async login(by: LoginBy, fresh = false, again?: number): Promise<Live> {
    const loaded = await this.credentials();
    if (!fresh) {
      const s = await this.current(loaded.version);
      if (s && s.version === loaded.version && Date.now() - s.at < SESSION_MAX_AGE_MS) return { loaded, session: s };
    }
    return { loaded, session: await this.newSession(loaded, by, again) };
  }

  private async newSession(loaded: Loaded, by: LoginBy, again?: number): Promise<Session> {
    const { version, creds, api } = loaded;
    const refused = await this.ctx.storage.get<Refused>(REFUSED);
    // A login with an older key can't stand in for this one: it would test or use the wrong key
    if (this.loggingIn?.version === version) {
      return this.loggingIn.done.catch((err: unknown) => {
        // The one it joined had to wait, which this one may not have to
        if (by !== "usual" && err instanceof EsunError && err.code === LOGIN_LIMIT) return this.newSession(loaded, by, again);
        throw err;
      });
    }
    if (refused?.version === version && again !== version) throw new LoginRefused({ message: refused.message, code: refused.code });
    // E.SUN may have refused it as well: only the newest key's refusal is on record
    if (version < this.newest) throw new EsunError("The E.SUN key was changed meanwhile", KEY_CHANGED);
    const done: Promise<Session> = (async () => {
      const vault = vaultOf(this.env);
      const room = await vault.loginAttempt(by);
      if (!room.ok) {
        const wait = room.retryAfterMs < 90_000 ? `${Math.ceil(room.retryAfterMs / 1000)} seconds` : `${Math.ceil(room.retryAfterMs / 60_000)} minutes`;
        throw new EsunError(`${room.paused ? "The last login at E.SUN didn't work, so the next one waits" : "Too many E.SUN logins"}; try again in ${wait}.`, LOGIN_LIMIT);
      }
      // Not worth losing E.SUN's answer for: the pause ends by itself
      const answered = () => vault.loginAnswered().catch(() => undefined);
      const result = await api.login(creds.account, creds.password).catch(async (err: unknown) => {
        const said = answerOf(err);
        if (!said || !refusesLogin(said)) throw err;
        await this.remember({ version, ...said });
        await answered();
        throw new LoginRefused(said);
      });
      await this.remember({ version });
      await answered();
      const session: Session = { ...result, version, at: Date.now() };
      if (this.loaded?.version === version) {
        this.session = session;
        const sealed = await this.sealer().seal("esun-session", session);
        // Let go while it was being sealed: storing it would bring it back
        if (this.session === session) await this.ctx.storage.put("session", sealed);
      }
      return session;
    })().finally(() => {
      if (this.loggingIn?.done === done) this.loggingIn = null;
    });
    this.loggingIn = { version, done };
    return done;
  }

  /** Keeps what E.SUN had against this key's login, or forgets it when that worked. A late answer to an older key's changes nothing. */
  private async remember(answer: Refused | { version: number }): Promise<void> {
    const kept = await this.ctx.storage.get<Refused>(REFUSED);
    if (kept && kept.version > answer.version) return;
    if ("code" in answer) await this.ctx.storage.put(REFUSED, answer);
    else if (kept) await this.ctx.storage.delete(REFUSED);
  }

  /**
   * The session to retry with after E.SUN refused `refused`. Calls that held
   * the same token share one fresh login; a call refused after that login
   * already happened uses it instead of dropping it.
   */
  private async relogin(refused: Session, by: LoginBy): Promise<Live> {
    const loaded = await this.credentials();
    const { version } = loaded;
    const s = await this.current(version);
    if (s && s !== refused && s.version === version) return { loaded, session: s };
    if (this.loggingIn?.version === version) return { loaded, session: await this.newSession(loaded, by) };
    await this.drop();
    return this.login(by, true);
  }

  /**
   * The session in memory, else the one stored before the object was evicted.
   * Calls that restore together keep the first one, so they hold the same
   * session and a refusal of it is recognised. One of a key replaced since
   * isn't kept.
   */
  private async current(version: number): Promise<Session | null> {
    if (this.session) return this.session;
    const resets = this.resets;
    const restored = await this.restore(version);
    if (this.resets === resets && this.loaded?.version === version) this.session ??= restored;
    return this.session;
  }

  private async restore(version: number): Promise<Session | null> {
    const sealed = await this.ctx.storage.get<string>("session");
    if (!sealed) return null;
    try {
      const s = await this.sealer().open<Session>("esun-session", sealed);
      return s.version === version ? s : null;
    } catch {
      return null;
    }
  }

  private async drop(): Promise<void> {
    this.session = null;
    this.resets += 1;
    await this.ctx.storage.delete("session");
  }

  /** `by`: what a login would be for, if a read takes one. Writes are always the owner's. */
  async call(method: Method, args: unknown[], by: LoginBy = "usual"): Promise<CallResult> {
    try {
      return { ok: true, result: await this.run(method, args, by) };
    } catch (err) {
      return failure(err, WRITES.has(method));
    }
  }

  /**
   * A Fugle market-data token, got the way E.SUN's market-data SDK gets one:
   * E.SUN signs a request with this login, and Fugle exchanges it.
   */
  async marketDataToken(fresh = false): Promise<CallResult> {
    try {
      return { ok: true, result: await this.marketToken(fresh) };
    } catch (err) {
      return failure(err, false);
    }
  }

  private async marketToken(fresh: boolean): Promise<string> {
    if (!fresh) {
      const { version } = await this.credentials();
      const sealed = await this.ctx.storage.get<string>("market-token");
      const kept = sealed ? await this.sealer().open<{ token: string; at: number; version: number }>("market-token", sealed).catch(() => null) : null;
      if (kept && kept.version === version && Date.now() - kept.at < MARKET_TOKEN_MAX_AGE_MS) return kept.token;
    }
    const { answer: grant, live } = await this.withLogin("usual", (l) => l.loaded.api.post(l.session.token, "/RealtimeUsage/SdkToken", {}, "marketdata"));
    // Not wrapped in "data", unlike E.SUN's other answers
    const g = grant as { provider?: unknown; payload?: unknown } | null;
    if (typeof g?.provider !== "string" || typeof g.payload !== "string") throw new EsunError("E.SUN's market-data grant wasn't understood", "A00007");
    let res: Response;
    try {
      res = await fetch(FUGLE_SDK_TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: g.provider, payload: g.payload }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new EsunError("Couldn't reach Fugle for market data", "A00007");
    }
    const answer = (await res.json().catch(() => null)) as { token?: unknown } | null;
    if (!res.ok || typeof answer?.token !== "string" || !answer.token) throw new EsunError(`Fugle refused the market-data token (HTTP ${res.status})`, "A00007");
    const { version } = live.loaded;
    const sealed = await this.sealer().seal("market-token", { token: answer.token, at: Date.now(), version });
    if (this.loaded?.version === version) await this.ctx.storage.put("market-token", sealed);
    return answer.token;
  }

  /** Sends a request with the current login, and once more with a new one when E.SUN refuses the token. */
  private async withLogin<T>(by: LoginBy, send: (l: Live) => Promise<T>, refusals?: number[]): Promise<{ answer: T; live: Live }> {
    const live = await this.login(by);
    try {
      return { answer: await send(live), live };
    } catch (err) {
      if (!tokenRefused(err, refusals)) throw err;
      const again = await this.relogin(live.session, by);
      return { answer: await send(again), live: again };
    }
  }

  /** Logs in with the key saved just now: null, or why it failed. `press` names the button's page and `version` the key, see `once`. */
  reconfigure(press: string, version: number): Promise<LoginFailure | null> {
    return this.once(press, version, async () => {
      await this.drop();
      await this.login("owner", true);
    });
  }

  /** Whether the login works: null, or why not. Logs in only when it isn't yet, and tries one that E.SUN refused only with `again`. */
  check(press: string, version: number, again = false): Promise<LoginFailure | null> {
    return this.once(press, version, async () => {
      if (again && (await this.ctx.storage.get(REFUSED))) await this.login("owner", true, version);
      await this.run("marketStatus", [], "owner");
    });
  }

  /**
   * A second click on the same button gets the first one's answer, also when
   * it comes after others or after a restart: trying a wrong password twice
   * could lock the account. That answer is only about the login the button was
   * for: another password typed on the same page is another login.
   */
  private once(page: string, version: number, logIn: () => Promise<unknown>): Promise<LoginFailure | null> {
    const press = `${page}:${version}`;
    let answer = this.pressing.get(press);
    if (!answer) {
      answer = this.firstTime(press, logIn).finally(() => this.pressing.delete(press));
      this.pressing.set(press, answer);
    }
    return answer;
  }

  private async firstTime(press: string, logIn: () => Promise<unknown>): Promise<LoginFailure | null> {
    const { storage } = this.ctx;
    const at = Date.now();
    for (const [key, p] of await storage.list<{ at: number }>({ prefix: "press:" })) if (at - p.at >= PRESS_MS) await storage.delete(key);
    const before = await storage.get<{ failure: LoginFailure | null }>(`press:${press}`);
    if (before) return before.failure;
    // Written before E.SUN is asked: this object may stop before the answer comes
    await storage.put(`press:${press}`, { at, failure: { message: "E.SUN's answer didn't arrive" } });
    const failure = await logIn().then(() => null, loginFailure);
    await storage.put(`press:${press}`, { at, failure });
    return failure;
  }

  /** A refused login stays on record: it says which one, and another may be saved and refused by now. */
  async forget(): Promise<void> {
    this.forgets += 1;
    this.loaded = null;
    await this.drop();
    await this.ctx.storage.delete("market-token");
  }

  private async run(method: Method, args: unknown[], by: LoginBy): Promise<unknown> {
    const data = (j: unknown) => (j as { data?: unknown } | null)?.data;
    const unitOf = ({ session }: Live) => (symbol: string) => session.units[symbol] ?? 1000;
    const labelled = <T>({ loaded }: Live, answer: T): Read<T> => ({ money: moneyIn(loaded.creds.environment), data: answer });
    const read = async <T>(path: string, converted: (answer: unknown, live: Live) => T): Promise<Read<T>> => {
      const { answer, live } = await this.withLogin(by, (l) => l.loaded.api.get(l.session.token, path));
      return labelled(live, converted(data(answer), live));
    };

    switch (method) {
      case "inventories":
        return read("/inventory/inventories", convert.inventories);
      case "orders":
        return read("/trade/orderResult", (answer, live) => convert.orderResults(answer, unitOf(live)));
      case "orderHistory": {
        const [start, end, market = "0"] = args;
        if (!MARKETS.has(String(market))) throw new EsunError("Unknown market", "A00005");
        return read(`/trade/orderResultHistory?market=${market}&queryStarted=${checkDate(start)}&queryEnded=${checkDate(end)}`, (answer, live) => convert.orderResultHistory(answer, unitOf(live)));
      }
      case "transactions":
        return read(`/inventory/transactions?${convert.transactionsQuery(args[0] as TransactionRange, Date.now())}`, convert.transactions);
      case "transactionsByDate":
        return read(`/inventory/transactions?queryType=0&queryStarted=${checkDate(args[0])}&queryEnded=${checkDate(args[1])}`, convert.transactions);
      case "settlements":
        return read("/inventory/settlements", convert.settlements);
      case "balance":
        return read("/user/BankBalance", convert.balance);
      case "tradeStatus":
        return read("/user/TradeStatus", convert.tradeStatus);
      case "marketStatus":
        return read("/util/MarketTime", convert.marketStatus);
      case "volumePerUnit": {
        const live = await this.login(by);
        return labelled(live, unitOf(live)(String(args[0])));
      }
      case "streamUrl": {
        // fresh: E.SUN refused the stream's token, so log in again (within the login limits)
        if (args[0] === true) await this.drop();
        const { loaded, session } = await this.login(by, args[0] === true);
        return `${loaded.creds.entry.replace(/^http/, "ws")}/ws?token=${encodeURIComponent(session.token)}`;
      }
      case "placeOrder": {
        const [order, memo, key, opened] = args as [OrderObject, string, number, OpenedKey?];
        return convert.placeOrderResponse(data(await this.write(key, opened, "/trade/order", (s) => newOrderPlaintext(order, orderTime(Date.now()), s), { memo: memo ?? "" })));
      }
      case "modifyPrice": {
        const [ref, change, key, opened] = args as [OrderRef, { price: number } | { priceFlag: PriceFlag }, number, OpenedKey?];
        return convert.replaceOrderResponse(data(await this.write(key, opened, "/trade/modifyPrice", (s) => changePricePlaintext(ref, change, orderTime(Date.now()), s))));
      }
      case "cancelQuantity": {
        const [ref, quantity, key, opened] = args as [OrderRef, number, number, OpenedKey?];
        if (!Number.isInteger(quantity) || quantity < 0) throw new EsunError("Cancel quantity must be a whole number", "O00006");
        return convert.replaceOrderResponse(data(await this.write(key, opened, "/trade/modifyVolume", (s) => cancelPlaintext(ref, quantity, orderTime(Date.now()), s))));
      }
      default:
        throw new EsunError("Unknown call");
    }
  }

  /**
   * Signs and sends one order request with the key it was confirmed for. Never
   * sent twice, except when E.SUN refused the token (401): it hadn't looked at the order.
   */
  private async write(keyVersion: number, opened: OpenedKey | undefined, path: string, plaintextFor: (s: Session) => string, extra: Record<string, unknown> = {}): Promise<unknown> {
    const send = async ({ loaded: { version, api, creds, key }, session: s }: Live) => {
      if (version !== keyVersion || (opened && opened.version !== version)) throw new EsunError("The E.SUN key was changed after this was prepared", KEY_CHANGED);
      const signingKey = await (opened?.key ?? key);
      if (!signingKey) throw new EsunError("The key that signs orders is locked", "A00003");
      if (!creds.certificateCN.startsWith(s.nationalID)) {
        throw new EsunError("The saved certificate belongs to another ID than this E.SUN account. Upload the account's own certificate on the setup page.", "A00003");
      }
      const plaintext = plaintextFor(s);
      const signature = await signPlaintext(plaintext, signingKey, fromBase64(creds.certificate));
      return api.post(s.token, path, { ...extra, plaintext, signature });
    };
    const { answer } = await this.withLogin("owner", send, [401]);
    const d = (answer as { data?: { retcode?: unknown; retCode?: unknown; retmsg?: unknown; retMsg?: unknown } } | null)?.data;
    const retCode = String(d?.retcode ?? d?.retCode ?? "");
    if (retCode && !/^0+$/.test(retCode)) {
      // Unknown whether a non-zero code can come with an order that exists: say so rather than guess
      const msg = String(d?.retmsg ?? d?.retMsg ?? "");
      throw new EsunError(`E.SUN answered code ${retCode}${msg ? ` (${msg})` : ""}`, retCode, true);
    }
    return answer;
  }
}

/** EsunClient over the session object's RPC. */
export class SessionClient implements EsunClient {
  constructor(private env: Env) {}

  private stub() {
    return sessionOf(this.env);
  }

  private call<T>(method: Method, ...args: unknown[]): Promise<T> {
    return this.callFor(undefined, method, ...args);
  }

  private async callFor<T>(by: LoginBy | undefined, method: Method, ...args: unknown[]): Promise<T> {
    const r = (await this.stub().call(method, args, by)) as CallResult;
    if (r.ok) return r.result as T;
    if (r.notConfigured) throw new NotConfiguredError();
    throw new EsunError(r.error, r.code, r.maybeSent ?? false);
  }

  reconfigure(press: string, version: number): Promise<LoginFailure | null> {
    return this.stub().reconfigure(press, version);
  }
  check(press: string, version: number, again: boolean): Promise<LoginFailure | null> {
    return this.stub().check(press, version, again);
  }
  forget(): Promise<void> {
    return this.stub().forget();
  }
  /** Throws like the other calls; pass fresh after Fugle refused the last token */
  async marketDataToken(fresh = false): Promise<string> {
    const r = (await this.stub().marketDataToken(fresh)) as CallResult;
    if (r.ok) return r.result as string;
    if (r.notConfigured) throw new NotConfiguredError();
    throw new EsunError(r.error, r.code, false);
  }

  inventories() {
    return this.call<Awaited<ReturnType<EsunClient["inventories"]>>>("inventories");
  }
  orders(by?: LoginBy) {
    return this.callFor<Awaited<ReturnType<EsunClient["orders"]>>>(by, "orders");
  }
  orderHistory(start: string, end: string, market?: Market) {
    return this.call<Awaited<ReturnType<EsunClient["orderHistory"]>>>("orderHistory", start, end, market ?? "0");
  }
  transactions(range: TransactionRange) {
    return this.call<Awaited<ReturnType<EsunClient["transactions"]>>>("transactions", range);
  }
  transactionsByDate(start: string, end: string) {
    return this.call<Awaited<ReturnType<EsunClient["transactionsByDate"]>>>("transactionsByDate", start, end);
  }
  settlements() {
    return this.call<Awaited<ReturnType<EsunClient["settlements"]>>>("settlements");
  }
  balance() {
    return this.call<Awaited<ReturnType<EsunClient["balance"]>>>("balance");
  }
  tradeStatus() {
    return this.call<Awaited<ReturnType<EsunClient["tradeStatus"]>>>("tradeStatus");
  }
  marketStatus() {
    return this.call<Awaited<ReturnType<EsunClient["marketStatus"]>>>("marketStatus");
  }
  volumePerUnit(symbol: string) {
    return this.call<Read<number>>("volumePerUnit", symbol);
  }
  placeOrder(order: OrderObject, memo: string, key: number, opened?: OpenedKey) {
    return this.call<Awaited<ReturnType<EsunClient["placeOrder"]>>>("placeOrder", order, memo, key, ...(opened ? [opened] : []));
  }
  modifyPrice(order: OrderRef, change: { price: number } | { priceFlag: Exclude<PriceFlag, "0"> }, key: number, opened?: OpenedKey) {
    return this.call<Awaited<ReturnType<EsunClient["modifyPrice"]>>>("modifyPrice", order, change, key, ...(opened ? [opened] : []));
  }
  cancelQuantity(order: OrderRef, quantity: number, key: number, opened?: OpenedKey) {
    return this.call<Awaited<ReturnType<EsunClient["cancelQuantity"]>>>("cancelQuantity", order, quantity, key, ...(opened ? [opened] : []));
  }
  streamUrl(fresh = false) {
    return this.call<string>("streamUrl", fresh);
  }
}
