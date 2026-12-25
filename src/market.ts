/**
 * Market-data tools: quotes, ticker facts (limit band, day-trade and warning
 * flags) and candles, from Fugle's MarketData API with E.SUN's token, or
 * made-up data in demo mode.
 */
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { demoMode } from "./backend.js";
import { vaultOf, type Env } from "./env.js";
import {
  checkRange,
  FugleClient,
  FugleError,
  HISTORICAL_TIMEFRAMES,
  INTRADAY_TIMEFRAMES,
  MarketInputError,
  taipeiDay,
  type Candle,
  type Candles,
  type HistoricalTimeframe,
  type IntradayTimeframe,
  type Level,
  type MarketSource,
  type Quote,
  type Ticker,
} from "./esun/fugle.js";
import { SessionClient } from "./session.js";
import { fail, guarded, json, ok } from "./tool-result.js";

export interface MarketToolsOptions {
  env: Env;
  origin: string;
}

const READ = { readOnlyHint: true, openWorldHint: true } as const;
const MAX_CANDLES = 200;

let demo: FakeMarket | undefined;

export function marketFor(env: Env): MarketSource {
  if (demoMode(env)) return (demo ??= new FakeMarket());
  const session = new SessionClient(env);
  const vault = vaultOf(env);
  return new FugleClient({ getToken: (fresh) => session.marketDataToken(fresh), rateLimit: (b, l, w) => vault.rateLimit(b, l, w) });
}

export interface StockToday {
  name: string;
  nameEn: string | null;
  /** The trading day it's about: the last one until market data moves on to the next */
  date: string;
  /** Null for a stock without one (emerging) */
  band: { limitUp: number; limitDown: number } | null;
}

/** A stock's name and its last trading day's price band, or null when market data can't say (no key, unknown code, Fugle down). */
export async function stockToday(env: Env, symbol: string): Promise<StockToday | null> {
  try {
    const { name, nameEn, date, limitUp, limitDown } = await marketFor(env).ticker(symbol.toUpperCase());
    return { name, nameEn, date, band: limitUp === null || limitDown === null ? null : { limitUp, limitDown } };
  } catch {
    return null;
  }
}

function marketGuarded(origin: string, run: () => Promise<CallToolResult>) {
  return guarded(origin, async () => {
    try {
      return await run();
    } catch (err) {
      if (err instanceof MarketInputError) return fail(err.message);
      if (err instanceof FugleError) return fail(`Market data: ${err.message}`);
      throw err;
    }
  });
}

function quoteView(q: Quote, t: Ticker) {
  return {
    symbol: q.symbol,
    name: q.name,
    market: q.market,
    session: q.oddLot ? "intraday_odd" : "regular",
    date: q.date,
    lastPrice: q.lastPrice,
    change: q.change,
    changePercent: q.changePercent,
    open: q.open,
    high: q.high,
    low: q.low,
    averagePrice: q.averagePrice,
    previousClose: q.previousClose,
    referencePrice: q.referencePrice ?? t.referencePrice,
    limitUp: t.limitUp,
    limitDown: t.limitDown,
    volumeShares: q.volumeShares,
    tradeValueTwd: q.tradeValueTwd,
    transactions: q.transactions,
    bids: q.bids,
    asks: q.asks,
    lastTrade: q.lastTrade,
    trialMatching: q.trialMatching,
    halted: q.halted,
    atLimitUp: q.atLimitUp,
    atLimitDown: q.atLimitDown,
    closed: q.closed,
    updatedAt: q.updatedAt,
    asOf: q.asOf,
  };
}

function monthsBefore(day: string, months: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - months);
  return d.toISOString().slice(0, 10);
}

const StockCode = z
  .string()
  .regex(/^[0-9A-Za-z]{4,6}$/)
  .transform((s) => s.toUpperCase())
  .describe("Taiwan stock code, e.g. 2884 or 0050");
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("YYYY-MM-DD");

