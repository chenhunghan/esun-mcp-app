/**
 * E.SUN's answers (the `data` of each response) in the shapes the official
 * SDK 2.2.0 returns: its native core's renames, number parsing and derived
 * fields, plus the JS wrapper's memo → userDef. Anything the core would
 * reject (A00004) or crash on throws ResponseShapeError instead; nothing is
 * returned half converted.
 */
import { EsunError } from "./client.js";
import type {
  AckMessage,
  Balance,
  Fill,
  FillSummary,
  Holding,
  MarketStatus,
  MatMessage,
  OrderHistoryEntry,
  OrderResult,
  PlaceOrderResponse,
  ReplaceOrderResponse,
  Settlement,
  StockLot,
  StreamMessage,
  TradeStatus,
  TransactionRange,
} from "./types.js";

/** An answer E.SUN gave with a 2xx status but in a shape the SDK doesn't accept. */
export class ResponseShapeError extends EsunError {
  constructor(detail: string, options: { code?: string; maybeSent?: boolean } = {}) {
    super(`E.SUN's answer wasn't understood (${detail})`, options.code ?? "A00004", options.maybeSent ?? false);
    this.name = "ResponseShapeError";
  }
}

type Obj = Record<string, unknown>;

function fail(where: string, what: string): never {
  throw new ResponseShapeError(`${where}: ${what}`);
}

function object(v: unknown, where: string): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) fail(where, "not an object");
  return v as Obj;
}

function list(o: Obj, key: string, where: string): unknown[] {
  const v = o[key];
  if (!Array.isArray(v)) fail(where, `${key} is not a list`);
  return v;
}

function str(o: Obj, key: string, where: string): string {
  const v = o[key];
  if (typeof v !== "string") fail(where, `${key} is not a string`);
  return v;
}

/** A string field the core defaults to "" when absent (but still refuses null). */
function optionalStr(o: Obj, key: string, where: string): string {
  return o[key] === undefined ? "" : str(o, key, where);
}

function bool(o: Obj, key: string, where: string): boolean {
  const v = o[key];
  if (typeof v !== "boolean") fail(where, `${key} is not true or false`);
  return v;
}

const I32 = 2 ** 31;
const I64 = 2 ** 63;

function int(o: Obj, key: string, where: string, bound: number): number {
  const v = o[key];
  if (typeof v !== "number" || !Number.isInteger(v) || v < -bound || v >= bound) fail(where, `${key} is not a whole number in range`);
  return v;
}

// Rust's float syntax, less inf and NaN
const DECIMAL = /^([+-]?)(\d*)\.?(\d*)(?:[eE]([+-]?\d+))?$/;

const f32Bits = new Float32Array(1);
const u32Bits = new Uint32Array(f32Bits.buffer);
const f64Bits = new Float64Array(1);
const u64Bits = new BigUint64Array(f64Bits.buffer);

/** The f32 next to `f` toward +∞ (up) or −∞, with ±2^128 standing for infinity. */
function nextF32(f: number, up: boolean): number {
  if (f === 0) return up ? 2 ** -149 : -(2 ** -149);
  f32Bits[0] = f;
  u32Bits[0] = u32Bits[0]! + ((f > 0) === up ? 1 : -1);
  return Number.isFinite(f32Bits[0]!) ? f32Bits[0]! : Math.sign(f) * 2 ** 128;
}

/** Sign of (decimal digits × 10^exp10) − x, exactly, for a finite double x ≥ 0 and a decimal ≥ 0. */
function compareDecimal(digits: bigint, exp10: number, x: number): number {
  f64Bits[0] = x;
  const bits = u64Bits[0]!;
  const biased = Number((bits >> 52n) & 0x7ffn);
  const mantissa = (bits & ((1n << 52n) - 1n)) | (biased ? 1n << 52n : 0n);
  const exp2 = (biased || 1) - 1075;
  const left = digits * (exp10 >= 0 ? 10n ** BigInt(exp10) : 1n) * (exp2 < 0 ? 1n << BigInt(-exp2) : 1n);
  const right = mantissa * (exp2 >= 0 ? 1n << BigInt(exp2) : 1n) * (exp10 < 0 ? 10n ** BigInt(-exp10) : 1n);
  return left > right ? 1 : left < right ? -1 : 0;
}

