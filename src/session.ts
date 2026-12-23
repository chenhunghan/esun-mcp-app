/**
 * The one E.SUN login of this server, in a Durable Object so every request
 * shares it: E.SUN allows 10 logins a minute and 300 a day. The token is kept
 * sealed in the object's storage, so waking up again doesn't log in again.
 * Calls return plain results (errors as data), since class instances don't
 * survive RPC.
 */
import { DurableObject } from "cloudflare:workers";
import { openCredentials, type Credentials } from "./credentials.js";
import { Sealer } from "./crypto.js";
import { encryptionKey, sessionOf, vaultOf, type Env } from "./env.js";
import { EsunApi, type LoginResult } from "./esun/api.js";
import { EsunError, KEY_CHANGED, NotConfiguredError, type EsunClient, type OpenedKey } from "./esun/client.js";
import * as convert from "./esun/convert.js";
import { cancelPlaintext, changePricePlaintext, fromBase64, importSigningKey, newOrderPlaintext, orderTime, signPlaintext } from "./esun/sign.js";
import type { Market, OrderObject, OrderRef, PriceFlag, TransactionRange } from "./esun/types.js";

/** Below E.SUN's own limits, leaving room for the owner's other tools */
const LOGIN_LIMITS = [
  { bucket: "esun-login", limit: 8, windowMs: 60_000 },
  { bucket: "esun-login-day", limit: 200, windowMs: 86_400_000 },
] as const;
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

/** Why the owner's login didn't work. `code` is E.SUN's own: without one, E.SUN said nothing about the login. */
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