export function registerMarketTools(server: McpServer, { env, origin }: MarketToolsOptions): void {
  const market = () => marketFor(env);

  server.registerTool(
    "esun_quote",
    {
      title: "Quote",
      description:
        "A Taiwan stock's latest price, change, open/high/low, volume (shares), best 5 bids and asks (shares), reference price and today's limit-up/limit-down band. " +
        "Says whether prices are trial matches (試撮), trading is halted, or the market has closed. Data may lag the exchange by a few seconds. " +
        "Set oddLot for the intraday odd-lot book.",
      inputSchema: z.object({ symbol: StockCode, oddLot: z.boolean().default(false).describe("The intraday odd-lot (零股) book instead of whole lots") }),
      annotations: READ,
    },
    ({ symbol, oddLot }) =>
      marketGuarded(origin, async () => {
        const m = market();
        const [t, q] = await Promise.all([m.ticker(symbol), m.quote(symbol, oddLot)]);
        const view = quoteView(q, t);
        return ok(json(view), view);
      }),
  );

  server.registerTool(
    "esun_ticker",
    {
      title: "Stock facts",
      description:
        "Today's facts about a Taiwan stock: name, market, industry, reference price, limit-up/limit-down band, day-trade eligibility, board lot (shares), " +
        "and warning flags (attention 注意股, disposition 處置股 with its matching interval, suspended).",
      inputSchema: z.object({ symbol: StockCode }),
      annotations: READ,
    },
    ({ symbol }) =>
      marketGuarded(origin, async () => {
        const t = await market().ticker(symbol);
        return ok(json(t), { ...t });
      }),
  );

  server.registerTool(
    "esun_candles",
    {
      title: "Candles",
      description:
        "Price candles for a Taiwan stock: today's 1/5/10/15/30/60-minute bars, or daily (D), weekly (W) or monthly (M) bars between two dates under a year apart " +
        "(default: the last 3 months for D, the last year for W and M). Volumes are shares. Returns the most recent rows, up to limit.",
      inputSchema: z.object({
        symbol: StockCode,
        timeframe: z.enum([...INTRADAY_TIMEFRAMES, ...HISTORICAL_TIMEFRAMES]).default("D").describe("Minutes (1, 5, 10, 15, 30, 60, today only), or D, W, M"),
        from: Day.optional(),
        to: Day.optional(),
        limit: z.number().int().min(1).max(MAX_CANDLES).default(60).describe(`Most recent rows to return (up to ${MAX_CANDLES})`),
        oddLot: z.boolean().default(false).describe("Intraday odd-lot bars (minute timeframes only)"),
      }),
      annotations: READ,
    },
    ({ symbol, timeframe, from, to, limit, oddLot }) =>
      marketGuarded(origin, async () => {
        let c: Candles;
        if ((INTRADAY_TIMEFRAMES as readonly string[]).includes(timeframe)) {
          if (from || to) throw new MarketInputError("Minute candles are for today only; leave out from and to, or ask for D, W or M.");
          c = await market().intradayCandles(symbol, timeframe as IntradayTimeframe, oddLot);
        } else {
          if (oddLot) throw new MarketInputError("Odd-lot candles are minute bars for today only.");
          const end = to ?? taipeiDay(Date.now());
          const start = from ?? (timeframe === "D" ? monthsBefore(end, 3) : nextDay(monthsBefore(end, 12)));
          checkRange(start, end);
          c = await market().historicalCandles(symbol, timeframe as HistoricalTimeframe, start, end);
        }
        const rows: Candle[] = c.candles.slice(-limit);
        const out = { symbol: c.symbol, timeframe: c.timeframe, oddLot: c.oddLot, candles: rows, omitted: c.candles.length - rows.length, asOf: c.asOf };
        return ok(json(out), out);
      }),
  );
}

function nextDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

interface FakeStock {
  name: string;
  nameEn: string;
  securityType: string;
  industry: string | null;
  reference: number;
  last: number;
  limitUp: number;
  limitDown: number;
  tick: number;
}

const FAKE_STOCKS: Record<string, FakeStock> = {
  "2884": { name: "玉山金", nameEn: "E.SUN FHC", securityType: "01", industry: "17", reference: 27.7, last: 27.85, limitUp: 30.45, limitDown: 24.95, tick: 0.05 },
  "0050": { name: "元大台灣50", nameEn: "YUANTA/P-shares Taiwan Top 50 ETF", securityType: "24", industry: null, reference: 177, last: 178.5, limitUp: 194.7, limitDown: 159.3, tick: 0.05 },
};
const FAKE_DAY = "2026-12-21";
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Made-up market data for demo mode and tests; anything but 2884 and 0050 is unknown. */
export class FakeMarket implements MarketSource {
  calls: string[] = [];

  private stock(symbol: string): FakeStock {
    const s = FAKE_STOCKS[symbol];
    if (!s) throw new FugleError(`No market data for ${symbol}: the code is unknown, or nothing traded in that range.`, 404);
    return s;
  }

  async ticker(symbol: string): Promise<Ticker> {
    this.calls.push(`ticker:${symbol}`);
    const s = this.stock(symbol);
    return {
      symbol,
      name: s.name,
      nameEn: s.nameEn,
      date: FAKE_DAY,
      kind: "EQUITY",
      exchange: "TWSE",
      market: "TSE",
      industry: s.industry,
      securityType: s.securityType,
      referencePrice: s.reference,
      previousClose: s.reference,
      limitUp: s.limitUp,
      limitDown: s.limitDown,
      canDayTrade: true,
      canBuyFirstDayTrade: true,
      canShortBelowFlatMargin: true,
      canShortBelowFlatSBL: true,
      attention: false,
      disposition: false,
      unusuallyRecommended: false,
      specificAbnormal: false,
      matchingIntervalSeconds: 0,
      status: "NORMAL",
      boardLotShares: 1000,
      currency: "TWD",
      asOf: new Date().toISOString(),
    };
  }

