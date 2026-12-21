/**
 * The one E.SUN login of this server, in a Durable Object so every request
 * shares it: E.SUN allows 10 logins a minute and 300 a day. The token is kept
 * sealed in the object's storage, so waking up again doesn't log in again.
 * Calls return plain results (errors as data), since class instances don't
 * survive RPC.
 */
import { DurableObject } from "cloudflare:workers";
import { loadCredentials, type Credentials } from "./credentials.js";
import { Sealer } from "./crypto.js";
import { encryptionKey, vaultOf, type Env } from "./env.js";
import { EsunApi, type LoginResult } from "./esun/api.js";
import { EsunError, NotConfiguredError, type EsunClient } from "./esun/client.js";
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

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MARKETS = new Set(["0", "1", "2", "3"]);

interface Session extends LoginResult {
  version: number;
  at: number;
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

function checkDate(d: unknown): string {
  if (typeof d !== "string" || !DATE.test(d)) throw new EsunError("Dates must be YYYY-MM-DD", "A00006");
  return d;
}

export class EsunSession extends DurableObject<Env> {
  private loaded: { version: number; creds: Credentials; api: EsunApi; key: Promise<CryptoKey> } | null = null;
  private session: Session | null = null;
  private loggingIn: Promise<Session> | null = null;

  private sealer() {
    return new Sealer(() => encryptionKey(this.env));
  }

  private async credentials() {
    const stored = await vaultOf(this.env).credentials();
    if (!stored) {
      this.loaded = null;
      throw new NotConfiguredError();
    }
    if (this.loaded?.version !== stored.version) {
      const creds = await loadCredentials(this.env);
      const key = importSigningKey(fromBase64(creds.keyPkcs8));
      // Settled here so a bad key surfaces when an order is signed, not as an unhandled rejection
      key.catch(() => undefined);
      this.loaded = { version: stored.version, creds, api: new EsunApi({ entry: creds.entry, apiKey: creds.apiKey, apiSecret: creds.apiSecret }), key };
      this.session = null;
    }
    return this.loaded;
  }

  private async login(fresh = false): Promise<Session> {
    const { version, creds, api } = await this.credentials();
    if (!fresh) {
      this.session ??= await this.restore(version);
      if (this.session && this.session.version === version && Date.now() - this.session.at < SESSION_MAX_AGE_MS) return this.session;
    }
    this.loggingIn ??= (async () => {
      const vault = vaultOf(this.env);
      for (const { bucket, limit, windowMs } of LOGIN_LIMITS) {
        const r = await vault.rateLimit(bucket, limit, windowMs);
        if (!r.ok) throw new EsunError(`Too many E.SUN logins; try again in ${Math.ceil(r.retryAfterMs / 60_000)} minutes.`, "RATE");
      }
      const result = await api.login(creds.account, creds.password);
      const session: Session = { ...result, version, at: Date.now() };
      this.session = session;
      await this.ctx.storage.put("session", await this.sealer().seal("esun-session", session));
      return session;
    })().finally(() => {
      this.loggingIn = null;
    });
    return this.loggingIn;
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
    await this.ctx.storage.delete("session");
  }

  async call(method: Method, args: unknown[]): Promise<CallResult> {
    try {
      return { ok: true, result: await this.run(method, args) };
    } catch (err) {
      if (err instanceof NotConfiguredError) return { ok: false, error: err.message, notConfigured: true };
      if (err instanceof EsunError) return { ok: false, error: err.message, ...(err.code && { code: err.code }), maybeSent: err.maybeSent };
      // Unknown failures in a write may have happened after sending
      return { ok: false, error: "Unexpected error talking to E.SUN", maybeSent: WRITES.has(method) };
    }
  }

  /** Logs in with the saved key now: null, or why it failed. */
  async reconfigure(): Promise<string | null> {
    try {
      await this.drop();
      await this.login(true);
      return null;
    } catch (err) {
      return err instanceof Error ? `${err.message}${err instanceof EsunError && err.code ? ` (${err.code})` : ""}` : "unknown error";
    }
  }

  async forget(): Promise<void> {
    this.loaded = null;
    await this.drop();
  }

