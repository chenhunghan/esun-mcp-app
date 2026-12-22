/**
 * E.SUN's trading API, imitated: it checks requests and keeps orders the way
 * the real server does, as far as `behaviours.ts` says we know. No network and
 * no real data; `serve.ts` puts it on a local port, and tests call `fetch`.
 */
import { children, explicit0, raw, readTlv } from "../../src/esun/der.js";
import { tickCents } from "../../src/esun/rules.js";
import { requestSignature } from "../../src/esun/sign.js";
import { BUSINESS_ERRORS, SERVER_ERRORS, type BusinessError, type ServerErrorCode } from "./behaviours.js";

export interface EmulatorOptions {
  apiKey: string;
  apiSecret: string;
  account: string;
  password: string;
  nationalID: string;
  /** The account number as login gives it, 11 digits */
  acct: string;
  /** The certificate E.SUN has on file, DER */
  certificate: Uint8Array;
  now?: () => number;
}

/** What a test can change about the server and the account */
export interface Conditions {
  callerIp: string;
  allowlist: string[];
  keyDeleted: boolean;
  /** A: all, T: trading only, C: account reads only */
  scope: "A" | "T" | "C";
  suspended: boolean;
  apiAllowed: boolean;
  loginAllowed: boolean;
  accountTypeAllowed: boolean;
  /** The simulation takes a login without its key header */
  loginNeedsKey: boolean;
  /** The simulation fills an emerging-board order at once */
  emergingFills: boolean;
  /** The key was issued to another account */
  keyOfOther: boolean;
  tradingDay: boolean;
  tokenLifeMs: number;
}

interface Stock {
  name: string;
  reference: number;
  up: number;
  down: number;
  lot: number;
}

interface Order {
  number: string;
  preNumber: string;
  status: "1" | "2";
  workDate: string;
  date: string;
  time: string;
  stock: string;
  side: string;
  apCode: string;
  priceFlag: string;
  trade: string;
  price: number;
  bsFlag: string;
  /** In E.SUN's unit: lots for sessions 1 and 2, shares otherwise */
  ordered: number;
  filled: number;
  cancelled: number;
  paid: number;
}

interface Answer {
  status: number;
  body: string;
}

class Refusal extends Error {
  constructor(readonly code: ServerErrorCode) {
    super(code);
  }
}
/** Refused by the system behind the API, with a code of digits */
class BusinessRefusal extends Error {
  constructor(readonly which: BusinessError) {
    super(which);
  }
}
/** An answer without E.SUN's JSON */
class Bare extends Error {
  constructor(readonly status: number) {
    super(String(status));
  }
}

const MIN = 60_000;
const DAY = 86_400_000;
const TAIPEI = 8 * 3_600_000;
const CLOCK_TOLERANCE_S = 300;
const MAX_RANGE_DAYS = 180;
/** Minutes of the Taiwan day each session takes orders in; before them an order is a pre-order, and in session 1 after them too */
const SESSION_MINUTES: Record<string, [number, number]> = { "1": [510, 810], "2": [840, 870], "3": [820, 870], "4": [540, 900], "5": [540, 810] };

const LIMITS = {
  login: { code: "AGR0000", limit: 10, windowMs: MIN },
  loginDay: { code: "AGR0004", limit: 300, windowMs: DAY },
  orderDay: { code: "AGR0001", limit: 2000, windowMs: DAY },
  orderSecond: { code: "AGR0002", limit: 20, windowMs: 1_000 },
  inventories: { code: "AGR0003", limit: 12, windowMs: MIN },
  transactions: { code: "AGR0003", limit: 12, windowMs: MIN },
  balance: { code: "AGR0003", limit: 1, windowMs: 3 * MIN },
  orders: { code: "AGR0005", limit: 12, windowMs: MIN },
  settlements: { code: "AGR0006", limit: 3, windowMs: MIN },
} as const satisfies Record<string, { code: ServerErrorCode; limit: number; windowMs: number }>;