  async quote(symbol: string, oddLot = false): Promise<Quote> {
    this.calls.push(`quote:${symbol}`);
    const s = this.stock(symbol);
    const unit = oddLot ? 1 : 1000;
    const book = (side: 1 | -1, sizes: number[]): Level[] =>
      sizes.map((size, i) => ({ price: round2(s.last + side * (i + (side === 1 ? 0 : 1)) * s.tick), shares: size * unit }));
    return {
      symbol,
      name: s.name,
      date: FAKE_DAY,
      kind: "EQUITY",
      market: "TSE",
      oddLot,
      referencePrice: s.reference,
      previousClose: s.reference,
      lastPrice: s.last,
      change: round2(s.last - s.reference),
      changePercent: round2(((s.last - s.reference) / s.reference) * 100),
      open: s.reference,
      high: round2(s.last + 2 * s.tick),
      low: round2(s.reference - 2 * s.tick),
      averagePrice: round2((s.last + s.reference) / 2),
      volumeShares: (oddLot ? 41 : 18_342) * unit,
      tradeValueTwd: Math.round((oddLot ? 41 : 18_342) * unit * ((s.last + s.reference) / 2)),
      transactions: oddLot ? 120 : 6_210,
      bids: book(-1, [312, 845, 1_204, 640, 980]),
      asks: book(1, [205, 517, 733, 1_102, 460]),
      lastTrade: { price: s.last, shares: 3 * unit, time: `${FAKE_DAY}T11:02:13+08:00` },
      trialMatching: false,
      halted: false,
      atLimitUp: false,
      atLimitDown: false,
      closed: false,
      updatedAt: `${FAKE_DAY}T11:02:13+08:00`,
      asOf: new Date().toISOString(),
    };
  }

  async intradayCandles(symbol: string, timeframe: IntradayTimeframe, oddLot = false): Promise<Candles> {
    this.calls.push(`intradayCandles:${symbol}`);
    const s = this.stock(symbol);
    const minutes = Number(timeframe);
    const candles: Candle[] = [];
    // 09:00 until the made-up "now" of 11:02
    for (let m = 0, i = 0; m <= 122; m += minutes, i++) {
      const open = round2(s.reference + Math.round(Math.sin(i / 3) * 2) * s.tick);
      const close = round2(s.reference + Math.round(Math.sin((i + 1) / 3) * 2 + (m / 122) * 3) * s.tick);
      const hh = String(9 + Math.floor(m / 60)).padStart(2, "0");
      const mm = String(m % 60).padStart(2, "0");
      candles.push({
        time: `${FAKE_DAY}T${hh}:${mm}:00.000+08:00`,
        open,
        high: round2(Math.max(open, close) + s.tick),
        low: round2(Math.min(open, close) - s.tick),
        close,
        volumeShares: (oddLot ? 3 : 150 + ((i * 37) % 200)) * (oddLot ? 1 : 1000),
        averagePrice: round2((s.reference + s.last) / 2),
      });
    }
    return { symbol, timeframe, oddLot, candles, asOf: new Date().toISOString() };
  }

  async historicalCandles(symbol: string, timeframe: HistoricalTimeframe, from: string, to: string): Promise<Candles> {
    this.calls.push(`historicalCandles:${symbol}`);
    const s = this.stock(symbol);
    const candles: Candle[] = [];
    const start = Date.parse(`${from}T00:00:00Z`);
    const end = Date.parse(`${to > FAKE_DAY ? FAKE_DAY : to}T00:00:00Z`);
    let prev = s.reference * 0.92;
    for (let t = start, i = 0; t <= end; t += 86_400_000) {
      const d = new Date(t);
      const day = d.getUTCDay();
      if (day === 0 || day === 6) continue;
      if (timeframe === "W" && day !== 1) continue;
      if (timeframe === "M" && d.getUTCDate() > 7) continue;
      if (timeframe === "M" && candles.at(-1)?.time.slice(0, 7) === d.toISOString().slice(0, 7)) continue;
      i++;
      // drifts up to the reference price by the last day, wobbling a few ticks
      const target = s.reference * (0.92 + (0.08 * (t - start)) / Math.max(1, end - start)) + Math.sin(i) * 4 * s.tick;
      const close = round2(Math.round(target / s.tick) * s.tick);
      const shares = (timeframe === "D" ? 20_000 : timeframe === "W" ? 100_000 : 420_000) * 1000 + ((i * 7919) % 5000) * 1000;
      candles.push({
        time: d.toISOString().slice(0, 10),
        open: round2(prev),
        high: round2(Math.max(prev, close) + s.tick),
        low: round2(Math.min(prev, close) - s.tick),
        close,
        volumeShares: shares,
        turnoverTwd: Math.round(shares * close),
        change: round2(close - prev),
      });
      prev = close;
    }
    if (!candles.length) throw new FugleError(`No market data for ${symbol}: the code is unknown, or nothing traded in that range.`, 404);
    return { symbol, timeframe, oddLot: false, candles, asOf: new Date().toISOString() };
  }
}