/**
 * Rust's `str::parse::<f32>`: correctly rounded to f32 (not via f64, whose
 * rounding can land exactly between two f32s), or null for what it refuses
 * or reads as infinite.
 */
function parseF32(s: string): number | null {
  const m = DECIMAL.exec(s);
  if (!m || (m[2] === "" && m[3] === "")) return null;
  const d = Number(s);
  if (!Number.isFinite(d)) return null;
  const f = Math.fround(d);
  const near = Number.isFinite(f) ? f : Math.sign(f) * 2 ** 128;
  let out = near;
  if (near !== d) {
    const other = nextF32(near, near < d);
    if (d === (near + other) / 2) {
      // f64 rounding put d exactly halfway between two f32s: the decimal itself decides
      const side = compareDecimal(BigInt(`${m[2]}${m[3]}`), Number(m[4] ?? 0) - m[3]!.length, Math.abs(d));
      if (side !== 0) out = side > 0 === Math.abs(other) > Math.abs(near) ? other : near;
    }
  }
  return Math.abs(out) < 2 ** 128 ? out : null;
}

/**
 * The number JSON.parse makes of serde_json's f32 output, which is the
 * shortest decimal that reads back as the same f32 (0.33333334, not
 * 0.3333333432674408), the nearer one on a tie in length, the even one on a
 * tie in distance.
 */
function printedF32(f: number): number {
  if (f === 0) return f;
  const x = Math.abs(f);
  for (let p = 1; p <= 9; p++) {
    const m = DECIMAL.exec(x.toPrecision(p))!;
    const n = BigInt(`${m[2]}${m[3]}`);
    const exp10 = Number(m[4] ?? 0) - m[3]!.length;
    const fits = [n - 1n, n, n + 1n].filter((k) => k > 0n && parseF32(`${k}e${exp10}`) === x);
    if (!fits.length) continue;
    let k = fits[0]!;
    for (const other of fits.slice(1)) {
      // Two equally short candidates: Rust prints the nearer, and the even one when x sits exactly between them
      const side = compareDecimal(k + other, exp10, 2 * x);
      if (side < 0 || (side === 0 && other % 2n === 0n)) k = other;
    }
    return Math.sign(f) * Number(`${k}e${exp10}`);
  }
  return f;
}

/** A decimal string the core parses as f32 (it panics on anything else, and prints null for infinity). */
function f32(o: Obj, key: string, where: string): number {
  const f = parseF32(str(o, key, where));
  if (f === null) fail(where, `${key} is not a number`);
  return f;
}

/** Rust's `x as i32`, refusing the values it would saturate. */
function wholeShares(x: number, where: string): number {
  const t = Math.trunc(x);
  if (t < -I32 || t >= I32) fail(where, "quantity out of range");
  return t + 0;
}

function checkedUnit(unit: number, stockNo: string): number {
  if (!Number.isSafeInteger(unit) || unit < 1 || unit >= I32) throw new ResponseShapeError(`no lot size for ${stockNo}`);
  return unit;
}

type Quantities = Pick<OrderResult, "orgQty" | "matQty" | "celQty" | "orgQtyShare" | "matQtyShare" | "celQtyShare">;

/**
 * The core's f32 arithmetic: `…Qty` is E.SUN's number for lots and shares ÷
 * unit for odd lots; `…QtyShare` is the number truncated to an i32, times the
 * unit for lots.
 */
function quantities(raw: { org: number; mat: number; cel: number }, inShares: boolean, unit: number, where: string): Quantities {
  const one = (q: number): [number, number] => {
    if (inShares) return [printedF32(Math.fround(q / Math.fround(unit))), wholeShares(q, where)];
    const shares = wholeShares(q, where) * unit;
    // Where Rust's i32 multiplication would wrap
    if (shares < -I32 || shares >= I32) fail(where, "quantity out of range");
    return [printedF32(q), shares + 0];
  };
  const [orgQty, orgQtyShare] = one(raw.org);
  const [matQty, matQtyShare] = one(raw.mat);
  const [celQty, celQtyShare] = one(raw.cel);
  return { orgQty, matQty, celQty, orgQtyShare, matQtyShare, celQtyShare };
}

