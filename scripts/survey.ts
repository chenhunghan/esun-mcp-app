/**
 * Asks E.SUN's simulation system how it answers each case the emulator has to
 * imitate: refused headers and signatures, every kind of order, changes and
 * cancels, date limits, and the order stream. The report holds codes, shapes
 * and the enum fields of the orders it placed, never account data. Simulation
 * keys only. It leaves out what could lock or suspend an account: wrong
 * passwords, other accounts, and going over the rate limits.
 *
 *   npm run survey -- --ini <config.simulation.ini> --p12 <cert.p12> [--keep-one] [--out <report.json>]
 *
 * `--keep-one`, outside trading hours, leaves one pre-order standing: the next
 * run, in trading hours, then records what became of it.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { decodePkcs12 } from "../src/esun/pkcs12.js";
import { tickCents } from "../src/esun/rules.js";
import { cancelPlaintext, changePricePlaintext, importSigningKey, makeNonce, newOrderPlaintext, orderTime, requestSignature, signPlaintext, type OrderSender } from "../src/esun/sign.js";
import type { OrderObject, OrderRef } from "../src/esun/types.js";
import { checkEnvironment, patternOf, Prompter, redact, scrubText, TEST_BASE_ENV, testOverride, type Shape } from "./probe.js";

export interface Observation {
  id: string;
  status: number | null;
  code?: string;
  message?: string;
  shape?: Shape;
  facts?: Record<string, string>;
}

export interface SurveyReport {
  survey: 1;
  takenAt: string;
  /** Orders placed now are today's orders in trading hours, pre-orders outside them */
  taiwanTime: string;
  observations: Observation[];
  /** The rows of today's orders this run placed, by the observation that placed them */
  orders: Record<string, Record<string, string>>;
  stream: { after: string; facts: Record<string, string>; shape: Shape }[];
  streamClosed?: string;
  fatal?: string;
}

export interface SurveyOptions {
  /** E.SUN's API base, …/api/v1 */
  entry: string;
  /** Fugle's market-data base, …/marketdata */
  fugleBase: string;
  apiKey: string;
  apiSecret: string;
  account: string;
  password: string;
  certificate: Uint8Array;
  signingKey: CryptoKey;
  /** Leaves one pre-order for the next run to find */
  keepOne?: boolean;
  /** 0 in tests: no waiting for rate limits */
  pace: number;
  log: (line: string) => void;
  secrets: string[];
  fetch?: typeof fetch;
  webSocket?: (url: string) => WebSocket;
}

type Fields = Record<string, unknown>;
interface Answer {
  status: number | null;
  json: Fields | null;
  /** What came instead of JSON */
  other?: string;
}
interface Call {
  method?: "GET" | "POST";
  path: string;
  body?: string;
  token?: string;
  secret?: string;
  /** Changes the headers after signing; undefined removes one */
  headers?: Record<string, string | undefined>;
  /** Seconds added to the clock before signing */
  skew?: number;
  timestamp?: string;
  nonce?: string;
}

const SYMBOL = "2884";
/** Fields whose values are E.SUN's own codes or this run's made-up order, so their values are kept */
const ORDER_FACTS = ["market", "syscode", "ordstatus", "stockno", "buysell", "apcode", "priceflag", "trade", "odprice", "orgqty", "matqty", "celqty", "celable", "errcode", "errmsg", "avgPrice", "bsFlag", "memo"];
const STREAM_FACTS = ["Kind", "OrdType", "StkNo", "ApCode", "BuySell", "Trade", "PriceFlag", "OdPrice", "OrgQty", "MatQty", "CelQty", "CelType", "ErrCode", "ErrMsg", "Act", "BfQty", "AfQty", "BsFlag", "MatPrice", "PayPrice"];
/** Milliseconds between two calls of a group; E.SUN allows 12 a minute for orders and for fills */
const GAP: Record<string, number> = { orders: 5_200, transactions: 5_200, login: 7_000, write: 350, other: 150 };

/** E.SUN's own codes are short digits, which clean() would hide */
const codeOf = (code: string, clean: (s: string) => string) => (/^\d{1,8}$/.test(code) && clean(code) !== "[redacted]" ? code : clean(code));
const text = (v: unknown) => (typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : "");
const fieldsOf = (v: unknown): Fields => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Fields) : {});

