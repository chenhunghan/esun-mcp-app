import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler, type AuthInfo } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Account, RateLimitedError } from "../src/account.js";
import type { Env } from "../src/env.js";
import { FakeEsun } from "../src/esun/fake.js";
import { FugleClient, FugleError, LIMITS, MarketInputError, TtlCache, type FugleClientOptions } from "../src/esun/fugle.js";
import { stockToday } from "../src/market.js";
import { createServer } from "../src/server.js";
import { Vault } from "../src/vault.js";
import { MemoryStorage } from "./support/memory-storage.js";
import { ORIGIN, testEnv } from "./support/env.js";

const TICKER_2884 = {
  date: "2026-12-21",
  type: "EQUITY",
  exchange: "TWSE",
  market: "TSE",
  symbol: "2884",
  name: "玉山金",
  referencePrice: 27.7,
  previousClose: 27.7,
  limitUpPrice: 30.45,
  limitDownPrice: 24.95,
  canDayTrade: true,
  canBuyDayTrade: true,
  isAttention: false,
  isDisposition: false,
  matchingInterval: 0,
  securityStatus: "NORMAL",
  boardLot: 1000,
  tradingCurrency: "TWD",
};

const QUOTE_2884 = {
  date: "2026-12-21",
  type: "EQUITY",
  exchange: "TWSE",
  market: "TSE",
  symbol: "2884",
  name: "玉山金",
  referencePrice: 27.7,
  openPrice: 27.7,
  highPrice: 27.95,
  lowPrice: 27.6,
  avgPrice: 27.8,
  change: 0.15,
  changePercent: 0.54,
  lastPrice: 27.85,
  lastSize: 12,
  bids: [{ price: 27.8, size: 312 }],
  asks: [{ price: 27.85, size: 205 }],
  total: { tradeValue: 509907600, tradeVolume: 18342, transaction: 6210, time: 1797829333000000 },
  lastTrade: { bid: 27.8, ask: 27.85, price: 27.85, size: 12, time: 1797829333000000, serial: 1 },
  tradingHalt: { isHalted: false, time: 0 },
  isTrial: false,
  isClose: false,
  lastUpdated: 1797829333000000,
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

interface Setup {
  routes?: Record<string, (req: Request, n: number) => Response | Promise<Response>>;
  rateLimit?: FugleClientOptions["rateLimit"];
  now?: () => number;
  timeoutMs?: number;
}

/** A FugleClient over a fake fetch that answers by path, recording requests and the tokens asked for. */
function client(s: Setup = {}) {
  const requests: Request[] = [];
  const tokens: boolean[] = [];
  const counts = new Map<string, number>();
  const routes = s.routes ?? {};
  const vault = new Vault(new MemoryStorage(), s.now);
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    requests.push(req);
    const path = new URL(req.url).pathname.replace("/marketdata/v1.0/stock/", "");
    const n = (counts.get(path) ?? 0) + 1;
    counts.set(path, n);
    const route = routes[path];
    return route ? route(req, n) : json({ statusCode: 404, message: "Resource Not Found" }, 404);
  });
  const c = new FugleClient({
    getToken: async (fresh) => {
      tokens.push(fresh);
      return fresh ? "TOKEN-2" : "TOKEN-1";
    },
    rateLimit: s.rateLimit ?? ((b, l, w) => vault.rateLimit(b, l, w)),
    fetch: fetch as unknown as typeof globalThis.fetch,
    cache: new TtlCache(300, s.now),
    now: s.now,
    timeoutMs: s.timeoutMs,
  });
  return { c, requests, tokens, fetch };
}

it("a stock's facts reach the next question when the first one never gets them, and a late answer doesn't replace a newer one", async () => {
  const facts = { ...TICKER_2884, symbol: "1216", name: "older" };
  let asked = 0;
  let late!: (r: Response) => void;
  const fetch = async () => (++asked === 1 ? new Promise<Response>((r) => (late = r)) : json({ ...facts, name: "newer" }));
  // As in the server: a client for each question, over what all of them share
  const question = () => new FugleClient({ getToken: async () => "TOKEN", rateLimit: async () => ({ ok: true }), fetch: fetch as typeof globalThis.fetch });
  const first = question().ticker("1216");
  await vi.waitFor(() => expect(asked).toBe(1));
  expect((await question().ticker("1216")).name).toBe("newer");
  late(json(facts));
  expect((await first).name).toBe("older");
  expect((await question().ticker("1216")).name).toBe("newer");
  expect(asked).toBe(2);
});