const SHARE_AP_CODES = new Set(["3", "4", "5"]);

export function orderResults(raw: unknown, unitOf: (stockNo: string) => number): OrderResult[] {
  return list(object(raw, "orderResult"), "orderResults", "orderResult").map((item, i) => {
    const where = `orderResults[${i}]`;
    const r = object(item, where);
    const s = (k: string) => str(r, k, where);
    const stockNo = s("stockno");
    const apCode = s("apcode");
    const unit = checkedUnit(unitOf(stockNo), stockNo);
    return {
      workDate: s("workdate"),
      ordDate: s("orddate"),
      ordTime: s("ordtime"),
      ordStatus: s("ordstatus"),
      ordNo: s("ordno"),
      preOrdNo: s("preordno"),
      stockNo,
      buySell: s("buysell"),
      apCode,
      priceFlag: s("priceflag"),
      trade: s("trade"),
      odPrice: printedF32(f32(r, "odprice", where)),
      ...quantities({ org: f32(r, "orgqty", where), mat: f32(r, "matqty", where), cel: f32(r, "celqty", where) }, SHARE_AP_CODES.has(apCode), unit, where),
      celable: s("celable"),
      errCode: s("errcode"),
      errMsg: s("errmsg"),
      avgPrice: printedF32(f32(r, "avgPrice", where)),
      bsFlag: s("bsFlag"),
      userDef: s("memo"),
    };
  });
}

const RUST_WHITESPACE = /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/;

/**
 * Seconds since midnight of the first six bytes of ordTime, read the way the
 * core reads them (chrono's "%H%M%S": each number 1-2 digits after optional
 * whitespace, second 60 allowed), or null where the core would panic.
 */
function ordTimeSeconds(ordTime: string): { seconds: number; leap: boolean } | null {
  const bytes = new TextEncoder().encode(ordTime);
  // Byte 6 must start a character, or Rust's slice panics
  if (bytes.length < 6 || (bytes.length > 6 && (bytes[6]! & 0xc0) === 0x80)) return null;
  let rest = new TextDecoder().decode(bytes.subarray(0, 6));
  const parts: number[] = [];
  for (const max of [23, 59, 60]) {
    rest = rest.replace(RUST_WHITESPACE, "");
    const m = /^\d{1,2}/.exec(rest);
    if (!m) return null;
    const n = Number(m[0]);
    if (n > max) return null;
    parts.push(n);
    rest = rest.slice(m[0].length);
  }
  if (rest !== "") return null;
  const [h, m, s] = parts as [number, number, number];
  return { seconds: h * 3600 + m * 60 + Math.min(s, 59), leap: s === 60 };
}

const AFTER_HOURS_ODD_FROM = 13 * 3600 + 40 * 60;
const AFTER_HOURS_ODD_TO = 14 * 3600 + 30 * 60;

export function orderResultHistory(raw: unknown, unitOf: (stockNo: string) => number): OrderHistoryEntry[] {
  return list(object(raw, "orderResultHistory"), "orderResultHistory", "orderResultHistory").map((item, i) => {
    const where = `orderResultHistory[${i}]`;
    const r = object(item, where);
    const s = (k: string) => str(r, k, where);
    // Required although the SDK's answer leaves them out
    s("market");
    s("priceNew");
    const stockNo = s("stockNo");
    const ordTime = s("ordTime");
    const unit = checkedUnit(unitOf(stockNo), stockNo);
    const time = ordTimeSeconds(ordTime);
    if (!time) fail(where, "ordTime doesn't start with HHMMSS");
    const lots = s("etype") === "0";
    // A leap second (…:60) sorts just before the next minute
    const afterHours = time.seconds >= AFTER_HOURS_ODD_FROM && (time.seconds < AFTER_HOURS_ODD_TO || (time.seconds === AFTER_HOURS_ODD_TO && !time.leap));
    return {
      ackDate: s("ackDate"),
      ordDate: s("ordDate"),
      ordTime,
      apCode: lots ? "1" : afterHours ? "3" : "5",
      priceFlag: "0",
      ordNo: s("ordNo"),
      stockNo,
      buySell: s("buysell"),
      trade: s("trade"),
      odPrice: printedF32(f32(r, "odPrice", where)),
      ...quantities({ org: f32(r, "orgQty", where), mat: f32(r, "matQty", where), cel: f32(r, "celQty", where) }, !lots, unit, where),
      celable: s("delStatus"),
      avgPrice: printedF32(f32(r, "avgPrice", where)),
      bsFlag: s("bsFlag"),
      userDef: s("memo"),
    };
  });
}