export async function runSurvey(o: SurveyOptions): Promise<SurveyReport> {
  const started = Date.now();
  const report: SurveyReport = { survey: 1, takenAt: new Date(started).toISOString(), taiwanTime: orderTime(started).slice(8, 12), observations: [], orders: {}, stream: [] };
  const http = o.fetch ?? fetch;
  const last = new Map<string, number>();
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const clean = (s: string) => scrubText(s, o.secrets);
  let current = "";

  const pace = async (group: string) => {
    const wait = (last.get(group) ?? 0) + GAP[group]! * o.pace - Date.now();
    if (wait > 0) await sleep(wait);
    last.set(group, Date.now());
  };
  const groupOf = (c: Call) => (c.method === "POST" ? "write" : c.path.startsWith("/trade/") ? "orders" : c.path.startsWith("/inventory/transactions") ? "transactions" : "other");

  let token = "";
  let sender: OrderSender = { acct: "", ip: "" };
  const send = async (c: Call): Promise<Answer> => {
    await pace(groupOf(c));
    const method = c.method ?? "GET";
    const body = c.body ?? "";
    const timestamp = c.timestamp ?? String(Math.floor(Date.now() / 1000) + (c.skew ?? 0));
    const nonce = c.nonce ?? makeNonce();
    const headers: Record<string, string | undefined> = {
      ...(method === "POST" && { content_type: "application/json" }),
      key: o.apiKey,
      signature: await requestSignature(c.headers?.key ?? o.apiKey, c.secret ?? o.apiSecret, timestamp, nonce, c.path.split("?")[0]!, body),
      timestamp,
      nonce,
      vendor: "FG",
      platform: "javascript",
      sdk_type: "trade",
      sdktype: "trade",
      sdk_version: "2.2.0",
      sdkversion: "2.2.0",
      authorization: `Bearer ${c.token ?? token}`,
      ...c.headers,
    };
    const sent = Object.entries(headers).filter((h): h is [string, string] => h[1] !== undefined);
    try {
      const res = await http(`${o.entry}${c.path}`, { method, headers: sent, body: method === "POST" ? new TextEncoder().encode(body) : null, redirect: "manual", signal: AbortSignal.timeout(20_000) });
      const raw = await res.text();
      try {
        return { status: res.status, json: fieldsOf(JSON.parse(raw)) };
      } catch {
        return { status: res.status, json: null, other: raw ? (/<html|<!doctype/i.test(raw) ? "HTML" : patternOf(raw)) : "empty" };
      }
    } catch {
      return { status: null, json: null };
    }
  };

  const note = (id: string, a: Answer, facts?: Record<string, string>): Observation => {
    const error = fieldsOf(a.json?.error);
    const data = fieldsOf(a.json?.data);
    const code = text(error.code) || text(data.retcode);
    const message = text(error.message) || text(data.retmsg);
    const obs: Observation = { id, status: a.status, ...(code && { code: codeOf(code, clean) }), ...(message && { message: clean(message) }), shape: a.json ? redact(a.json, o.secrets) : `not JSON${a.other ? `: ${a.other}` : ""}`, ...(facts && { facts }) };
    report.observations.push(obs);
    o.log(`  ${id.padEnd(38)} ${obs.status ?? "no answer"} ${obs.code ?? ""} ${obs.message ?? ""}`);
    return obs;
  };
  const observe = async (id: string, c: Call) => {
    current = id;
    const a = await send(c);
    note(id, a);
    return a;
  };

  const login = async (id: string, headers: Call["headers"] = {}): Promise<Fields> => {
    current = id;
    await pace("login");
    const base = { "content-type": "application/json", key: o.apiKey, vendor: "FG", platform: "javascript", sdk_type: "trade", sdktype: "trade", sdk_version: "2.2.0", sdkversion: "2.2.0", ...headers };
    const res = await http(`${o.entry}/User/Login`, {
      method: "POST",
      headers: Object.entries(base).filter((h): h is [string, string] => h[1] !== undefined),
      body: new TextEncoder().encode(JSON.stringify({ account: o.account, password: o.password })),
      signal: AbortSignal.timeout(20_000),
    });
    const json = fieldsOf(await res.json().catch(() => null));
    const d = fieldsOf(json.data);
    o.secrets.push(...[d.token, d.ip, d.nationalID, d.acct].map(text).filter(Boolean));
    note(id, { status: res.status, json });
    return d;
  };

  // One order: the text E.SUN reads, signed, with anything in it replaceable
  interface Variant {
    order?: Partial<OrderObject>;
    from?: Partial<OrderSender>;
    time?: string;
    memo?: string;
    /** Signs this text instead of the one sent */
    signs?: string;
    signature?: string;
    text?: (plaintext: string) => string;
  }
  let price = 0;
  const placedAt = new Map<string, { number: string; time: string }>();
  const orderBody = async (v: Variant) => {
    const order: OrderObject = { stockNo: SYMBOL, buySell: "B", price: String(price), quantity: "1", apCode: "1", priceFlag: "0", bsFlag: "R", trade: "0", ...v.order };
    const base = newOrderPlaintext(order, v.time ?? orderTime(Date.now()), { ...sender, ...v.from });
    const plaintext = v.text?.(base) ?? base;
    return JSON.stringify({ memo: v.memo ?? "", plaintext, signature: v.signature ?? (await signPlaintext(v.signs ?? plaintext, o.signingKey, o.certificate)) });
  };
  const place = async (id: string, v: Variant = {}, body?: string, call: Partial<Call> = {}) => {
    current = id;
    const a = await send({ method: "POST", path: "/trade/order", body: body ?? (await orderBody(v)), ...call });
    const d = fieldsOf(a.json?.data);
    const number = text(d.ordno);
    if (number) o.secrets.push(number);
    note(id, a, a.json?.data ? { ordType: text(d.ordType), ordno: patternOf(number) } : undefined);
    if (a.status === 200 && /^0+$/.test(text(d.retcode))) placedAt.set(id, { number, time: text(d.ordTime) });
  };

  const today = async (): Promise<Fields[]> => {
    const a = await send({ path: "/trade/orderResult" });
    const rows = fieldsOf(a.json?.data).orderResults;
    return Array.isArray(rows) ? rows.map(fieldsOf) : [];
  };
  const rowOf = (rows: Fields[], id: string): Fields | undefined => {
    const p = placedAt.get(id);
    if (!p) return undefined;
    return rows.find((r) => (p.number ? r.ordno === p.number || r.preordno === p.number : p.time !== "" && r.ordtime === p.time));
  };
  /** Dates only as before, on or after today */
  const dayOf = (v: unknown) => {
    const now = orderTime(Date.now()).slice(0, 8);
    const day = text(v);
    return !/^\d{8}$/.test(day) ? patternOf(day) : day < now ? "earlier" : day > now ? "later" : "today";
  };
  const rowFacts = (r: Fields) => ({ ...Object.fromEntries(ORDER_FACTS.map((k) => [k, k === "errcode" ? codeOf(text(r[k]), clean) : clean(text(r[k]))])), ordno: patternOf(text(r.ordno)), preordno: patternOf(text(r.preordno)), orddate: dayOf(r.orddate), workdate: dayOf(r.workdate) });
  const refOf = (r: Fields): OrderRef =>
    ({
      workDate: text(r.workdate),
      ordStatus: text(r.ordstatus),
      apCode: text(r.apcode),
      trade: text(r.trade),
      buySell: text(r.buysell),
      stockNo: text(r.stockno),
      orgQty: text(r.orgqty),
      priceFlag: text(r.priceflag),
      odPrice: String(Number(r.odprice)),
      bsFlag: text(r.bsFlag),
      ordNo: text(r.ordno) || text(r.preordno),
    }) as OrderRef;
  const modify = async (id: string, kind: "modifyVolume" | "modifyPrice", plaintext: string) => {
    current = id;
    const a = await send({ method: "POST", path: `/trade/${kind}`, body: JSON.stringify({ plaintext, signature: await signPlaintext(plaintext, o.signingKey, o.certificate) }) });
    note(id, a);
  };
  const cancel = (id: string, ref: OrderRef, quantity = 0) => modify(id, "modifyVolume", cancelPlaintext(ref, quantity, orderTime(Date.now()), sender));
  const reprice = (id: string, ref: OrderRef, to: number) => modify(id, "modifyPrice", changePricePlaintext(ref, { price: to }, orderTime(Date.now()), sender));
  const changed = async (id: string, of: string): Promise<Fields | undefined> => {
    const r = rowOf(await today(), of);
    report.orders[id] = r ? rowFacts(r) : { missing: "true" };
    return r;
  };

  let socket: WebSocket | null = null;
  const listen = async (t: string) => {
    const ws = (o.webSocket ?? ((u) => new WebSocket(u)))(`${o.entry.replace(/^http/, "ws")}/ws?token=${encodeURIComponent(t)}`);
    ws.addEventListener("message", (e) => {
      const frame = (() => {
        try {
          return fieldsOf(JSON.parse(String(e.data)));
        } catch {
          return {};
        }
      })();
      const data = fieldsOf(frame.data);
      let value: Fields = {};
      try {
        value = fieldsOf(JSON.parse(text(data.$value)));
      } catch {
        // the greeting's value isn't JSON
      }
      const typeName = (v: unknown) => (/^[A-Za-z][\w.`, +[\]=]*$/.test(text(v)) && !o.secrets.some((s) => s && text(v).includes(s)) ? text(v) : patternOf(text(v)));
      report.stream.push({
        after: current,
        facts: { $type: typeName(frame.$type), messageType: text(frame.messageType), data$type: typeName(data.$type), ...Object.fromEntries(STREAM_FACTS.filter((k) => k in value).map((k) => [k, k === "ErrCode" ? codeOf(text(value[k]), clean) : clean(text(value[k]))])) },
        shape: Object.keys(value).length ? redact(value, o.secrets) : redact(frame, o.secrets),
      });
    });
    ws.addEventListener("close", (e) => (report.streamClosed = `${(e as CloseEvent).code}`));
    await new Promise<void>((done) => {
      ws.addEventListener("open", () => done());
      ws.addEventListener("error", () => done());
      setTimeout(done, 10_000 * Math.max(o.pace, 0.02));
    });
    return ws;
  };

  const steps = async () => {
    o.log("Logging in");
    await login("login without a key", { key: undefined });
    const d = await login("login");
    token = text(d.token);
    sender = { acct: text(d.acct), ip: text(d.ip) };
    if (!token) throw new Error("the login was refused");

    o.log("Prices");
    const grant = await send({ method: "POST", path: "/RealtimeUsage/SdkToken", body: "{}", headers: { sdk_type: "marketdata", sdktype: "marketdata" } });
    o.secrets.push(...[grant.json?.provider, grant.json?.payload].map(text).filter((s) => s.length > 3));
    note("market-data grant", grant);
    const fugle = async (path: string, init?: RequestInit) => fieldsOf(await (await http(`${o.fugleBase}/v1.0/${path}`, init)).json().catch(() => null));
    const md = text((await fugle("auth/sdk-token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: grant.json?.provider, payload: grant.json?.payload }) })).token);
    if (md) o.secrets.push(md);
    const ticker = await fugle(`stock/intraday/ticker/${SYMBOL}`, { headers: { "X-SDK-TOKEN": md } });
    const [up, down] = [Number(ticker.limitUpPrice), Number(ticker.limitDownPrice)];
    if (!(up > down && down > 0)) throw new Error("today's price limits aren't available");
    const middle = (up + down * 2) / 3;
    const tick = tickCents(middle, SYMBOL) / 100;
    const at = (p: number) => Number((Math.round(p / tick) * tick).toFixed(2));
    price = at(middle);

    // The newest come first, so one left standing is found by not being cancelled
    const earlier = (await today()).sort((a, b) => Number(text(a.celqty) !== "0") - Number(text(b.celqty) !== "0"));
    for (const [i, r] of earlier.slice(0, 5).entries()) report.orders[`from before ${i + 1}`] = rowFacts(r);

    o.log("Requests");
    const madeUp = "eyJhbGciOiJIUzI1NiJ9.e30.AAAA";
    const nothing = Object.fromEntries(["key", "signature", "timestamp", "nonce", "authorization"].map((h) => [h, undefined]));
    await observe("signed read", { path: "/util/machineTime" });
    await observe("machineTime from a stranger", { path: "/util/machineTime", headers: nothing });
    // machineTime answers anyone, so these ask for the account's trade status
    const ping = { path: "/user/TradeStatus" };
    await observe("status", ping);
    await observe("status from a stranger", { ...ping, headers: nothing });
    for (const h of ["key", "signature", "timestamp", "nonce", "authorization", "vendor", "platform"]) await observe(`status without ${h}`, { ...ping, headers: { [h]: undefined } });
    await observe("status without sdk type", { ...ping, headers: { sdk_type: undefined, sdktype: undefined } });
    await observe("status without sdk version", { ...ping, headers: { sdk_version: undefined, sdkversion: undefined } });
    await observe("status with an old sdk version", { ...ping, headers: { sdk_version: "1.0.0", sdkversion: "1.0.0" } });
    await observe("status with a wrong secret", { ...ping, secret: "0".repeat(o.apiSecret.length) });
    await observe("status with an unknown key", { ...ping, headers: { key: "0".repeat(16) } });
    for (const s of [-3600, -270, -30, -20, -10, -5, 5, 10, 20, 30, 270, 3600]) await observe(`status, clock ${s > 0 ? "+" : ""}${s} s`, { ...ping, skew: s });
    await observe("status, timestamp not a number", { ...ping, timestamp: "now" });
    await observe("status, timestamp in milliseconds", { ...ping, timestamp: String(Date.now()) });
    const nonce = makeNonce();
    await observe("status, nonce first use", { ...ping, nonce });
    await observe("status, nonce used again", { ...ping, nonce });
    await observe("status, nonce of 1 character", { ...ping, nonce: "a" });
    await observe("status, nonce of 64 characters", { ...ping, nonce: "a".repeat(64) });
    await observe("status with a made-up token", { ...ping, token: madeUp });
    await observe("unknown path", { path: "/util/nothingHere" });
    await observe("POST to a read", { method: "POST", path: "/util/machineTime", body: "{}" });
    await observe("order body isn't JSON", { method: "POST", path: "/trade/order", body: "x" });
    await observe("order body is empty JSON", { method: "POST", path: "/trade/order", body: "{}" });

    const day = (back: number) => new Date(Date.now() + 8 * 3_600_000 - back * 86_400_000).toISOString().slice(0, 10);
    const history = (from: string, to: string, market = "0") => ({ path: `/trade/orderResultHistory?market=${market}&queryStarted=${from}&queryEnded=${to}` });
    const fills = (q: string) => ({ path: `/inventory/transactions?${q}` });
    // Two rate-limit groups, taken together so neither waits for the other
    const reads = async (list: [string, Call][]) => {
      for (const [id, c] of list) note(id, await send(c));
    };
    o.log("Dates");
    await Promise.all([
      reads([
        ["history 180 days", history(day(180), day(0))],
        ["history 200 days", history(day(200), day(0))],
        ["history backwards", history(day(0), day(5))],
        ["history bad date", history("2026-13-45", day(0))],
        ["history unknown market", history(day(5), day(0), "9")],
      ]),
      reads([
        ["fills 180 days", fills(`queryType=0&queryStarted=${day(180)}&queryEnded=${day(0)}`)],
        ["fills 200 days", fills(`queryType=0&queryStarted=${day(200)}&queryEnded=${day(0)}`)],
        ["fills backwards", fills(`queryType=0&queryStarted=${day(0)}&queryEnded=${day(5)}`)],
        ["fills bad date", fills("queryType=0&queryStarted=2026-13-45&queryEnded=2026-13-46")],
        ["fills unknown type", fills("queryType=9")],
      ]),
    ]);

    o.log("Orders (simulated, 2884)");
    socket = await listen(token);
    await place("buy at a limit price");
    await place("order from a stranger", {}, undefined, { headers: nothing });
    await place("order with a wrong secret", {}, undefined, { secret: "0".repeat(o.apiSecret.length) });
    await place("order with a made-up token", {}, undefined, { token: madeUp });
    await place("order, clock -3600 s", {}, undefined, { skew: -3600 });
    const orderNonce = makeNonce();
    await place("order, nonce first use", {}, undefined, { nonce: orderNonce });
    await place("order, nonce used again", {}, undefined, { nonce: orderNonce });
    await place("price written with two decimals", { order: { price: price.toFixed(2) } });
    await place("with a memo", { memo: "survey" });
    for (const [name, flag] of [["flat", "1"], ["limit down", "2"], ["limit up", "3"], ["market", "4"]] as const) await place(`${name} price`, { order: { priceFlag: flag, price: "" } });
    await place("limit flag without a price", { order: { price: "" } });
    await place("limit-up flag with a price", { order: { priceFlag: "3" } });
    await place("IOC", { order: { bsFlag: "I" } });
    await place("FOK", { order: { bsFlag: "F" } });
    await place("intraday odd lot", { order: { apCode: "5", quantity: "100" } });
    await place("after-hours odd lot", { order: { apCode: "3", quantity: "100" } });
    await place("after-hours fixed price", { order: { apCode: "2", price: "" } });
    await place("emerging board, listed stock", { order: { apCode: "4", quantity: "1000" } });
    await place("sell without holding", { order: { buySell: "S" } });
    await place("margin buy", { order: { trade: "3" } });
    await place("short sell", { order: { trade: "4", buySell: "S" } });
    await place("day-trade sell", { order: { trade: "A", buySell: "S" } });
    await place("off the price ladder", { order: { price: (price + 0.01).toFixed(2) } });
    await place("above limit up", { order: { price: String(at(up * 1.05)) } });
    await place("below limit down", { order: { price: String(at(down * 0.95)) } });
    await place("unknown stock", { order: { stockNo: "9998" } });
    await place("quantity 0", { order: { quantity: "0" } });
    await place("quantity 500 lots", { order: { quantity: "500" } });
    await place("quantity not a number", { order: { quantity: "x" } });
    await place("unknown session", { order: { apCode: "7" as OrderObject["apCode"] } });
    await place("unknown side", { order: { buySell: "X" as OrderObject["buySell"] } });
    await place("unknown price flag", { order: { priceFlag: "9" as OrderObject["priceFlag"] } });
    await place("unknown time in force", { order: { bsFlag: "X" as OrderObject["bsFlag"] } });
    await place("unknown trade type", { order: { trade: "7" as OrderObject["trade"] } });
    await place("no account number", { from: { acct: "" } });
    await place("another account number", { from: { acct: "00000000000" } });
    await place("no address", { from: { ip: "" } });
    await place("another address", { from: { ip: "203.0.113.9" } });
    await place("signed an hour ago", { time: orderTime(Date.now() - 3_600_000) });
    await place("signed yesterday", { time: orderTime(Date.now() - 86_400_000) });
    await place("signed time not a time", { time: "0" });
    await place("signature of another text", { signs: "FAJ" });
    await place("signature not base64", { signature: "x" });
    await place("one field too many", { text: (p) => `${p}_1` });
    await place("Python SDK's order mark", { text: (p) => p.replace(/^FAJ/, "FAP") });
    const twice = await orderBody({});
    await place("sent once", {}, twice);
    await place("the same bytes sent again", {}, twice);

    o.log("Changes and cancels");
    await place("order to change", { order: { quantity: "3" } });
    const all = await today();
    for (const id of placedAt.keys()) {
      const r = rowOf(all, id);
      report.orders[id] = r ? rowFacts(r) : { missing: "true" };
    }
    const first = rowOf(all, "order to change");
    if (first) {
      const id = "order to change";
      await reprice("change price", refOf(first), at(price + tick));
      const repriced = (await changed("after the price change", id)) ?? first;
      await reprice("change to the same price", refOf(repriced), Number(repriced.odprice));
      await reprice("change to a price off the ladder", refOf(repriced), Number((price + 0.01).toFixed(2)));
      await reprice("change to a price above limit up", refOf(repriced), at(up * 1.05));
      await cancel("cancel 1 of 3 lots", refOf(repriced), 1);
      const partly = (await changed("after cancelling 1 lot", id)) ?? repriced;
      await cancel("cancel more than is left", refOf(partly), 9);
      const between = (await changed("after cancelling too many", id)) ?? partly;
      await cancel("cancel the rest", refOf(between));
      const gone = (await changed("after cancelling the rest", id)) ?? between;
      await cancel("cancel again", refOf(gone));
      await reprice("change price after cancelling", refOf(gone), at(price + tick));
      await cancel("cancel an unknown number", { ...refOf(gone), ordNo: "ZZZZZ" });
    }

    o.log("The account after those orders");
    await observe("holdings", { path: "/inventory/inventories" });
    await observe("fills today", fills(`queryType=0&queryStarted=${day(0)}&queryEnded=${day(0)}`));
    await observe("fills of the last days", fills("queryType=2"));
    await observe("settlements", { path: "/inventory/settlements" });

    o.log("Cancelling what this run placed");
    const kept = o.keepOne && text(rowOf(all, "buy at a limit price")?.ordstatus) === "1" ? "buy at a limit price" : "";
    if (kept) o.log("  one pre-order is left for the next run to find");
    for (const r of await today()) {
      const ours = [...placedAt.keys()].find((id) => id !== "order to change" && id !== kept && rowOf([r], id));
      if (ours && r.celable === "1") await cancel(`clean up: ${ours}`, refOf(r));
    }
    current = "clean up";
    const left = (await today()).filter((r) => r.celable === "1" && [...placedAt.keys()].some((id) => id !== kept && rowOf([r], id)));
    o.log(`  ${left.length} of this run's orders still open`);
    const again = await login("second login");
    note("status, first token after a second login", await send({ ...ping }));
    note("status, second token", await send({ ...ping, token: text(again.token) }));
    await sleep(1_500 * o.pace);
  };

  try {
    await steps();
  } catch (err) {
    report.fatal = clean(err instanceof Error ? err.message : "unexpected failure");
    o.log(`Stopped: ${report.fatal}`);
  }
  (socket as WebSocket | null)?.close(1000);
  return report;
}

/** The report as JSON, with any secret that slipped through replaced. */
export function sealSurvey(report: SurveyReport, secrets: readonly string[]): string {
  let out = JSON.stringify(report, null, 1);
  for (const s of new Set(secrets)) if (s.length >= 4) out = out.split(JSON.stringify(s).slice(1, -1)).join("[redacted]");
  return `${out}\n`;
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { ini: { type: "string" }, p12: { type: "string" }, "keep-one": { type: "boolean", default: false }, out: { type: "string" } } });
  if (!values.ini || !values.p12) {
    process.stderr.write("Usage: npm run survey -- --ini <config.simulation.ini> --p12 <cert.p12> [--keep-one] [--out <report.json>]\n");
    return 2;
  }
  // Refuses anything but a simulation key
  const { keyFile } = checkEnvironment(readFileSync(values.ini, "utf8"), { order: { symbol: SYMBOL, price: 1 }, productionReadsOnly: false });
  const p12 = new Uint8Array(readFileSync(values.p12));
  const test = testOverride(process.env[TEST_BASE_ENV]);
  const prompter = new Prompter();
  const password = await prompter.ask("E.SUN login password: ", true);
  if (!password) return 2;
  const certPassword = await prompter.ask("Certificate password (Enter = same as the login password): ", true);
  if (certPassword === null) return 2;
  const cert = await decodePkcs12(p12, certPassword || password);
  const secrets = [password, certPassword, keyFile.apiKey, keyFile.apiSecret, keyFile.account, cert.subjectCN].filter(Boolean);
  const report = await runSurvey({
    entry: test ? `${test}/api/v1` : keyFile.entry.replace(/\/+$/, ""),
    fugleBase: test ? `${test}/marketdata` : "https://api.fugle.tw/marketdata",
    apiKey: keyFile.apiKey,
    apiSecret: keyFile.apiSecret,
    account: keyFile.account,
    password,
    certificate: cert.certificate,
    signingKey: await importSigningKey(cert.pkcs8),
    keepOne: values["keep-one"],
    pace: test ? 0 : 1,
    log: (line) => process.stdout.write(`${line}\n`),
    secrets,
  });
  // In Taiwan time, so a run never overwrites an earlier one
  const out = resolve(values.out ?? `survey-report-${orderTime(Date.now()).slice(0, 14)}.json`);
  writeFileSync(out, sealSurvey(report, secrets), { mode: 0o600 });
  process.stdout.write(`\n${report.observations.length} answers and ${report.stream.length} stream messages recorded in ${out} (codes and shapes, no account data).\n`);
  return report.fatal ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`${err instanceof Error && ["UsageError", "KeyFileError", "Pkcs12Error"].includes(err.name) ? err.message : "Unexpected failure: check the two file paths and the certificate password."}\n`);
      process.exit(1);
    },
  );
}
