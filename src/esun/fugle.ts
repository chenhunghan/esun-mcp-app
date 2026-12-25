/**
 * Fugle's MarketData REST API (v1.0, Taiwan stocks), which E.SUN's market-data
 * SDK reads with a token E.SUN grants, sent as X-SDK-TOKEN. Answers are
 * checked field by field and turned into TWD prices and share counts; a short
 * per-isolate cache and E.SUN's published rate limits sit in front of it.
 */
import { RateLimitedError } from "../account.js";
import type { Limited } from "../vault.js";

export const FUGLE_STOCK_URL = "https://api.fugle.tw/marketdata/v1.0/stock";

export const SYMBOL = /^[0-9A-Z]{4,6}$/;

export const INTRADAY_TIMEFRAMES = ["1", "5", "10", "15", "30", "60"] as const;
export const HISTORICAL_TIMEFRAMES = ["D", "W", "M"] as const;
export type IntradayTimeframe = (typeof INTRADAY_TIMEFRAMES)[number];
export type HistoricalTimeframe = (typeof HISTORICAL_TIMEFRAMES)[number];

/** Under E.SUN's published limits, leaving room for the owner's other market-data use */
export const LIMITS = {
  intraday: { limit: 500, windowMs: 60_000 },
  historical: { limit: 50, windowMs: 60_000 },
} as const;
type Bucket = keyof typeof LIMITS;

const TTL = { quote: 3_000, ticker: 30 * 60_000, intradayCandles: 15_000, historicalCandles: 10 * 60_000 } as const;

/** Fugle refused or gave an unusable answer. The message is safe to show. */
export class FugleError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "FugleError";
  }
}

export class MarketInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MarketInputError";
  }
}

export interface Level {
  price: number;
  shares: number;
}

export interface Ticker {
  symbol: string;
  name: string;
  nameEn: string | null;
  /** Trading day this describes, YYYY-MM-DD */
  date: string;
  /** EQUITY, INDEX, … */
  kind: string;
  exchange: string;
  /** TSE (listed), OTC, ESB (emerging), TIB, PSB */
  market: string | null;
  industry: string | null;
  securityType: string | null;
  referencePrice: number | null;
  previousClose: number | null;
  limitUp: number | null;
  limitDown: number | null;
  canDayTrade: boolean | null;
  canBuyFirstDayTrade: boolean | null;
  canShortBelowFlatMargin: boolean | null;
  canShortBelowFlatSBL: boolean | null;
  /** 注意股 */
  attention: boolean | null;
  /** 處置股 */
  disposition: boolean | null;
  unusuallyRecommended: boolean | null;
  specificAbnormal: boolean | null;
  /** Seconds between matching rounds; set for disposition stocks */
  matchingIntervalSeconds: number | null;
  /** NORMAL, SUSPENDED, TERMINATED */
  status: string | null;
  boardLotShares: number | null;
  currency: string | null;
  asOf: string;
}

export interface Quote {
  symbol: string;
  name: string;
  date: string;
  kind: string;
  market: string | null;
  oddLot: boolean;
  referencePrice: number | null;
  previousClose: number | null;
  lastPrice: number | null;
  change: number | null;
  changePercent: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  averagePrice: number | null;
  volumeShares: number | null;
  tradeValueTwd: number | null;
  transactions: number | null;
  bids: Level[];
  asks: Level[];
  lastTrade: { price: number; shares: number | null; time: string | null } | null;
  /** 試撮: prices are trial matches, not trades */
  trialMatching: boolean;
  halted: boolean;
  atLimitUp: boolean;
  atLimitDown: boolean;
  closed: boolean;
  updatedAt: string | null;
  asOf: string;
}

export interface Candle {
  /** YYYY-MM-DD for days, weeks and months; the bar's start time (+08:00) for minutes */
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volumeShares: number | null;
  averagePrice?: number | null;
  turnoverTwd?: number | null;
  change?: number | null;
}

export interface Candles {
  symbol: string;
  timeframe: IntradayTimeframe | HistoricalTimeframe;
  oddLot: boolean;
  candles: Candle[];
  asOf: string;
}