const json = (value: unknown, status = 200): Answer => ({ status, body: JSON.stringify(value) });
/** A price as E.SUN writes it: 36.95, 0.0 */
const decimal = (n: number) => (Number.isInteger(n) ? n.toFixed(1) : String(n));
const inLots = (apCode: string) => apCode === "1" || apCode === "2";

export class EsunEmulator {
  readonly conditions: Conditions = {
    callerIp: "203.0.113.7",
    allowlist: ["0.0.0.0/0"],
    keyDeleted: false,
    scope: "A",
    suspended: false,
    apiAllowed: true,
    loginAllowed: true,
    accountTypeAllowed: true,
    loginNeedsKey: false,
    emergingFills: true,
    keyOfOther: false,
    tradingDay: true,
    tokenLifeMs: DAY,
  };
  readonly stocks: Record<string, Stock> = {
    "2884": { name: "玉山金", reference: 38.2, up: 42, down: 34.4, lot: 1000 },
    "0050": { name: "元大台灣50", reference: 60, up: 66, down: 54, lot: 1000 },
    "009999": { name: "百股測試", reference: 20, up: 22, down: 18, lot: 100 },
  };
  /** Every code this emulator has answered with */
  readonly refused = new Set<ServerErrorCode>();
  orders: Order[] = [];
  private fills: { order: Order; quantity: number; price: number; at: number }[] = [];
  private tokens = new Map<string, number>();
  private nonces = new Set<string>();
  private calls = new Map<string, number[]>();
  private shutUntil = new Map<string, number>();
  private streams = new Set<(frame: string) => void>();
  private seq = 0;
  private marketToken = "";

  constructor(private o: EmulatorOptions) {}

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  private stamp(at = this.now()) {
    const iso = new Date(at + TAIPEI).toISOString();
    return { date: iso.slice(0, 10).replaceAll("-", ""), time: iso.slice(11, 23).replace(/[:.]/g, ""), clock: iso.slice(0, 23).replace("T", " "), minutes: Number(iso.slice(11, 13)) * 60 + Number(iso.slice(14, 16)) };
  }