function fill(item: unknown, where: string): Fill {
  const r = object(item, where);
  const s = (k: string) => str(r, k, where);
  return {
    buySell: s("bs"),
    cDate: s("cDate"),
    dbFee: s("dbFee"),
    fee: s("fee"),
    make: s("make"),
    makePer: s("makePer"),
    orderNo: s("orderNo"),
    payN: s("payn"),
    price: s("price"),
    priceQty: s("priceQty"),
    qty: s("qty"),
    sType: s("sType"),
    stkNa: s("stkNa"),
    stkNo: s("stkNo"),
    tDate: s("tDate"),
    tTime: optionalStr(r, "tTime", where),
    tax: s("tax"),
    taxG: s("taxg"),
    trade: s("trade"),
    userDef: s("memo"),
  };
}

export function transactions(raw: unknown): FillSummary[] {
  return list(object(raw, "transactions"), "matsums", "transactions").map((item, i) => {
    const where = `matsums[${i}]`;
    const r = object(item, where);
    const s = (k: string) => str(r, k, where);
    return {
      buySell: s("bs"),
      cDate: s("cDate"),
      cost: s("cost"),
      make: s("make"),
      makePer: s("makePer"),
      priceAvg: s("priceAvg"),
      priceQty: s("priceQty"),
      qty: s("qty"),
      recv: s("recv"),
      stkNa: s("stkNa"),
      stkNo: s("stkNo"),
      sType: s("stype"),
      tDate: s("tDate"),
      trade: s("trade"),
      matDats: list(r, "matdats", where).map((d, j) => fill(d, `${where}.matdats[${j}]`)),
    };
  });
}

function stockLot(item: unknown, where: string): StockLot {
  const r = object(item, where);
  const s = (k: string) => str(r, k, where);
  return {
    buySell: s("bs"),
    costR: s("costr"),
    fee: s("fee"),
    makeA: s("makeA"),
    makeAPer: s("makeAPer"),
    ordNo: s("ordno"),
    payN: s("payn"),
    price: s("price"),
    priceEvn: s("priceEvn"),
    qty: s("qty"),
    qtyC: s("qtyc"),
    qtyH: s("qtyh"),
    qtyR: s("qtyr"),
    tDate: s("tDate"),
    tax: s("tax"),
    taxG: s("taxg"),
    trade: s("trade"),
    tTime: s("ttime"),
    valueMkt: s("valueMkt"),
    valueNow: s("valueNow"),
    userDef: s("memo"),
  };
}

export function inventories(raw: unknown): Holding[] {
  return list(object(raw, "inventories"), "stksums", "inventories").map((item, i) => {
    const where = `stksums[${i}]`;
    const r = object(item, where);
    const s = (k: string) => str(r, k, where);
    return {
      apCode: optionalStr(r, "apcode", where),
      costQty: s("costQty"),
      costSum: s("costSum"),
      makeAPer: s("makeAPer"),
      makeASum: s("makeASum"),
      priceAvg: s("priceAvg"),
      priceEvn: s("priceEvn"),
      priceMkt: s("priceMkt"),
      priceNow: s("priceNow"),
      priceQtySum: s("priceQtySum"),
      qtyB: s("qtyB"),
      qtyBm: s("qtyBm"),
      qtyC: s("qtyC"),
      qtyL: s("qtyL"),
      qtyS: s("qtyS"),
      qtySm: s("qtySm"),
      recVaSum: s("recVaSum"),
      stkNa: s("stkNa"),
      stkNo: s("stkNo"),
      sType: s("stype"),
      trade: s("trade"),
      valueMkt: s("valueMkt"),
      valueNow: s("valueNow"),
      stkDats: list(r, "stkdats", where).map((d, j) => stockLot(d, `${where}.stkdats[${j}]`)),
    };
  });
}