export interface MarketSource {
  ticker(symbol: string): Promise<Ticker>;
  quote(symbol: string, oddLot?: boolean): Promise<Quote>;
  /** Today's bars, oldest first */
  intradayCandles(symbol: string, timeframe: IntradayTimeframe, oddLot?: boolean): Promise<Candles>;
  /** Dates as YYYY-MM-DD, under a year apart; oldest first */
  historicalCandles(symbol: string, timeframe: HistoricalTimeframe, from: string, to: string): Promise<Candles>;
}

const HOUR = 3_600_000;

/** YYYY-MM-DD in Taipei */
export function taipeiDay(ms: number): string {
  return new Date(ms + 8 * HOUR).toISOString().slice(0, 10);
}

function taipeiTime(us: number | null): string | null {
  if (us === null || us <= 0) return null;
  const ms = us > 1e14 ? Math.round(us / 1000) : us;
  return `${new Date(ms + 8 * HOUR).toISOString().slice(0, 19)}+08:00`;
}

export function checkSymbol(symbol: string): string {
  if (!SYMBOL.test(symbol)) throw new MarketInputError(`"${symbol.slice(0, 20)}" isn't a Taiwan stock code (4 to 6 digits or capital letters, e.g. 2884).`);
  return symbol;
}

/** Fugle rejects a historical range of a year or more, and from after to. */
export function checkRange(from: string, to: string): void {
  const day = /^\d{4}-\d{2}-\d{2}$/;
  if (!day.test(from) || !day.test(to) || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) {
    throw new MarketInputError("Dates must be YYYY-MM-DD.");
  }
  if (from > to) throw new MarketInputError("The start date is after the end date.");
  const yearLater = `${Number(from.slice(0, 4)) + 1}${from.slice(4)}`;
  if (to >= yearLater) throw new MarketInputError("Ask for less than one year of candles at a time.");
}

/** Reads one object of Fugle's answer, refusing anything of the wrong type. */
class Fields {
  constructor(
    private what: string,
    private o: Record<string, unknown>,
  ) {}

  static of(what: string, v: unknown): Fields {
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new FugleError(`Fugle's ${what} answer isn't an object.`);
    return new Fields(what, v as Record<string, unknown>);
  }

  private bad(key: string, expected: string): never {
    throw new FugleError(`Fugle's ${this.what} answer has no usable ${key} (expected ${expected}).`);
  }

  str(key: string): string {
    const v = this.o[key];
    return typeof v === "string" && v !== "" ? v : this.bad(key, "text");
  }
  optStr(key: string): string | null {
    const v = this.o[key];
    if (v === undefined || v === null || v === "") return null;
    return typeof v === "string" ? v : this.bad(key, "text");
  }
  num(key: string): number {
    const v = this.o[key];
    return typeof v === "number" && Number.isFinite(v) ? v : this.bad(key, "a number");
  }
  optNum(key: string): number | null {
    const v = this.o[key];
    if (v === undefined || v === null) return null;
    return typeof v === "number" && Number.isFinite(v) ? v : this.bad(key, "a number");
  }
  optBool(key: string): boolean | null {
    const v = this.o[key];
    if (v === undefined || v === null) return null;
    return typeof v === "boolean" ? v : this.bad(key, "true or false");
  }
  optObj(key: string): Fields | null {
    const v = this.o[key];
    if (v === undefined || v === null) return null;
    return typeof v === "object" && !Array.isArray(v) ? new Fields(`${this.what} ${key}`, v as Record<string, unknown>) : this.bad(key, "an object");
  }
  list(key: string, required: boolean): Fields[] {
    const v = this.o[key];
    if ((v === undefined || v === null) && !required) return [];
    if (!Array.isArray(v)) return this.bad(key, "a list");
    return v.map((x, i) => Fields.of(`${this.what} ${key}[${i}]`, x));
  }
  has(key: string): boolean {
    return this.o[key] !== undefined && this.o[key] !== null;
  }
}

/**
 * Shares per unit of Fugle's volume figures: whole-lot boards count lots,
 * odd lots and the emerging boards (ESB, PSB) count shares, and an index's
 * "volume" is money, not shares.
 */
export function sharesPerUnit(kind: string, market: string | null, oddLot: boolean, boardLot: number | null): number | null {
  if (kind === "INDEX") return null;
  if (oddLot || market === "ESB" || market === "PSB") return 1;
  return boardLot && boardLot > 0 ? boardLot : 1000;
}

const times = (n: number | null, per: number | null): number | null => (n === null || per === null ? null : Math.round(n * per));