describe("Fugle client", () => {
  it("sends E.SUN's token as X-SDK-TOKEN to Fugle's stock API", async () => {
    const { c, requests } = client({ routes: { "intraday/ticker/2884": () => json(TICKER_2884) } });
    const t = await c.ticker("2884");
    expect(requests[0]!.url).toBe("https://api.fugle.tw/marketdata/v1.0/stock/intraday/ticker/2884");
    expect(requests[0]!.headers.get("X-SDK-TOKEN")).toBe("TOKEN-1");
    expect(t).toMatchObject({ name: "玉山金", referencePrice: 27.7, limitUp: 30.45, limitDown: 24.95, canDayTrade: true, boardLotShares: 1000, disposition: false });
  });

  it("asks for a fresh token once when Fugle refuses one", async () => {
    const { c, requests, tokens } = client({
      routes: { "intraday/ticker/2884": (req) => (req.headers.get("X-SDK-TOKEN") === "TOKEN-2" ? json(TICKER_2884) : json({ message: "Unauthorized" }, 401)) },
    });
    await expect(c.ticker("2884")).resolves.toMatchObject({ symbol: "2884" });
    expect(tokens).toEqual([false, true]);
    expect(requests).toHaveLength(2);
  });

  it("also retries when Fugle reports 401 inside a 200 answer", async () => {
    const { c, tokens } = client({ routes: { "intraday/ticker/2884": (_r, n) => (n === 1 ? json({ statusCode: 401, message: "Unauthorized" }) : json(TICKER_2884)) } });
    await expect(c.ticker("2884")).resolves.toMatchObject({ symbol: "2884" });
    expect(tokens).toEqual([false, true]);
  });

  it("gives up after the fresh token is refused too", async () => {
    const { c, requests } = client({ routes: { "intraday/ticker/2884": () => json({ message: "Forbidden" }, 403) } });
    const err = await c.ticker("2884").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FugleError);
    expect((err as FugleError).status).toBe(403);
    expect(requests).toHaveLength(2);
  });

  it("reports quote volumes and book sizes in shares (Fugle counts lots for whole-lot stocks)", async () => {
    const { c } = client({ routes: { "intraday/ticker/2884": () => json(TICKER_2884), "intraday/quote/2884": () => json(QUOTE_2884) } });
    const q = await c.quote("2884");
    expect(q.volumeShares).toBe(18_342_000);
    expect(q.bids).toEqual([{ price: 27.8, shares: 312_000 }]);
    expect(q.asks).toEqual([{ price: 27.85, shares: 205_000 }]);
    expect(q.lastTrade).toEqual({ price: 27.85, shares: 12_000, time: "2026-12-21T13:02:13+08:00" });
    expect(q.lastPrice).toBe(27.85);
  });

  it("keeps odd-lot and emerging-board sizes, which Fugle already counts in shares", async () => {
    const esb = { ...QUOTE_2884, symbol: "6999", market: "ESB" };
    const { c, requests } = client({
      routes: {
        "intraday/ticker/2884": () => json(TICKER_2884),
        "intraday/quote/2884": () => json(QUOTE_2884),
        "intraday/ticker/6999": () => json({ ...TICKER_2884, symbol: "6999", market: "ESB" }),
        "intraday/quote/6999": () => json(esb),
      },
    });
    const odd = await c.quote("2884", true);
    expect(new URL(requests.at(-1)!.url).searchParams.get("type")).toBe("oddlot");
    expect(odd.volumeShares).toBe(18_342);
    expect((await c.quote("6999")).bids[0]!.shares).toBe(312);
  });

  it("keeps daily candle volumes as shares and intraday candle volumes as lots × 1000", async () => {
    const { c, requests } = client({
      routes: {
        "intraday/ticker/2884": () => json(TICKER_2884),
        "intraday/candles/2884": () =>
          json({ ...QUOTE_2884, timeframe: "5", data: [{ date: "2026-12-21T09:05:00.000+08:00", open: 27.7, high: 27.8, low: 27.7, close: 27.75, volume: 150, average: 27.74 }] }),
        "historical/candles/2884": () =>
          json({ symbol: "2884", type: "EQUITY", exchange: "TWSE", market: "TSE", timeframe: "D", data: [{ date: "2026-12-18", open: 27.5, high: 27.8, low: 27.4, close: 27.7, volume: 20_312_000, turnover: 561_000_000, change: 0.2 }] }),
      },
    });
    const m = await c.intradayCandles("2884", "5");
    expect(m.candles[0]!.volumeShares).toBe(150_000);
    const d = await c.historicalCandles("2884", "D", "2026-12-01", "2026-12-18");
    expect(d.candles[0]).toMatchObject({ time: "2026-12-18", volumeShares: 20_312_000, turnoverTwd: 561_000_000 });
    const url = new URL(requests.at(-1)!.url);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ timeframe: "D", from: "2026-12-01", to: "2026-12-18" });
  });

  it("refuses answers of the wrong shape instead of returning half of them", async () => {
    const cases: [string, unknown][] = [
      ["missing name", { ...QUOTE_2884, name: undefined }],
      ["text price", { ...QUOTE_2884, lastPrice: "27.85" }],
      ["book not a list", { ...QUOTE_2884, bids: { price: 1 } }],
      ["other symbol", { ...QUOTE_2884, symbol: "2330" }],
      ["not an object", [1, 2]],
    ];
    for (const [what, body] of cases) {
      const { c } = client({ routes: { "intraday/ticker/2884": () => json(TICKER_2884), "intraday/quote/2884": () => json(body) } });
      await expect(c.quote("2884"), what).rejects.toBeInstanceOf(FugleError);
    }
    const { c } = client({ routes: { "intraday/ticker/2884": () => new Response("<html>oops</html>", { status: 200 }) } });
    await expect(c.ticker("2884")).rejects.toThrow(/JSON/);
  });

  it("refuses bad symbols and ranges before asking Fugle", async () => {
    const { c, fetch } = client();
    for (const s of ["../x", "28", "2884/../x", "abcd"]) expect(() => c.ticker(s), s).toThrow(MarketInputError);
    expect(() => c.historicalCandles("2884", "D", "2025-12-18", "2026-12-18")).toThrow(/less than one year/);
    expect(() => c.historicalCandles("2884", "D", "2026-12-18", "2026-12-01")).toThrow(/after/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("explains an unknown symbol", async () => {
    const { c } = client();
    await expect(c.ticker("9999")).rejects.toThrow(/No market data for 9999/);
  });

  it("stops at its rate limit without asking Fugle, and passes on Fugle's own 429", async () => {
    const refused = client({ rateLimit: async () => ({ ok: false, retryAfterMs: 30_000 }) });
    const err = await refused.c.ticker("2884").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect((err as Error).message).toMatch(/30 seconds/);
    expect(refused.fetch).not.toHaveBeenCalled();

    const busy = client({ routes: { "intraday/ticker/2884": () => json({ status: 429, message: "Rate limit exceeded" }, 429) } });
    await expect(busy.c.ticker("2884")).rejects.toBeInstanceOf(RateLimitedError);
  });

  it("keeps under E.SUN's historical limit with the vault's sliding window", async () => {
    let now = Date.parse("2026-12-21T02:00:00Z");
    const { c, fetch } = client({
      now: () => now,
      routes: { "historical/candles/2884": () => json({ symbol: "2884", exchange: "TWSE", timeframe: "D", data: [] }) },
    });
    const day = (i: number) => `2026-11-${String(i + 1).padStart(2, "0")}`;
    for (let i = 0; i < LIMITS.historical.limit; i++) await c.historicalCandles("2884", "D", i < 28 ? day(i) : "2026-10-01", i < 28 ? "2026-12-01" : `2026-12-${String(i - 26).padStart(2, "0")}`);
    expect(fetch).toHaveBeenCalledTimes(LIMITS.historical.limit);
    await expect(c.historicalCandles("2884", "D", "2026-09-01", "2026-12-01")).rejects.toBeInstanceOf(RateLimitedError);
    now += LIMITS.historical.windowMs;
    await expect(c.historicalCandles("2884", "D", "2026-09-01", "2026-12-01")).resolves.toMatchObject({ candles: [] });
  });

  it("reuses a quote for a few seconds and the ticker for the day", async () => {
    let now = Date.parse("2026-12-21T02:00:00Z");
    const { c, requests } = client({ now: () => now, routes: { "intraday/ticker/2884": () => json(TICKER_2884), "intraday/quote/2884": () => json(QUOTE_2884) } });
    await Promise.all([c.quote("2884"), c.ticker("2884"), c.quote("2884")]);
    expect(requests.map((r) => new URL(r.url).pathname.split("/")[5])).toEqual(["ticker", "quote"]);
    now += 4_000;
    await c.quote("2884");
    expect(requests.map((r) => new URL(r.url).pathname.split("/")[5])).toEqual(["ticker", "quote", "quote"]);
  });

  it("gives up on a slow answer", async () => {
    const { c } = client({
      timeoutMs: 20,
      routes: {
        "intraday/ticker/2884": (req) =>
          new Promise<Response>((_, reject) => req.signal.addEventListener("abort", () => reject(req.signal.reason as Error))),
      },
    });
    await expect(c.ticker("2884")).rejects.toThrow(/in time/);
  });
});

const QUIET = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const authInfo: AuthInfo = { token: "t", clientId: "test-client", scopes: [], extra: { sub: "owner" } };

/** ESUN binding whose session hands out a market-data token, or says no key is set up. */
function esunStub(token: string | null): Env["ESUN"] {
  const session = {
    marketDataToken: async () => (token ? { ok: true, result: token } : { ok: false, error: "not configured", notConfigured: true }),
  };
  return { idFromName: (n: string) => n, get: () => session } as unknown as Env["ESUN"];
}

async function connect(extra: Partial<Env>) {
  const env = testEnv(extra);
  const account = new Account(env, new FakeEsun());
  const handler = createMcpHandler(() => createServer({ env, origin: ORIGIN, account, version: "test", updatesLink: null }), { logger: QUIET });
  const transport = new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
    fetch: (url, init) => handler.fetch(new Request(url, init), { authInfo }),
  });
  const client = new Client({ name: "test", version: "1" });
  await client.connect(transport);
  return { client, env };
}