export function balance(raw: unknown): Balance {
  const r = object(raw, "BankBalance");
  return {
    availableBalance: int(r, "availableBalance", "BankBalance", I64),
    exchangeBalance: int(r, "exchangeBalance", "BankBalance", I64),
    stockPreSaveAmount: int(r, "stockPreSaveAmount", "BankBalance", I64),
    isLatestData: bool(r, "isLatestData", "BankBalance"),
    updatedAt: int(r, "updatedAt", "BankBalance", I64),
  };
}

export function tradeStatus(raw: unknown): TradeStatus {
  const r = object(raw, "TradeStatus");
  return {
    tradeLimit: int(r, "tradeLimit", "TradeStatus", I32),
    marginLimit: int(r, "marginLimit", "TradeStatus", I32),
    shortLimit: int(r, "shortLimit", "TradeStatus", I32),
    dayTradeCode: str(r, "dayTradeCode", "TradeStatus"),
    marginCode: str(r, "marginCode", "TradeStatus"),
    shortCode: str(r, "shortCode", "TradeStatus"),
  };
}

export function marketStatus(raw: unknown): MarketStatus {
  const r = object(raw, "MarketTime");
  return {
    isTradingDay: bool(r, "isTradingDay", "MarketTime"),
    lastTradingDay: str(r, "lastTradingDay", "MarketTime"),
    nextTradingDay: str(r, "nextTradingDay", "MarketTime"),
  };
}

export function settlements(raw: unknown): Settlement[] {
  return list(object(raw, "settlements"), "settlements", "settlements").map((item, i) => {
    const where = `settlements[${i}]`;
    const r = object(item, where);
    return { cDate: str(r, "cdate", where), date: str(r, "date", where), price: str(r, "price", where) };
  });
}

/** E.SUN answered the order, so a shape error here still means the order may exist. */
function sentAnswer(raw: unknown, where: string): Obj {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new ResponseShapeError(`${where}: not an object`, { maybeSent: true });
  return raw as Obj;
}

function sentStr(o: Obj, key: string, where: string): string {
  const v = o[key];
  if (typeof v !== "string") throw new ResponseShapeError(`${where}: ${key} is not a string`, { maybeSent: true });
  return v;
}

export function placeOrderResponse(raw: unknown): PlaceOrderResponse {
  const r = sentAnswer(raw, "order");
  const s = (k: string) => sentStr(r, k, "order");
  return { ordDate: s("ordDate"), ordTime: s("ordTime"), ordType: s("ordType"), ordNo: s("ordno"), retCode: s("retcode"), retMsg: s("retmsg"), workDate: s("workDate") };
}

export function replaceOrderResponse(raw: unknown): ReplaceOrderResponse {
  const r = sentAnswer(raw, "modify");
  const s = (k: string) => sentStr(r, k, "modify");
  return { ordDate: s("ordDate"), ordTime: s("ordTime"), retCode: s("retcode"), retMsg: s("retmsg") };
}

function badFormat(): never {
  throw new ResponseShapeError("stream message: bad format", { code: "W00001" });
}

function parseJson(text: string, where: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    fail(where, "not JSON");
  }
}

/**
 * One text frame of the order/fill WebSocket: `{"data": {"$type", "$value"}}`
 * (or `"data": [type, value]`), where $value is JSON text that is read as an
 * acknowledgement if it contains "ACK" anywhere, else as a fill if it
 * contains "MAT", the way the official SDK routes it.
 */
export function wsMessage(raw: string): StreamMessage {
  const where = "stream message";
  const envelope = object(parseJson(raw, where), where);
  const data = envelope.data;
  let value: string;
  if (Array.isArray(data)) {
    if (data.length !== 2 || typeof data[0] !== "string" || typeof data[1] !== "string") fail(where, "data is not [type, value]");
    value = data[1];
  } else {
    const d = object(data, `${where} data`);
    str(d, "$type", where);
    value = str(d, "$value", where);
  }
  if (value.includes("ACK")) return ack(object(parseJson(value, where), where), where);
  if (value.includes("MAT")) return mat(object(parseJson(value, where), where), where);
  badFormat();
}