export function parseTicker(symbol: string, body: unknown, asOf: string): Ticker {
  const f = Fields.of("ticker", body);
  if (f.str("symbol") !== symbol) throw new FugleError(`Fugle answered about ${f.str("symbol").slice(0, 10)} instead of ${symbol}.`);
  return {
    symbol,
    name: f.str("name"),
    nameEn: f.optStr("nameEn"),
    date: f.str("date"),
    kind: f.optStr("type") ?? "EQUITY",
    exchange: f.optStr("exchange") ?? "",
    market: f.optStr("market"),
    industry: f.optStr("industry"),
    securityType: f.optStr("securityType"),
    referencePrice: f.optNum("referencePrice"),
    previousClose: f.optNum("previousClose"),
    limitUp: f.optNum("limitUpPrice"),
    limitDown: f.optNum("limitDownPrice"),
    canDayTrade: f.optBool("canDayTrade"),
    canBuyFirstDayTrade: f.optBool("canBuyDayTrade"),
    canShortBelowFlatMargin: f.optBool("canBelowFlatMarginShortSell"),
    canShortBelowFlatSBL: f.optBool("canBelowFlatSBLShortSell"),
    attention: f.optBool("isAttention"),
    disposition: f.optBool("isDisposition"),
    unusuallyRecommended: f.optBool("isUnusuallyRecommended"),
    specificAbnormal: f.optBool("isSpecificAbnormally"),
    matchingIntervalSeconds: f.optNum("matchingInterval"),
    status: f.optStr("securityStatus"),
    boardLotShares: f.optNum("boardLot"),
    currency: f.optStr("tradingCurrency"),
    asOf,
  };
}

export function parseQuote(symbol: string, body: unknown, oddLot: boolean, boardLot: number | null, asOf: string): Quote {
  const f = Fields.of("quote", body);
  if (f.str("symbol") !== symbol) throw new FugleError(`Fugle answered about ${f.str("symbol").slice(0, 10)} instead of ${symbol}.`);
  const kind = f.optStr("type") ?? "EQUITY";
  const market = f.optStr("market");
  const per = sharesPerUnit(kind, market, oddLot, boardLot);
  const levels = (key: string): Level[] =>
    f.list(key, false).map((l) => {
      const size = times(l.num("size"), per);
      if (size === null) throw new FugleError(`Fugle's quote ${key} has sizes for an index.`);
      return { price: l.num("price"), shares: size };
    });
  const total = f.optObj("total");
  const last = f.optObj("lastTrade");
  const halt = f.optObj("tradingHalt");
  return {
    symbol,
    name: f.str("name"),
    date: f.str("date"),
    kind,
    market,
    oddLot,
    referencePrice: f.optNum("referencePrice"),
    previousClose: f.optNum("previousClose"),
    lastPrice: f.optNum("lastPrice") ?? f.optNum("closePrice"),
    change: f.optNum("change"),
    changePercent: f.optNum("changePercent"),
    open: f.optNum("openPrice"),
    high: f.optNum("highPrice"),
    low: f.optNum("lowPrice"),
    averagePrice: f.optNum("avgPrice"),
    volumeShares: times(total?.optNum("tradeVolume") ?? null, per),
    tradeValueTwd: total?.optNum("tradeValue") ?? null,
    transactions: total?.optNum("transaction") ?? null,
    bids: levels("bids"),
    asks: levels("asks"),
    lastTrade: last ? { price: last.num("price"), shares: times(last.optNum("size"), per), time: taipeiTime(last.optNum("time")) } : null,
    trialMatching: f.optBool("isTrial") ?? false,
    halted: halt?.optBool("isHalted") ?? false,
    atLimitUp: f.optBool("isLimitUpPrice") ?? false,
    atLimitDown: f.optBool("isLimitDownPrice") ?? false,
    closed: f.optBool("isClose") ?? false,
    updatedAt: taipeiTime(f.optNum("lastUpdated")),
    asOf,
  };
}