  /** Stands in for the global fetch, for E.SUN's hosts and Fugle's. */
  readonly fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const req = input instanceof Request ? input : null;
    const url = new URL(req ? req.url : String(input));
    const headers = [...new Headers((init.headers ?? req?.headers) as HeadersInit | undefined)] as [string, string][];
    const body = init.body == null ? ((await req?.text()) ?? "") : typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body as Uint8Array);
    const a = await this.handle(init.method ?? req?.method ?? "GET", url, headers, body);
    return new Response(a.body, { status: a.status, headers: { "content-type": "application/json; charset=utf-8" } });
  };

  async handle(method: string, url: URL, headerList: [string, string][], body: string): Promise<Answer> {
    const headers = new Map(headerList.map(([k, v]) => [k.toLowerCase(), v]));
    try {
      const fugle = url.pathname.indexOf("/marketdata/v1.0/");
      if (fugle >= 0) return this.fugle(url.pathname.slice(fugle + "/marketdata/v1.0/".length), headers, body);
      const path = url.pathname.slice(url.pathname.indexOf("/api/v1") + "/api/v1".length);
      if (path === "/User/Login" && method === "POST") return this.login(headers, body);
      const route = this.routes[`${method} ${path}`];
      if (!route) throw new Bare(Object.keys(this.routes).some((r) => r.endsWith(` ${path}`)) ? 200 : 404);
      // The one read that answers anyone
      if (path !== "/util/machineTime") await this.authenticate(headers, path, body);
      return json(await route(url.searchParams, body));
    } catch (e) {
      if (e instanceof Bare) return { status: e.status, body: "" };
      if (e instanceof BusinessRefusal) return json({ error: BUSINESS_ERRORS[e.which].answer }, 400);
      if (!(e instanceof Refusal)) throw e;
      this.refused.add(e.code);
      const { message, status } = SERVER_ERRORS[e.code];
      return json({ error: { code: e.code, message } }, status);
    }
  }

  private routes: Record<string, (q: URLSearchParams, body: string) => unknown> = {
    "GET /inventory/inventories": () => (this.count("inventories"), this.scoped("C"), { data: { stksums: this.holdings() } }),
    "GET /inventory/transactions": (q) => (this.count("transactions"), this.scoped("C"), this.checkRange(q, "queryType", "AW00002"), { data: { matsums: this.transactions() } }),
    "GET /inventory/settlements": () => (this.count("settlements"), this.scoped("C"), { data: { settlements: this.settlements() } }),
    "GET /user/BankBalance": () => (this.count("balance"), this.scoped("C"), { data: { availableBalance: 500_000, exchangeBalance: 0, stockPreSaveAmount: 0, isLatestData: true, updatedAt: Math.floor(this.now() / 1000) } }),
    "GET /user/TradeStatus": () => ({ data: { dayTradeCode: "N", marginCode: "9", shortCode: "9", tradeLimit: 1_000_000, marginLimit: 0, shortLimit: 0 } }),
    "GET /user/KeyInfo": () => ({ data: { apiKey: this.o.apiKey, scope: this.conditions.scope, apiKeyName: "", apiKeyMemo: "", createdAt: { seconds: Math.floor(this.now() / 1000), nanos: 0 }, status: 1 } }),
    "GET /util/MarketTime": () => ({ data: { isTradingDay: this.conditions.tradingDay, lastTradingDay: this.stamp(this.now() - DAY).date, nextTradingDay: this.stamp(this.now() + DAY).date } }),
    "GET /util/machineTime": () => ({ data: { time: this.stamp().clock } }),
    "GET /trade/orderResult": () => (this.count("orders"), { data: { orderResults: this.orders.map((r) => this.row(r)) } }),
    "GET /trade/orderResultHistory": (q) => (this.count("orders"), this.checkRange(q, "market", "AW00003"), { data: { orderResultHistory: this.orders.filter((r) => r.number).map((r) => this.historyRow(r)) } }),
    "POST /RealtimeUsage/SdkToken": () => ({ provider: "esun", payload: btoa(`grant-${++this.seq}`) }),
    "POST /trade/order": (_, body) => this.place(body),
    "POST /trade/modifyVolume": (_, body) => this.modify(body, ["C", "D"]),
    "POST /trade/modifyPrice": (_, body) => this.modify(body, ["P"]),
  };

  // Requests

  private count(...names: (keyof typeof LIMITS)[]): void {
    const now = this.now();
    for (const name of names) {
      const { code, limit, windowMs } = LIMITS[name];
      const seen = (this.calls.get(name) ?? []).filter((t) => now - t < windowMs);
      if (now < (this.shutUntil.get(name) ?? 0)) throw new Refusal(code);
      if (seen.length >= limit) {
        // The daily limits open the next day; the others after a minute, or their own longer window
        this.shutUntil.set(name, windowMs === DAY ? Math.floor((now + TAIPEI) / DAY + 1) * DAY - TAIPEI : now + Math.max(MIN, windowMs - (now - seen[0]!)));
        this.calls.set(name, []);
        throw new Refusal(code);
      }
      this.calls.set(name, [...seen, now]);
    }
  }

  private checkCaller(): void {
    const n = (ip: string) => ip.split(".").reduce((a, b) => a * 256 + Number(b), 0);
    const inside = this.conditions.allowlist.some((entry) => {
      const [net, bits = "32"] = entry.split("/");
      const size = 2 ** (32 - Number(bits));
      return Math.floor(n(net!) / size) === Math.floor(n(this.conditions.callerIp) / size);
    });
    if (!inside) throw new Refusal("AGA0002");
  }

  private checkKey(key: string | undefined): void {
    if (key !== this.o.apiKey) throw new Refusal("AGA0006");
    if (this.conditions.keyDeleted) throw new Refusal("AGA0007");
  }

  private login(headers: Map<string, string>, body: string): Answer {
    const key = headers.get("key");
    if (!key && this.conditions.loginNeedsKey) throw new Refusal("AWA0001");
    let sent: { account?: unknown; password?: unknown };
    try {
      sent = JSON.parse(body) as typeof sent;
    } catch {
      throw new Refusal("AW00000");
    }
    if (key) this.checkKey(key);
    this.checkCaller();
    this.count("login", "loginDay");
    if (!this.conditions.loginAllowed) throw new Refusal("AGA0010");
    if (!this.conditions.accountTypeAllowed) throw new Refusal("AGA0011");
    if (this.conditions.keyOfOther || sent.account !== this.o.account) throw new Refusal("AGA0012");
    if (sent.password !== this.o.password) throw new Refusal("AGA0000");
    const token = `eyJhbGciOiJIUzI1NiJ9.${btoa(`{"n":${++this.seq}}`).replaceAll("=", "")}.emulated-signature`;
    this.tokens.set(token, this.now() + this.conditions.tokenLifeMs);
    const units = Object.fromEntries(Object.entries(this.stocks).filter(([, s]) => s.lot !== 1000).map(([k, s]) => [k, s.lot]));
    return json({ data: { token, ip: this.conditions.callerIp, nationalID: this.o.nationalID, volumeUnitNot1000Mapping: units, acct: this.o.acct } });
  }

  private async authenticate(headers: Map<string, string>, path: string, body: string): Promise<void> {
    const [key, signature, timestamp, nonce] = ["key", "signature", "timestamp", "nonce"].map((k) => headers.get(k));
    if (!key || !signature || !timestamp || !nonce) throw new Refusal("AGA0001");
    if (!/^\d{10}$/.test(timestamp)) throw new Refusal("AWA0005");
    if (!/^[A-Za-z0-9]{10}$/.test(nonce)) throw new Refusal("AWA0004");
    this.checkKey(key);
    if (Math.abs(Number(timestamp) - this.now() / 1000) > CLOCK_TOLERANCE_S) throw new Refusal("AGA0005");
    if (signature !== (await requestSignature(key, this.o.apiSecret, timestamp, nonce, path, body))) throw new Refusal("AGA0003");
    if (this.nonces.has(nonce)) throw new Refusal("AGA0004");
    this.nonces.add(nonce);
    const token = headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    if (!this.tokenLives(token)) throw new Bare(401);
    this.checkCaller();
    if (!this.conditions.apiAllowed) throw new Refusal("AGA0009");
  }

  private tokenLives(token: string): boolean {
    return (this.tokens.get(token) ?? 0) > this.now();
  }

  private scoped(needs: "T" | "C"): void {
    if (this.conditions.scope !== "A" && this.conditions.scope !== needs) throw new Refusal("AGA0008");
  }

  private checkRange(q: URLSearchParams, kind: "queryType" | "market", code: "AW00002" | "AW00003"): void {
    if (!/^[0-2]$/.test(q.get(kind) ?? "")) throw new Refusal("AW00000");
    if (kind === "queryType" && q.get(kind) === "2") return;
    const [from, to] = [Date.parse(q.get("queryStarted") ?? ""), Date.parse(q.get("queryEnded") ?? "")];
    if (Number.isNaN(from) || Number.isNaN(to)) throw new Refusal("AW00000");
    if (to < from || to - from > MAX_RANGE_DAYS * DAY) throw new Refusal(code);
  }

  // Orders

  /** The order text's 19 fields, after the checks on its signature. */
  private async signedText(body: string): Promise<string[]> {
    this.count("orderSecond", "orderDay");
    this.scoped("T");
    let sent: { plaintext?: unknown; signature?: unknown };
    try {
      sent = JSON.parse(body) as typeof sent;
    } catch {
      throw new Bare(200);
    }
    if (typeof sent.plaintext !== "string" || typeof sent.signature !== "string") throw new Bare(200);
    const f = sent.plaintext.split("_");
    if (f.length < 19 || !/^FA[A-Z]$/.test(f[0]!) || f[1] !== "S" || f[2] !== this.o.acct) throw new Refusal("AW00001");
    if (!(await verifyOrder(sent.plaintext, sent.signature, this.o.certificate, this.now()))) throw new Refusal("AG00001");
    if (this.conditions.suspended) throw new Refusal("AG00004");
    return f;
  }

  private checkPrice(stock: Stock, symbol: string, price: number): void {
    const cents = Math.round(price * 100);
    if (Math.abs(cents - price * 100) > 1e-6 || cents % tickCents(price, symbol) !== 0) throw new Refusal("LOT0513");
    if (price > stock.up || price < stock.down) throw new Refusal("AG00000");
  }

  private async place(body: string): Promise<unknown> {
    const f = await this.signedText(body);
    const [action, apCode, trade, side, symbol, quantity, , priceFlag, priceText, , bsFlag] = f.slice(5) as string[];
    const stock = this.stocks[symbol!];
    const allowed = action === "N" && /^[1-5]$/.test(apCode!) && /^[034A]$/.test(trade!) && /^[BS]$/.test(side!) && /^[0-4]$/.test(priceFlag!) && /^[RIF]$/.test(bsFlag!) && /^\d+$/.test(quantity!);
    const most = inLots(apCode!) ? 499 : apCode === "4" ? 499_000 : 999;
    const needsPrice = priceFlag === "0" && apCode !== "2";
    if (!allowed || Number(quantity) > most || (needsPrice ? !/^\d+(\.\d+)?$/.test(priceText!) : priceText !== "")) throw new Refusal("AG00000");
    if (!stock) throw new BusinessRefusal("unknown stock");
    if (Number(quantity) === 0) throw new BusinessRefusal("no quantity");
    const { date, time, minutes } = this.stamp();
    const [opens, closes] = SESSION_MINUTES[apCode!]!;
    if (this.conditions.tradingDay && minutes >= closes && apCode !== "1") throw new BusinessRefusal("session closed");
    const today = this.conditions.tradingDay && minutes >= opens && minutes < closes;
    // A pre-order's price isn't looked at
    if (needsPrice && today) this.checkPrice(stock, symbol!, Number(priceText));
    const n = ++this.seq;
    const order: Order = {
      number: today ? `A${String(n).padStart(4, "0")}` : "",
      preNumber: today ? "" : `P${String(n).padStart(7, "0")}`,
      status: today ? "2" : "1",
      workDate: today ? date : this.stamp(this.now() + DAY).date,
      date,
      time,
      stock: symbol!,
      side: side!,
      apCode: apCode!,
      priceFlag: priceFlag!,
      trade: trade!,
      price: needsPrice ? Number(priceText) : priceFlag === "2" ? stock.down : priceFlag === "3" ? stock.up : stock.reference,
      bsFlag: bsFlag!,
      ordered: Number(quantity),
      filled: 0,
      cancelled: 0,
      paid: 0,
    };
    this.orders.push(order);
    this.acknowledge(order, "O", 0);
    if (today && apCode === "4" && this.conditions.emergingFills) this.fill(order.number, order.ordered);
    return { data: { ordDate: date, ordTime: time, ordType: order.status, ordno: order.number || order.preNumber, retcode: "000000", retmsg: "", workDate: order.workDate } };
  }

  private open(o: Order): number {
    return o.ordered - o.filled - o.cancelled;
  }

  private async modify(body: string, actions: string[]): Promise<unknown> {
    const f = await this.signedText(body);
    const [action, , , , symbol, , cancel, priceFlag, , newPrice, , number] = f.slice(5) as string[];
    if (!actions.includes(action!)) throw new Refusal("AG00000");
    const order = this.orders.find((o) => (o.number || o.preNumber) === number && o.stock === symbol);
    if (!order || !number) throw new Refusal("AG00003");
    if (order.status === "1" && action !== "D") throw new Refusal("AG00006");
    if (this.open(order) <= 0) throw new Refusal("AG00005");
    const before = this.open(order);
    if (action === "D") order.cancelled += before;
    else if (action === "C") {
      if (!/^[1-9]\d*$/.test(cancel!) || Number(cancel) > before) throw new Refusal("AG00003");
      order.cancelled += Number(cancel);
    } else {
      if (order.bsFlag !== "R" || order.priceFlag !== "0" || priceFlag !== "0") throw new Refusal("AG00003");
      this.checkPrice(this.stocks[order.stock]!, order.stock, Number(newPrice));
      order.price = Number(newPrice);
    }
    this.acknowledge(order, action === "D" ? "C" : action!, before);
    const { date, time } = this.stamp();
    return { data: { ordDate: date, ordTime: time, retcode: "000000", retmsg: "" } };
  }

  /** Pre-orders become today's orders, as at the open. */
  startSession(): void {
    for (const o of this.orders) {
      if (o.status !== "1" || this.open(o) === 0) continue;
      o.status = "2";
      o.number = `A${String(++this.seq).padStart(4, "0")}`;
      this.acknowledge(o, "O", 0);
    }
  }

  /** An exchange fill; quantity in the order's unit. */
  fill(number: string, quantity: number, price?: number): void {
    const order = this.orders.find((o) => o.number === number);
    if (!order || order.status !== "2" || quantity > this.open(order)) throw new Error(`Can't fill ${quantity} of ${number}`);
    const at = price ?? order.price;
    order.filled += quantity;
    order.paid += quantity * at;
    this.fills.push({ order, quantity: quantity * this.shares(order), price: at, at: this.now() });
    this.push({ Kind: "MAT", OrdNo: number, StkNo: order.stock, ApCode: order.apCode, BuySell: order.side, Trade: order.trade, MatTime: this.stamp().time, MatPrice: decimal(at), MatQty: String(quantity), PayPrice: String(Math.round(quantity * this.shares(order) * at)), MktSeqNum: this.serial() });
  }

  private serial(): string {
    return String(++this.seq).padStart(8, "0");
  }

  /** An emerging-board order's quantity comes back as 0 */
  private orderedAsTold(o: Order): string {
    return o.apCode === "4" ? "0" : String(o.ordered);
  }

  private priceAsTold(o: Order): string {
    return decimal(o.priceFlag === "0" ? o.price : 0);
  }

  private shares(o: Order): number {
    return inLots(o.apCode) ? this.stocks[o.stock]!.lot : 1;
  }

  // Answers

  private row(o: Order) {
    return {
      market: o.apCode === "4" ? "" : "T",
      workdate: o.workDate,
      orddate: o.date,
      ordtime: o.time,
      syscode: "FA",
      ordstatus: o.status,
      ordno: o.number,
      preordno: o.preNumber,
      stockno: o.stock,
      buysell: o.side,
      apcode: o.apCode,
      priceflag: o.priceFlag,
      trade: o.trade,
      odprice: this.priceAsTold(o),
      orgqty: this.orderedAsTold(o),
      matqty: String(o.filled),
      celqty: String(o.cancelled),
      celable: this.open(o) > 0 ? "1" : "2",
      errcode: "00000000",
      errmsg: "",
      avgPrice: o.filled ? decimal(Number((o.paid / o.filled).toFixed(4))) : "0",
      chgtime: o.time,
      chgdate: o.date,
      bsFlag: o.bsFlag,
      memo: "",
    };
  }

  private historyRow(o: Order) {
    const r = this.row(o);
    return { ackDate: r.workdate, ordDate: r.orddate, ordTime: r.ordtime, etype: inLots(o.apCode) ? "0" : "2", ordNo: r.ordno, stockNo: r.stockno, market: "1", buysell: r.buysell, trade: r.trade, odPrice: r.odprice, orgQty: r.orgqty, matQty: r.matqty, celQty: r.celqty, delStatus: r.celable, avgPrice: r.avgPrice, bsFlag: r.bsFlag, priceNew: "0", memo: "" };
  }

  private transactions() {
    return this.fills.map(({ order, quantity, price, at }) => {
      const value = Math.round(quantity * price);
      const fee = Math.max(20, Math.floor(value * 0.001425));
      const day = { tDate: this.stamp(at).date, cDate: this.stamp(at + 2 * DAY).date };
      const paid = String(order.side === "B" ? -(value + fee) : value - fee);
      const shared = { bs: order.side, ...day, make: "0", makePer: "0", priceQty: String(value), qty: String(quantity), stkNa: this.stocks[order.stock]!.name, stkNo: order.stock, trade: order.trade };
      return { ...shared, cost: paid, priceAvg: price.toFixed(2), recv: "0", stype: "H", matdats: [{ ...shared, dbFee: "0", fee: String(fee), orderNo: order.number, payn: paid, price: price.toFixed(2), sType: "H", tax: "0", taxg: "0", memo: "" }] };
    });
  }

  private settlements() {
    return this.transactions().map((t) => ({ cdate: t.cDate, date: t.tDate, price: t.cost }));
  }

  private holdings() {
    const held = new Map<string, { quantity: number; cost: number }>();
    for (const { order, quantity, price } of this.fills) {
      const h = held.get(order.stock) ?? { quantity: 0, cost: 0 };
      const sign = order.side === "B" ? 1 : -1;
      held.set(order.stock, { quantity: h.quantity + sign * quantity, cost: h.cost + sign * quantity * price });
    }
    return [...held].filter(([, h]) => h.quantity > 0).map(([symbol, h]) => {
      const { name, reference } = this.stocks[symbol]!;
      const [value, cost] = [Math.round(h.quantity * reference), Math.round(h.cost)];
      return { costQty: String(h.quantity), costSum: String(-cost), makeAPer: (((value - cost) / cost) * 100).toFixed(2), makeASum: String(value - cost), priceAvg: (h.cost / h.quantity).toFixed(2), priceEvn: (h.cost / h.quantity).toFixed(2), priceMkt: reference.toFixed(2), priceNow: reference.toFixed(2), priceQtySum: String(cost), qtyB: String(h.quantity), qtyBm: String(h.quantity), qtyC: "0", qtyL: "0", qtyS: "0", qtySm: "0", recVaSum: String(value), stkNa: name, stkNo: symbol, stype: "H", trade: "0", valueMkt: String(value), valueNow: String(value), stkdats: [] };
    });
  }

  // The order stream

  /** Connects a listener as E.SUN's WebSocket would, or null when the token is refused. */
  connect(url: string, listener: (frame: string) => void): (() => void) | null {
    if (!this.tokenLives(new URL(url).searchParams.get("token") ?? "")) return null;
    this.streams.add(listener);
    listener(this.frame(crypto.randomUUID(), 2));
    return () => this.streams.delete(listener);
  }

  private frame(value: string, messageType = 0): string {
    return JSON.stringify({ $type: "WebSocketManager.Common.Message", messageType, data: { $type: "System.String", $value: value } });
  }

  private push(value: Record<string, string | null>): void {
    for (const listener of this.streams) listener(this.frame(JSON.stringify(value)));
  }

  private acknowledge(o: Order, act: string, before: number): void {
    const { date, time } = this.stamp();
    const emerging = o.apCode === "4";
    const preOrder = o.status === "1";
    const left = preOrder ? 0 : emerging ? Math.ceil(this.open(o) / this.stocks[o.stock]!.lot) : this.open(o);
    this.push({ Kind: "ACK", WorkDate: o.workDate, RetDate: date, RetTime: time, OrgRequestNo: this.serial(), RequestNo: this.serial(), OrdType: o.status, OrdNo: o.number || o.preNumber, OrgPreOrdNo: preOrder ? "" : o.preNumber, StkNo: o.stock, ApCode: o.apCode, BuySell: o.side, Trade: o.trade, PriceFlag: o.priceFlag, OdPrice: this.priceAsTold(o), OrgQty: this.orderedAsTold(o), MatQty: String(o.filled), CelQty: String(o.cancelled), CelType: this.open(o) > 0 ? "1" : "2", ErrCode: preOrder ? "" : "00000000", ErrMsg: preOrder ? null : "", Act: act, BfQty: String(before), AfQty: String(left), BsFlag: emerging ? null : o.bsFlag });
  }

  // Fugle, as far as E.SUN's token exchange and an order's price check need it

  private fugle(path: string, headers: Map<string, string>, body: string): Answer {
    if (path === "auth/sdk-token") {
      const grant = JSON.parse(body) as { provider?: unknown; payload?: unknown };
      if (grant.provider !== "esun" || typeof grant.payload !== "string") throw new Bare(401);
      this.marketToken = `emulated-market-token-${++this.seq}`;
      return json({ token: this.marketToken, expiresAt: new Date(this.now() + DAY).toISOString() }, 201);
    }
    if (!this.marketToken || headers.get("x-sdk-token") !== this.marketToken) return json({ statusCode: 401, message: "Unauthorized" }, 401);
    const [, kind, symbol] = /^stock\/intraday\/(ticker|quote)\/(\w+)$/.exec(path) ?? [];
    const stock = this.stocks[symbol ?? ""];
    if (!stock) return json({ statusCode: 404, message: "Resource Not Found" }, 404);
    const about = { date: this.stamp().clock.slice(0, 10), type: "EQUITY", exchange: "TWSE", market: "TSE", symbol, name: stock.name, referencePrice: stock.reference, previousClose: stock.reference };
    if (kind === "ticker") return json({ ...about, limitUpPrice: stock.up, limitDownPrice: stock.down, canDayTrade: true, canBuyDayTrade: true, isAttention: false, isDisposition: false, matchingInterval: 0, securityStatus: "NORMAL", boardLot: stock.lot, tradingCurrency: "TWD" });
    return json({ ...about, openPrice: stock.reference, highPrice: stock.reference, lowPrice: stock.reference, closePrice: stock.reference, avgPrice: stock.reference, change: 0, changePercent: 0, amplitude: 0, lastPrice: stock.reference, lastSize: 1, bids: [], asks: [], total: { tradeValue: 0, tradeVolume: 0, transaction: 0, time: this.now() * 1000 }, isClose: false, serial: 1, lastUpdated: this.now() * 1000 });
  }
}