const text = (r: { content?: unknown }) => (r.content as { type: string; text: string }[])[0]!.text;

describe("market tools (demo data)", () => {
  it("quotes a holding with its limit band, in shares", async () => {
    const { client } = await connect({ ESUN_DEMO: "1" });
    const r = await client.callTool({ name: "esun_quote", arguments: { symbol: "2884" } });
    expect(r.isError).toBeFalsy();
    const q = r.structuredContent as Record<string, unknown> & { bids: { shares: number }[] };
    expect(q).toMatchObject({ symbol: "2884", lastPrice: 27.85, referencePrice: 27.7, limitUp: 30.45, limitDown: 24.95, session: "regular" });
    expect(q.bids).toHaveLength(5);
    expect(q.bids.every((b) => b.shares % 1000 === 0)).toBe(true);
    expect(typeof q.asOf).toBe("string");
    expect(JSON.parse(text(r))).toMatchObject({ symbol: "2884", limitUp: 30.45 });
  });

  it("describes a ticker and lists candles, capped", async () => {
    const { client } = await connect({ ESUN_DEMO: "1" });
    const t = await client.callTool({ name: "esun_ticker", arguments: { symbol: "0050" } });
    expect(t.structuredContent).toMatchObject({ name: "元大台灣50", limitUp: 194.7, limitDown: 159.3, boardLotShares: 1000 });

    const d = await client.callTool({ name: "esun_candles", arguments: { symbol: "0050", timeframe: "D", from: "2026-09-22", to: "2026-12-21", limit: 10 } });
    const day = d.structuredContent as { candles: { time: string; volumeShares: number }[]; omitted: number };
    expect(day.candles).toHaveLength(10);
    expect(day.omitted).toBeGreaterThan(0);
    expect(day.candles.at(-1)!.time).toBe("2026-12-21");

    const m = await client.callTool({ name: "esun_candles", arguments: { symbol: "2884", timeframe: "15" } });
    expect((m.structuredContent as { candles: unknown[] }).candles.length).toBeGreaterThan(5);
  });

  it("turns bad requests into friendly errors", async () => {
    const { client } = await connect({ ESUN_DEMO: "1" });
    const unknown = await client.callTool({ name: "esun_quote", arguments: { symbol: "9999" } });
    expect(unknown.isError).toBe(true);
    expect(text(unknown)).toMatch(/No market data for 9999/);
    const range = await client.callTool({ name: "esun_candles", arguments: { symbol: "2884", timeframe: "D", from: "2025-01-01", to: "2026-06-01" } });
    expect(text(range)).toMatch(/less than one year/);
    const minutes = await client.callTool({ name: "esun_candles", arguments: { symbol: "2884", timeframe: "5", from: "2026-12-01" } });
    expect(text(minutes)).toMatch(/today only/);
  });

  it("gives the name and limit band to the order flow, or null", async () => {
    const env = testEnv({ ESUN_DEMO: "1" });
    await expect(stockToday(env, "2884")).resolves.toEqual({ name: "玉山金", nameEn: "E.SUN FHC", date: "2026-12-21", band: { limitUp: 30.45, limitDown: 24.95 } });
    await expect(stockToday(env, "9999")).resolves.toBeNull();
    await expect(stockToday(testEnv({ ESUN: esunStub(null) }), "2884")).resolves.toBeNull();
  });
});

describe("market tools (Fugle)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends the owner to the setup page when no E.SUN key is saved", async () => {
    const { client } = await connect({ ESUN: esunStub(null) });
    const r = await client.callTool({ name: "esun_ticker", arguments: { symbol: "2884" } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain(`${ORIGIN}/setup`);
  });

  it("reads Fugle with the session's token", async () => {
    const seen: string[] = [];
    const ticker = { ...TICKER_2884, symbol: "2890", name: "永豐金" };
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      seen.push(`${new URL(req.url).pathname} ${req.headers.get("X-SDK-TOKEN")}`);
      return json(ticker);
    });
    const { client } = await connect({ ESUN: esunStub("MDTOKEN") });
    const r = await client.callTool({ name: "esun_ticker", arguments: { symbol: "2890" } });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ symbol: "2890", name: "永豐金", limitUp: 30.45 });
    expect(seen).toEqual(["/marketdata/v1.0/stock/intraday/ticker/2890 MDTOKEN"]);
  });
});