export function parseIntradayCandles(
  symbol: string,
  timeframe: IntradayTimeframe,
  body: unknown,
  oddLot: boolean,
  boardLot: number | null,
  asOf: string,
): Candles {
  const f = Fields.of("candles", body);
  if (f.str("symbol") !== symbol) throw new FugleError(`Fugle answered about ${f.str("symbol").slice(0, 10)} instead of ${symbol}.`);
  const per = sharesPerUnit(f.optStr("type") ?? "EQUITY", f.optStr("market"), oddLot, boardLot);
  const candles = f.list("data", true).map((c) => ({
    time: c.has("date") ? c.str("date") : (taipeiTime(c.num("time")) ?? c.str("date")),
    open: c.num("open"),
    high: c.num("high"),
    low: c.num("low"),
    close: c.num("close"),
    volumeShares: times(c.num("volume"), per),
    averagePrice: c.optNum("average"),
  }));
  return { symbol, timeframe, oddLot, candles: candles.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0)), asOf };
}

/** Day, week and month bars count shares for every kind of security. */
export function parseHistoricalCandles(symbol: string, timeframe: HistoricalTimeframe, body: unknown, asOf: string): Candles {
  const f = Fields.of("historical candles", body);
  if (f.str("symbol") !== symbol) throw new FugleError(`Fugle answered about ${f.str("symbol").slice(0, 10)} instead of ${symbol}.`);
  const candles = f.list("data", true).map((c) => ({
    time: c.str("date"),
    open: c.num("open"),
    high: c.num("high"),
    low: c.num("low"),
    close: c.num("close"),
    volumeShares: c.num("volume"),
    turnoverTwd: c.optNum("turnover"),
    change: c.optNum("change"),
  }));
  return { symbol, timeframe, oddLot: false, candles: candles.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0)), asOf };
}

/**
 * Answers kept briefly per isolate, once they're there. Never a promise of one:
 * Cloudflare doesn't settle it when the request that asked has ended, and every
 * later one would wait on it.
 */
export class TtlCache {
  private entries = new Map<string, { until: number; asked: number; value: unknown }>();
  private asked = 0;

  constructor(
    private max = 300,
    private now: () => number = Date.now,
  ) {}

  async get<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
    const t = this.now();
    const hit = this.entries.get(key);
    if (hit && hit.until > t) return hit.value as T;
    const asked = ++this.asked;
    const value = await load();
    // A later question may have been answered first
    if ((this.entries.get(key)?.asked ?? 0) > asked) return value;
    this.entries.delete(key);
    this.entries.set(key, { until: t + ttlMs, asked, value });
    while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value!);
    return value;
  }
}

const shared = new TtlCache();

export interface FugleClientOptions {
  /** `fresh` asks for a new token rather than the kept one */
  getToken: (fresh: boolean) => Promise<string>;
  rateLimit: (bucket: string, limit: number, windowMs: number) => Promise<Limited>;
  fetch?: typeof fetch;
  cache?: TtlCache;
  now?: () => number;
  timeoutMs?: number;
}

export class FugleClient implements MarketSource {
  private fetch: typeof fetch;
  private cache: TtlCache;
  private now: () => number;
  private timeoutMs: number;
  /** What this client is waiting for: one is made for each question, which may need the same facts twice */
  private asked = new Map<string, Promise<unknown>>();

  constructor(private o: FugleClientOptions) {
    this.fetch = o.fetch ?? ((input, init) => fetch(input, init));
    this.cache = o.cache ?? shared;
    this.now = o.now ?? Date.now;
    this.timeoutMs = o.timeoutMs ?? 8_000;
  }