/** An error page in front of E.SUN, or this server's own codes, say nothing about the login. */
function loginFailure(err: unknown): LoginFailure {
  if (!(err instanceof EsunError || err instanceof NotConfiguredError)) return { message: "Unexpected error talking to E.SUN" };
  const said = err instanceof EsunError && /^A[GW]/.test(err.code ?? "") && (err.status ?? 0) < 500;
  return { message: err.message, ...(said && { code: err.code }) };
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
  /** The owner's last press of a button that logs in, and what came of it */
  private pressed: { press: string; answer: Promise<LoginFailure | null> } | null = null;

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
    if (this.loaded?.version === version) return this.loaded;
    const creds = await openCredentials(this.env, stored.sealed);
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

  private async login(fresh = false): Promise<Live> {
    const loaded = await this.credentials();
    if (!fresh) {
      const s = await this.current(loaded.version);
      if (s && s.version === loaded.version && Date.now() - s.at < SESSION_MAX_AGE_MS) return { loaded, session: s };
    }
    return { loaded, session: await this.newSession(loaded) };
  }

  private newSession({ version, creds, api }: Loaded): Promise<Session> {
    // A login with an older key can't stand in for this one: it would test or use the wrong key
    if (this.loggingIn?.version === version) return this.loggingIn.done;
    const done: Promise<Session> = (async () => {
      const vault = vaultOf(this.env);
      for (const { bucket, limit, windowMs } of LOGIN_LIMITS) {
        const r = await vault.rateLimit(bucket, limit, windowMs);
        if (!r.ok) throw new EsunError(`Too many E.SUN logins; try again in ${Math.ceil(r.retryAfterMs / 60_000)} minutes.`, "RATE");
      }
      const result = await api.login(creds.account, creds.password);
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

  /**
   * The session to retry with after E.SUN refused `refused`. Calls that held
   * the same token share one fresh login; a call refused after that login
   * already happened uses it instead of dropping it.
   */
  private async relogin(refused: Session): Promise<Live> {
    const loaded = await this.credentials();
    const { version } = loaded;
    const s = await this.current(version);
    if (s && s !== refused && s.version === version) return { loaded, session: s };
    if (this.loggingIn?.version === version) return { loaded, session: await this.loggingIn.done };
    await this.drop();
    return this.login(true);
  }

  /**
   * The session in memory, else the one stored before the object was evicted.
   * Calls that restore together keep the first one, so they hold the same
   * session and a refusal of it is recognised.
   */
  private async current(version: number): Promise<Session | null> {
    if (this.session) return this.session;
    const resets = this.resets;
    const restored = await this.restore(version);
    if (this.resets === resets) this.session ??= restored;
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

  async call(method: Method, args: unknown[]): Promise<CallResult> {
    try {
      return { ok: true, result: await this.run(method, args) };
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
    const { answer: grant, live } = await this.withLogin((l) => l.loaded.api.post(l.session.token, "/RealtimeUsage/SdkToken", {}, "marketdata"));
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
  private async withLogin<T>(send: (l: Live) => Promise<T>, refusals?: number[]): Promise<{ answer: T; live: Live }> {
    const live = await this.login();
    try {
      return { answer: await send(live), live };
    } catch (err) {
      if (!tokenRefused(err, refusals)) throw err;
      const again = await this.relogin(live.session);
      return { answer: await send(again), live: again };
    }
  }

  /** Logs in with the key saved just now: null, or why it failed. `press` names the button's page, see `once`. */
  reconfigure(press: string): Promise<LoginFailure | null> {
    return this.once(press, async () => {
      await this.drop();
      await this.login(true);
    });
  }

  /** Whether the login works: null, or why not. Logs in only when it isn't yet. */
  check(press: string): Promise<LoginFailure | null> {
    return this.once(press, () => this.run("marketStatus", []));
  }

  /**
   * A second click on the same button gets the first one's answer, also when
   * it comes late: trying a wrong password twice could lock the account.
   */
  private once(press: string, logIn: () => Promise<unknown>): Promise<LoginFailure | null> {
    if (this.pressed?.press !== press) this.pressed = { press, answer: logIn().then(() => null, loginFailure) };
    return this.pressed.answer;
  }

  async forget(): Promise<void> {
    this.forgets += 1;
    this.loaded = null;
    await this.drop();
    await this.ctx.storage.delete("market-token");
  }

  private async run(method: Method, args: unknown[]): Promise<unknown> {
    const ask = (path: string) => this.withLogin((l) => l.loaded.api.get(l.session.token, path));
    const read = async (path: string) => (await ask(path)).answer;
    const data = (j: unknown) => (j as { data?: unknown } | null)?.data;
    const unitOf = (units: Record<string, number>) => (symbol: string) => units[symbol] ?? 1000;

    switch (method) {
      case "inventories":
        return convert.inventories(data(await read("/inventory/inventories")));
      case "orders": {
        const { answer, live } = await ask("/trade/orderResult");
        return convert.orderResults(data(answer), unitOf(live.session.units));
      }
      case "orderHistory": {
        const [start, end, market = "0"] = args;
        if (!MARKETS.has(String(market))) throw new EsunError("Unknown market", "A00005");
        const { answer, live } = await ask(`/trade/orderResultHistory?market=${market}&queryStarted=${checkDate(start)}&queryEnded=${checkDate(end)}`);
        return convert.orderResultHistory(data(answer), unitOf(live.session.units));
      }
      case "transactions":
        return convert.transactions(data(await read(`/inventory/transactions?${convert.transactionsQuery(args[0] as TransactionRange, Date.now())}`)));
      case "transactionsByDate":
        return convert.transactions(data(await read(`/inventory/transactions?queryType=0&queryStarted=${checkDate(args[0])}&queryEnded=${checkDate(args[1])}`)));
      case "settlements":
        return convert.settlements(data(await read("/inventory/settlements")));
      case "balance":
        return convert.balance(data(await read("/user/BankBalance")));
      case "tradeStatus":
        return convert.tradeStatus(data(await read("/user/TradeStatus")));
      case "marketStatus":
        return convert.marketStatus(data(await read("/util/MarketTime")));
      case "volumePerUnit":
        return unitOf((await this.login()).session.units)(String(args[0]));
      case "streamUrl": {
        // fresh: E.SUN refused the stream's token, so log in again (within the login limits)
        if (args[0] === true) await this.drop();
        const { loaded, session } = await this.login(args[0] === true);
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
    const { answer } = await this.withLogin(send, [401]);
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

  private async call<T>(method: Method, ...args: unknown[]): Promise<T> {
    const r = (await this.stub().call(method, args)) as CallResult;
    if (r.ok) return r.result as T;
    if (r.notConfigured) throw new NotConfiguredError();
    throw new EsunError(r.error, r.code, r.maybeSent ?? false);
  }

  reconfigure(press: string): Promise<LoginFailure | null> {
    return this.stub().reconfigure(press);
  }
  check(press: string): Promise<LoginFailure | null> {
    return this.stub().check(press);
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
  orders() {
    return this.call<Awaited<ReturnType<EsunClient["orders"]>>>("orders");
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
    return this.call<number>("volumePerUnit", symbol);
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