/** A string field the core reads as empty when null (but still refuses when absent). */
function nullableStr(o: Obj, key: string, where: string): string {
  return o[key] === null ? "" : str(o, key, where);
}

function ack(v: Obj, where: string): AckMessage {
  const s = (k: string) => str(v, k, where);
  const n = (k: string) => nullableStr(v, k, where);
  const f = {
    kind: s("Kind"),
    workDate: s("WorkDate"),
    retDate: s("RetDate"),
    retTime: s("RetTime"),
    ordStatus: s("OrdType"),
    ordNo: s("OrdNo"),
    preOrdNo: s("OrgPreOrdNo"),
    stockNo: s("StkNo"),
    apCode: s("ApCode"),
    buySell: s("BuySell"),
    trade: s("Trade"),
    priceFlag: s("PriceFlag"),
    odPrice: s("OdPrice"),
    orgQty: s("OrgQty"),
    matQty: s("MatQty"),
    celQty: s("CelQty"),
    celType: s("CelType"),
    errCode: n("ErrCode"),
    errMsg: n("ErrMsg"),
    action: s("Act"),
    beforeQty: s("BfQty"),
    afterQty: s("AfQty"),
    bsFlag: n("BsFlag"),
  };
  // The core copies any Kind; one that isn't ACK is a message the official stream drops
  if (f.kind !== "ACK") fail(where, `kind ${f.kind} in an ACK message`);
  // A pre-order (OrdType 1) has no order number yet: OrdNo is its pre-order number
  const preOrder = f.ordStatus === "1";
  return { ...f, kind: "ACK", ordNo: preOrder ? "" : f.ordNo, preOrdNo: preOrder ? f.ordNo : f.preOrdNo };
}

function mat(v: Obj, where: string): MatMessage {
  const s = (k: string) => str(v, k, where);
  const kind = s("Kind");
  const m = {
    ordNo: s("OrdNo"),
    stockNo: s("StkNo"),
    apCode: s("ApCode"),
    buySell: s("BuySell"),
    trade: s("Trade"),
    matTime: s("MatTime"),
    matPrice: s("MatPrice"),
    matQty: s("MatQty"),
    payPrice: s("PayPrice"),
    mktSeqNum: s("MktSeqNum"),
  };
  if (kind !== "MAT") fail(where, `kind ${kind} in a MAT message`);
  return { kind: "MAT", ...m };
}

const RANGES = new Set(["0d", "3d", "1m", "3m"]);

function ymd(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

/** chrono's checked_sub_months: the same day `months` earlier, or that month's last day if it is shorter. */
function monthsBefore(year: number, month: number, day: number, months: number): Date {
  const first = new Date(Date.UTC(year, month - months, 1));
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(day, lastDay)));
}

/**
 * The query string for getTransactions(range). The SDK takes "today" from the
 * UTC calendar date, so before 08:00 in Taiwan it asks for yesterday; this
 * uses the Taiwan (UTC+8) date, which is the trading day the user means. The SDK
 * also ends whole months yesterday, which would leave out today's fills.
 */
export function transactionsQuery(range: TransactionRange, now: number): string {
  const r = String(range).toLowerCase();
  if (!RANGES.has(r)) throw new EsunError("parameter should be 0d|3d|1m|3m", "A00005");
  if (r === "3d") return "queryType=2";
  const taiwan = new Date(now + 8 * 3_600_000);
  const [y, m, d] = [taiwan.getUTCFullYear(), taiwan.getUTCMonth(), taiwan.getUTCDate()];
  const today = new Date(Date.UTC(y, m, d));
  if (r === "0d") return `queryType=0&queryStarted=${ymd(today)}&queryEnded=${ymd(today)}`;
  const start = monthsBefore(y, m, d, r === "1m" ? 1 : 3);
  return `queryType=0&queryStarted=${ymd(start)}&queryEnded=${ymd(today)}`;
}