/** Whether `signature` is the account certificate's CMS signature over exactly this text. */
async function verifyOrder(plaintext: string, signature: string, certificate: Uint8Array, now: number): Promise<boolean> {
  try {
    const der = Uint8Array.from(atob(signature), (c) => c.charCodeAt(0));
    const child = (b: Uint8Array, ...path: number[]) => {
      let t = readTlv(b, 0);
      for (const i of path) t = children(b, t)[i]!;
      return t;
    };
    const body = (b: Uint8Array, ...path: number[]) => {
      const t = child(b, ...path);
      return b.subarray(t.start + t.headerLen, t.end);
    };
    const signed = [1, 0];
    const content = body(der, ...signed, 2, 1, 0);
    const text = new TextDecoder("utf-16le").decode(content);
    const holds = raw(der, child(der, ...signed, 3));
    const onFile = explicit0(certificate);
    if (text !== plaintext || holds.length !== onFile.length || !holds.every((b, i) => b === onFile[i])) return false;
    // tbsCertificate: [0] version, serial, algorithm, issuer, validity, subject, public key
    const until = new TextDecoder().decode(body(certificate, 0, 4, 1));
    const [, yy, rest] = /^(\d{2}|\d{4})(\d{10})Z$/.exec(until)!;
    const year = yy!.length === 4 ? yy! : `20${yy}`;
    if (Date.parse(`${year}-${rest!.slice(0, 2)}-${rest!.slice(2, 4)}T${rest!.slice(4, 6)}:${rest!.slice(6, 8)}:${rest!.slice(8)}Z`) < now) return false;
    const key = await crypto.subtle.importKey("spki", raw(certificate, child(certificate, 0, 6)), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-1" }, false, ["verify"]);
    return await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, body(der, ...signed, 4, 0, 4), content);
  } catch {
    return false;
  }
}