  private async run(method: Method, args: unknown[]): Promise<unknown> {
    const { api } = await this.credentials();
    // Reads go again once after a fresh login when E.SUN refuses the token
    const read = async (path: string) => {
      const s = await this.login();
      try {
        return await api.get(s.token, path);
      } catch (err) {
        if (!(err instanceof EsunError) || (err.status !== 401 && err.status !== 403)) throw err;
        await this.drop();
        return api.get((await this.login(true)).token, path);
      }
    };
    const data = (j: unknown) => (j as { data?: unknown } | null)?.data;
    const unitOf = (units: Record<string, number>) => (symbol: string) => units[symbol] ?? 1000;

    switch (method) {
      case "inventories":
        return convert.inventories(data(await read("/inventory/inventories")));
      case "orders": {
        const raw = await read("/trade/orderResult");
        return convert.orderResults(data(raw), unitOf((await this.login()).units));
      }
      case "orderHistory": {
        const [start, end, market = "0"] = args;
        if (!MARKETS.has(String(market))) throw new EsunError("Unknown market", "A00005");
        const raw = await read(`/trade/orderResultHistory?market=${market}&queryStarted=${checkDate(start)}&queryEnded=${checkDate(end)}`);
        return convert.orderResultHistory(data(raw), unitOf((await this.login()).units));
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
        return unitOf((await this.login()).units)(String(args[0]));
      case "streamUrl":
        return `${this.loaded!.creds.entry.replace(/^http/, "ws")}/ws?token=${encodeURIComponent((await this.login()).token)}`;
      case "placeOrder": {
        const [order, memo] = args as [OrderObject, string];
        return convert.placeOrderResponse(data(await this.write("/trade/order", (s) => newOrderPlaintext(order, orderTime(Date.now()), s.ip), { memo: memo ?? "" })));
      }
      case "modifyPrice": {
        const [ref, change] = args as [OrderRef, { price: number } | { priceFlag: PriceFlag }];
        return convert.replaceOrderResponse(data(await this.write("/trade/modifyPrice", (s) => changePricePlaintext(ref, change, orderTime(Date.now()), s.ip))));
      }
      case "cancelQuantity": {
        const [ref, quantity] = args as [OrderRef, number];
        if (!Number.isInteger(quantity) || quantity < 0) throw new EsunError("Cancel quantity must be a whole number", "O00006");
        return convert.replaceOrderResponse(data(await this.write("/trade/modifyVolume", (s) => cancelPlaintext(ref, quantity, orderTime(Date.now()), s.ip))));
      }
      default:
        throw new EsunError("Unknown call");
    }
  }

  /**
   * Signs and sends one order request. Never sent twice, except after a 401:
   * E.SUN refused the token before looking at the order.
   */
  private async write(path: string, plaintextFor: (s: Session) => string, extra: Record<string, unknown> = {}): Promise<unknown> {
    const { api, creds, key } = await this.credentials();
    const send = async (s: Session) => {
      if (!creds.certificateCN.startsWith(s.nationalID)) {
        throw new EsunError("The saved certificate belongs to another ID than this E.SUN account. Upload the account's own certificate on the setup page.", "A00003");
      }
      const plaintext = plaintextFor(s);
      const signature = await signPlaintext(plaintext, await key, fromBase64(creds.certificate));
      return api.post(s.token, path, { ...extra, plaintext, signature });
    };
    let answer: unknown;
    try {
      answer = await send(await this.login());
    } catch (err) {
      if (!(err instanceof EsunError) || err.status !== 401) throw err;
      await this.drop();
      answer = await send(await this.login(true));
    }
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
    return this.env.ESUN.get(this.env.ESUN.idFromName("owner"));
  }

  private async call<T>(method: Method, ...args: unknown[]): Promise<T> {
    const r = (await this.stub().call(method, args)) as CallResult;
    if (r.ok) return r.result as T;
    if (r.notConfigured) throw new NotConfiguredError();
    throw new EsunError(r.error, r.code, r.maybeSent ?? false);
  }

  reconfigure(): Promise<string | null> {
    return this.stub().reconfigure();
  }
  forget(): Promise<void> {
    return this.stub().forget();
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
  placeOrder(order: OrderObject, memo: string) {
    return this.call<Awaited<ReturnType<EsunClient["placeOrder"]>>>("placeOrder", order, memo);
  }
  modifyPrice(order: OrderRef, change: { price: number } | { priceFlag: Exclude<PriceFlag, "0"> }) {
    return this.call<Awaited<ReturnType<EsunClient["modifyPrice"]>>>("modifyPrice", order, change);
  }
  cancelQuantity(order: OrderRef, quantity: number) {
    return this.call<Awaited<ReturnType<EsunClient["cancelQuantity"]>>>("cancelQuantity", order, quantity);
  }
  streamUrl() {
    return this.call<string>("streamUrl");
  }
}