  private kept<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
    const answer = (this.asked.get(key) as Promise<T> | undefined) ?? this.cache.get(key, ttlMs, load).finally(() => this.asked.delete(key));
    this.asked.set(key, answer);
    return answer;
  }

  ticker(symbol: string): Promise<Ticker> {
    checkSymbol(symbol);
    return this.kept(`ticker:${taipeiDay(this.now())}:${symbol}`, TTL.ticker, async () =>
      parseTicker(symbol, await this.get(`intraday/ticker/${encodeURIComponent(symbol)}`, {}, "intraday"), this.stamp()),
    );
  }

  quote(symbol: string, oddLot = false): Promise<Quote> {
    checkSymbol(symbol);
    return this.kept(`quote:${oddLot ? "odd" : "lot"}:${symbol}`, TTL.quote, async () => {
      const t = await this.ticker(symbol);
      const body = await this.get(`intraday/quote/${encodeURIComponent(symbol)}`, { type: oddLot ? "oddlot" : undefined }, "intraday");
      return parseQuote(symbol, body, oddLot, t.boardLotShares, this.stamp());
    });
  }

  intradayCandles(symbol: string, timeframe: IntradayTimeframe, oddLot = false): Promise<Candles> {
    checkSymbol(symbol);
    if (!INTRADAY_TIMEFRAMES.includes(timeframe)) throw new MarketInputError(`Intraday candles come in ${INTRADAY_TIMEFRAMES.join(", ")} minutes.`);
    return this.kept(`candles:${oddLot ? "odd" : "lot"}:${timeframe}:${symbol}`, TTL.intradayCandles, async () => {
      const t = await this.ticker(symbol);
      const body = await this.get(`intraday/candles/${encodeURIComponent(symbol)}`, { timeframe, type: oddLot ? "oddlot" : undefined }, "intraday");
      return parseIntradayCandles(symbol, timeframe, body, oddLot, t.boardLotShares, this.stamp());
    });
  }

  historicalCandles(symbol: string, timeframe: HistoricalTimeframe, from: string, to: string): Promise<Candles> {
    checkSymbol(symbol);
    checkRange(from, to);
    if (!HISTORICAL_TIMEFRAMES.includes(timeframe)) throw new MarketInputError(`Historical candles come as ${HISTORICAL_TIMEFRAMES.join(", ")}.`);
    return this.kept(`history:${timeframe}:${from}:${to}:${symbol}`, TTL.historicalCandles, async () => {
      const query = { timeframe, from, to, fields: "open,high,low,close,volume,turnover,change", sort: "asc" };
      const body = await this.get(`historical/candles/${encodeURIComponent(symbol)}`, query, "historical");
      return parseHistoricalCandles(symbol, timeframe, body, this.stamp());
    });
  }

  private stamp(): string {
    return new Date(this.now()).toISOString();
  }

  /** One GET, asking for a fresh token once if Fugle refuses this one. */
  private async get(path: string, query: Record<string, string | undefined>, bucket: Bucket): Promise<unknown> {
    const url = new URL(`${FUGLE_STOCK_URL}/${path}`);
    for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, v);
    for (let attempt = 0; ; attempt++) {
      const room = await this.o.rateLimit(`fugle:${bucket}`, LIMITS[bucket].limit, LIMITS[bucket].windowMs);
      if (!room.ok) throw new RateLimitedError(bucket === "historical" ? "historical market data" : "market data", room.retryAfterMs);
      const token = await this.o.getToken(attempt > 0);
      let res: Response;
      let text: string;
      try {
        res = await this.fetch(url, { headers: { "X-SDK-TOKEN": token, Accept: "application/json" }, signal: AbortSignal.timeout(this.timeoutMs) });
        text = await res.text();
      } catch (err) {
        const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
        throw new FugleError(timedOut ? "Fugle's market data didn't answer in time." : "Couldn't reach Fugle's market data.");
      }
      let body: unknown;
      try {
        body = text === "" ? undefined : JSON.parse(text);
      } catch {
        body = undefined;
      }
      // Fugle can answer HTTP 200 with an error statusCode in the body
      const inner = typeof body === "object" && body !== null ? (body as Record<string, unknown>).statusCode : undefined;
      const status = res.ok && typeof inner === "number" && inner >= 400 ? inner : res.status;
      if ((status === 401 || status === 403) && attempt === 0) continue;
      if (status === 429) throw new RateLimitedError("market data", 60_000);
      if (status >= 400 || !res.ok) throw new FugleError(describe(status, path, body), status);
      if (body === undefined) throw new FugleError("Fugle's market data answer wasn't JSON.");
      return body;
    }
  }
}

function describe(status: number, path: string, body: unknown): string {
  const raw = typeof body === "object" && body !== null ? (body as Record<string, unknown>).message : undefined;
  const said = typeof raw === "string" ? ` (${raw.replace(/[^\p{L}\p{N} .,:'()-]/gu, "").slice(0, 120)})` : "";
  const symbol = decodeURIComponent(path.split("/").pop() ?? "");
  if (status === 404) return `No market data for ${symbol}: the code is unknown, or nothing traded in that range.${said}`;
  if (status === 401 || status === 403) return `Fugle refused E.SUN's market-data token (${status}): this data may not be included in E.SUN's market-data access.${said}`;
  if (status === 400) return `Fugle didn't accept the request${said}.`;
  return `Fugle's market data failed (${status}). Try again in a moment.${said}`;
}
