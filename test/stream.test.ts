import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Account } from "../src/account.js";
import { accountFor } from "../src/backend.js";
import type { Env } from "../src/env.js";
import { FakeEsun } from "../src/esun/fake.js";
import { toOrderObject, type OrderRequest } from "../src/esun/rules.js";
import { refreshOrderEvents } from "../src/events.js";
import { execute, preparePlace } from "../src/orders.js";
import { BACKOFF_MAX_MS, EsunStream, inWindow, liveSpans, nextOpen, wakeStream } from "../src/stream.js";
import { DEFAULT_SETTINGS, type Vault } from "../src/vault.js";
import { MemoryStorage } from "./support/memory-storage.js";
import { ORIGIN, testEnv } from "./support/env.js";

const realSetTimeout = globalThis.setTimeout;
const MIN = 60_000;

/** Epoch ms of a Taipei (UTC+8) wall-clock time */
const taipei = (y: number, mo: number, d: number, h: number, mi = 0) => Date.UTC(y, mo - 1, d, h - 8, mi);
const MONDAY_10 = taipei(2026, 12, 21, 10);

const frames = readFileSync("test/fixtures/esun/ws.jsonl", "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l) as { input: string; result: { ok?: boolean } });
const ACK = frames[0]!.input;
const MAT = frames[1]!.input;
/** The fixture's order number replaced by one the fake account hands out */
const forOrder = (frame: string, ordNo: string) => frame.replaceAll("A0001", ordNo);

const BUY: OrderRequest = { symbol: "2884", side: "buy", shares: 2000, price: 25, session: "regular", timeInForce: "ROD", trade: "cash" };

class FakeSocket {
  accepted = false;
  closed = false;
  private listeners = new Map<string, ((e: { data?: unknown }) => void)[]>();
  accept() {
    this.accepted = true;
  }
  addEventListener(type: string, fn: (e: { data?: unknown }) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  close() {
    this.closed = true;
  }
  emit(type: string, data?: unknown) {
    for (const fn of this.listeners.get(type) ?? []) fn({ data });
  }
}

class AlarmStorage extends MemoryStorage {
  alarm: number | null = null;
  async setAlarm(t: number) {
    this.alarm = t;
  }
  async getAlarm() {
    return this.alarm;
  }
  async deleteAlarm() {
    this.alarm = null;
  }
}

/** Real time, for the sealing and storage work a refresh does after its timer fires. */
async function until(cond: () => boolean | Promise<boolean>, what = "condition") {
  for (let i = 0; i < 400; i++) {
    if (await cond()) return;
    await new Promise((r) => realSetTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function setup(at = MONDAY_10, extra: Partial<Env> = {}) {
  vi.setSystemTime(at);
  const fake = new FakeEsun();
  const relogin = vi.fn();
  const ESUN = {
    idFromName: (n: string) => n,
    get: () => ({
      async call(method: string, args: unknown[]) {
        if (method === "streamUrl" && args[0] === true) relogin();
        try {
          return { ok: true, result: await (fake as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[method]!(...args) };
        } catch (err) {
          return { ok: false, error: (err as Error).message };
        }
      },
    }),
  };
  const env = testEnv({ ESUN, ...extra } as unknown as Partial<Env>, () => Date.now());
  const owner = env.VAULT.get(env.VAULT.idFromName("owner")) as unknown as Vault;
  const sockets: FakeSocket[] = [];
  const attempts: number[] = [];
  const urls: string[] = [];
  const upgrade = {
    answer: (): unknown => {
      const ws = new FakeSocket();
      sockets.push(ws);
      return { status: 101, webSocket: ws, body: null };
    },
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("Upgrade")).toBe("websocket");
      urls.push(url);
      attempts.push(Date.now());
      return upgrade.answer();
    }),
  );
  const storage = new AlarmStorage();
  const stream = new EsunStream({ storage } as unknown as DurableObjectState, env);
  const orderReads = () => fake.calls.filter((c) => c === "orders").length;
  const ids = async () => (await owner.events(0, 100)).map((e) => e.eventId);
  const place = async (req = BUY) => (await fake.placeOrder(toOrderObject(req, 1000), "")).ordNo;
  const fire = async (at?: number) => {
    vi.setSystemTime(at ?? storage.alarm!);
    await stream.alarm();
  };
  return { env, fake, owner, stream, storage, sockets, attempts, urls, upgrade, relogin, orderReads, ids, place, fire };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("trading window", () => {
  it("is open on weekdays from 08:30 to 15:05 Taipei time", () => {
    expect(inWindow(taipei(2026, 12, 21, 8, 29))).toBe(false);
    expect(inWindow(taipei(2026, 12, 21, 8, 30))).toBe(true);
    expect(inWindow(taipei(2026, 12, 21, 15, 4))).toBe(true);
    expect(inWindow(taipei(2026, 12, 21, 15, 5))).toBe(false);
    expect(inWindow(taipei(2026, 12, 26, 10))).toBe(false);
    expect(nextOpen(taipei(2026, 12, 21, 20))).toBe(taipei(2026, 12, 22, 8, 30));
    expect(nextOpen(taipei(2026, 12, 25, 20))).toBe(taipei(2026, 12, 28, 8, 30));
  });
});

describe("live orders", () => {
  it("counts an order whose error code is all zeros, E.SUN's code for no error", async () => {
    const fake = new FakeEsun();
    await fake.placeOrder(toOrderObject(BUY, 1000), "");
    const spans = (errCode: string) => liveSpans([{ ...fake.placed[0]!, errCode }], MONDAY_10);
    expect(spans("00000000")).toHaveLength(1);
    expect(spans("")).toHaveLength(1);
    expect(spans("00001234")).toHaveLength(0);
  });
});

describe("the order stream", () => {
  it("connects after an order to the https form of the stream URL", async () => {
    const t = setup();
    await t.place();
    await t.stream.wake("order");
    expect(t.urls).toEqual(["https://example.invalid/ws"]);
    expect(t.sockets[0]!.accepted).toBe(true);
    expect(t.storage.alarm).toBe(MONDAY_10 + MIN);
    expect((await t.stream.status()).connected).toBe(true);
  });

  it("records fixture frames as events with the ids the poller uses, and drops cached reads", async () => {
    const t = setup();
    await t.stream.wake("order");
    const ordNo = await t.place();

    t.sockets[0]!.emit("message", forOrder(ACK, ordNo));
    await vi.advanceTimersByTimeAsync(1_000);
    await until(async () => (await t.ids()).length === 1, "accepted");
    expect(await t.ids()).toEqual([`demo:2026-12-21:${ordNo}:accepted`]);

    await t.owner.cachePut("inventories", "sealed", 3_600_000);
    await t.owner.cachePut("balance", "sealed", 3_600_000);
    const o = t.fake.placed[0]!;
    Object.assign(o, { matQty: 1, matQtyShare: 1000, avgPrice: 25 });
    t.sockets[0]!.emit("message", forOrder(MAT, ordNo));
    await until(async () => (await t.owner.cacheGet("inventories")) === null, "cache drop");
    expect(await t.owner.cacheGet("balance")).toBeNull();
    await vi.advanceTimersByTimeAsync(1_000);
    await until(async () => (await t.ids()).length === 2, "filled");
    expect(await t.ids()).toEqual([`demo:2026-12-21:${ordNo}:accepted`, `demo:2026-12-21:${ordNo}:filled:1000`]);
    const [, filled] = await t.owner.events(0);
    expect(filled!.name).toBe("esun.order_updated");
  });

  it("doesn't record a fill twice when a poll sees it after the stream", async () => {
    const t = setup();
    const ordNo = await t.place();
    await t.stream.wake("order");
    await vi.advanceTimersByTimeAsync(1_000);
    await until(async () => (await t.ids()).length === 1, "accepted");

    Object.assign(t.fake.placed[0]!, { matQty: 1, matQtyShare: 1000, avgPrice: 25 });
    t.sockets[0]!.emit("message", forOrder(MAT, ordNo));
    await vi.advanceTimersByTimeAsync(1_000);
    await until(async () => (await t.ids()).length === 2, "filled");

    vi.setSystemTime(Date.now() + 10_000);
    await refreshOrderEvents(t.env, accountFor(t.env));
    expect(await t.ids()).toEqual([`demo:2026-12-21:${ordNo}:accepted`, `demo:2026-12-21:${ordNo}:filled:1000`]);
  });

  it("doesn't record a fill twice when a poll saw it first, and looks again only a bounded number of times", async () => {
    const t = setup();
    const ordNo = await t.place();
    await t.stream.wake("order");
    await vi.advanceTimersByTimeAsync(1_000);
    await until(async () => (await t.ids()).length === 1, "accepted");

    Object.assign(t.fake.placed[0]!, { matQty: 2, matQtyShare: 2000, avgPrice: 25, celable: "0" });
    vi.setSystemTime(Date.now() + 10_000);
    await refreshOrderEvents(t.env, new Account(t.env, accountFor(t.env).client));
    expect(await t.ids()).toEqual([`demo:2026-12-21:${ordNo}:accepted`, `demo:2026-12-21:${ordNo}:filled:2000`]);

    const before = t.orderReads();
    t.sockets[0]!.emit("message", forOrder(MAT, ordNo));
    for (const ms of [1_000, 3_000, 10_000, 30_000, 60_000]) {
      await vi.advanceTimersByTimeAsync(ms);
      await new Promise((r) => realSetTimeout(r, 30));
    }
    expect(t.orderReads() - before).toBeLessThanOrEqual(3);
    expect(t.orderReads() - before).toBeGreaterThanOrEqual(1);
    expect(await t.ids()).toEqual([`demo:2026-12-21:${ordNo}:accepted`, `demo:2026-12-21:${ordNo}:filled:2000`]);
  });

  it("counts frames it can't read and never throws on them", async () => {
    const t = setup();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await t.stream.wake("order");
    const bad = frames.filter((f) => f.result.ok !== true).map((f) => f.input);
    expect(bad.length).toBeGreaterThan(0);
    const garbage = [...bad, "not json", "{}", '{"data":null}', new TextEncoder().encode("\u0000\u0001").buffer, undefined];
    for (const g of garbage) expect(() => t.sockets[0]!.emit("message", g)).not.toThrow();
    // Readable frames for orders the account doesn't have are fine too
    for (const f of frames.filter((x) => x.result.ok === true)) expect(() => t.sockets[0]!.emit("message", f.input)).not.toThrow();
    expect((await t.stream.status()).badFramesToday).toBe(garbage.length);
    await t.fire(Date.now() + MIN);
    expect((await t.stream.status()).badFramesToday).toBe(garbage.length);
    expect(errors).not.toHaveBeenCalled();
    expect(logs).not.toHaveBeenCalled();
  });

  it("doesn't connect outside trading hours, and after an order then waits for the next open", async () => {
    const saturday = setup(taipei(2026, 12, 26, 10));
    await saturday.place();
    await saturday.stream.wake("order");
    expect(saturday.urls).toEqual([]);
    expect(saturday.storage.alarm).toBe(taipei(2026, 12, 28, 8, 30));
    // At the open the order is still there: connect
    await saturday.fire();
    expect(saturday.urls).toHaveLength(1);

    const evening = setup(taipei(2026, 12, 21, 20));
    await evening.stream.wake("watch");
    expect(evening.urls).toEqual([]);
    expect(evening.storage.alarm).toBeNull();
  });

  /** An order that waits as a pre-order until `trades`, and the clock moved from alarm to alarm. */
  async function waiting(sentAt: number, trades: number, req = BUY) {
    const t = setup(sentAt);
    // At the closing price it can only have been sent with another tool then
    if (req.session === "after_hours") await t.fake.placeOrder(toOrderObject({ ...req, price: undefined }, 1000));
    else await t.place(req);
    const o = t.fake.placed[0]!;
    const read = t.fake.orders.bind(t.fake);
    t.fake.orders = async () => {
      Object.assign(o, Date.now() < trades ? { ordNo: "", preOrdNo: "P0000123", ordStatus: "1" } : { ordNo: "A0001", ordStatus: "2" });
      return read();
    };
    await t.stream.wake("order");
    const runUntil = async (at: number) => {
      while (t.storage.alarm !== null && t.storage.alarm < at) await t.fire();
    };
    return { ...t, o, runUntil };
  }

  it.each([
    [13, 36],
    [14, 0],
    [14, 49],
    [14, 58],
    [20, 0],
  ])("watches an order sent at %i:%i, after its session, on the next day", async (h, m) => {
    const tuesday = taipei(2026, 12, 22, 8, 30);
    const t = await waiting(taipei(2026, 12, 21, h, m), tuesday);
    await t.runUntil(tuesday);
    expect(t.storage.alarm).toBe(tuesday);
    await t.fire();
    expect((await t.stream.status()).connected).toBe(true);
    await t.runUntil(taipei(2026, 12, 25, 0));
    expect(t.storage.alarm).toBeNull();
  });

  it.each([
    ["regular", 10],
    ["intraday_odd", 10],
    ["emerging", 10],
    ["after_hours_odd", 14],
    ["after_hours", 14],
  ] as const)("records the fill of an order sent before a holiday, on the day it trades: %s", async (session, hour) => {
    // Friday 2027-01-01 is a holiday
    const monday = taipei(2027, 1, 4, 8, 30);
    const t = await waiting(taipei(2026, 12, 31, 20), monday, { ...BUY, session, shares: session.endsWith("odd") ? 100 : 2000 });
    await t.runUntil(monday);
    expect(t.storage.alarm).toBe(monday);
    await t.runUntil(taipei(2027, 1, 4, hour, 20));
    Object.assign(t.o, { matQtyShare: t.o.orgQtyShare });
    await t.runUntil(taipei(2027, 1, 7, 0));
    expect((await t.ids()).filter((id) => id.includes(":filled:"))).toHaveLength(1);
    expect(t.storage.alarm).toBeNull();
  });

  it("stops looking for an order that waits once it's cancelled", async () => {
    const t = await waiting(taipei(2026, 12, 21, 14), taipei(2026, 12, 22, 8, 30));
    Object.assign(t.o, { celQtyShare: 2000 });
    await t.runUntil(taipei(2026, 12, 23, 0));
    expect(t.storage.alarm).toBeNull();
    expect(t.sockets.every((ws) => ws.closed)).toBe(true);
  });

  it("waits through demo mode with the real account's order, without asking for anything", async () => {
    const tuesday = taipei(2026, 12, 22, 8, 30);
    const t = await waiting(taipei(2026, 12, 21, 20), tuesday);
    t.env.ESUN_DEMO = "1";
    const asked = t.fake.calls.length;
    await t.fire();
    await t.runUntil(tuesday + 60 * MIN);
    expect(t.fake.calls).toHaveLength(asked);
    expect(t.urls).toEqual([]);
    delete t.env.ESUN_DEMO;
    await t.fire();
    expect((await t.stream.status()).connected).toBe(true);
    Object.assign(t.o, { matQtyShare: 2000 });
    await t.runUntil(taipei(2026, 12, 23, 0));
    expect((await t.ids()).filter((id) => id.includes(":filled:"))).toHaveLength(1);
  });

  it("stays asleep when nothing is open once the grace after an order is over", async () => {
    const t = setup();
    await t.stream.wake("watch");
    expect(t.urls).toEqual([]);
    expect(t.storage.alarm).toBeNull();
  });

  it("stops at the close, or sleeps until a later session's orders trade", async () => {
    const t = setup(taipei(2026, 12, 21, 13));
    await t.place();
    await t.place({ ...BUY, shares: 500, session: "after_hours_odd" });
    await t.stream.wake("order");
    expect(t.sockets).toHaveLength(1);

    await t.fire(taipei(2026, 12, 21, 13, 20));
    expect((await t.stream.status()).connected).toBe(true);

    await t.fire(taipei(2026, 12, 21, 13, 36));
    expect(t.sockets.every((ws) => ws.closed)).toBe(true);
    expect((await t.stream.status()).connected).toBe(false);
    expect(t.storage.alarm).toBe(taipei(2026, 12, 21, 13, 40));

    const opened = t.sockets.length;
    await t.fire();
    expect(t.sockets).toHaveLength(opened + 1);
    await t.fire(taipei(2026, 12, 21, 14, 36));
    expect(t.sockets.at(-1)!.closed).toBe(true);
    expect(t.storage.alarm).toBeNull();
  });

  it("stops when the last open order is done", async () => {
    const t = setup();
    await t.place();
    await t.stream.wake("order");
    await t.fire(MONDAY_10 + 16 * MIN);
    expect((await t.stream.status()).connected).toBe(true);
    Object.assign(t.fake.placed[0]!, { celQty: 2, celQtyShare: 2000, celable: "0" });
    await t.fire(MONDAY_10 + 22 * MIN);
    expect(t.sockets[0]!.closed).toBe(true);
    expect(t.storage.alarm).toBeNull();
  });

  it("reconnects after a close with a short backoff", async () => {
    const t = setup();
    await t.place();
    await t.stream.wake("order");
    t.sockets[0]!.emit("close");
    await until(() => t.storage.alarm !== MONDAY_10 + MIN, "rescheduled");
    expect(t.storage.alarm! - MONDAY_10).toBeLessThanOrEqual(2_000);
    await t.fire();
    expect(t.sockets).toHaveLength(2);
  });

  it("reconnects when the socket has been silent for ten minutes", async () => {
    const t = setup();
    await t.place();
    await t.stream.wake("order");
    await t.fire(MONDAY_10 + 5 * MIN);
    expect(t.sockets).toHaveLength(1);
    await t.fire(MONDAY_10 + 10 * MIN);
    expect(t.sockets[0]!.closed).toBe(true);
    expect(t.sockets).toHaveLength(2);
  });

  it("backs off between failed connections, bounded per attempt and per hour", async () => {
    const t = setup();
    t.upgrade.answer = () => ({ status: 503, webSocket: null, body: null });
    await t.place();
    await t.stream.wake("order");
    const end = MONDAY_10 + 2 * 60 * MIN;
    while (t.storage.alarm !== null && t.storage.alarm < end) await t.fire();
    const gaps = t.attempts.slice(1).map((a, i) => a - t.attempts[i]!);
    expect(t.attempts.length).toBeGreaterThan(10);
    for (const [i, g] of gaps.slice(0, 15).entries()) {
      expect(g).toBeLessThanOrEqual(BACKOFF_MAX_MS);
      if (i > 0 && gaps[i - 1]! < 0.8 * BACKOFF_MAX_MS) expect(g).toBeGreaterThan(gaps[i - 1]!);
    }
    for (const a of t.attempts) expect(t.attempts.filter((b) => b >= a && b < a + 60 * MIN).length).toBeLessThanOrEqual(20);
  });

  it("asks for a new login when the stream refuses the token, at most every half hour", async () => {
    const t = setup();
    t.upgrade.answer = () => ({ status: 401, webSocket: null, body: null });
    await t.place();
    await t.stream.wake("order");
    expect(t.relogin).toHaveBeenCalledTimes(1);
    while (t.storage.alarm !== null && t.storage.alarm < MONDAY_10 + 29 * MIN) await t.fire();
    expect(t.attempts.length).toBeGreaterThan(3);
    expect(t.relogin).toHaveBeenCalledTimes(1);
    while (t.storage.alarm !== null && t.storage.alarm < MONDAY_10 + 45 * MIN) await t.fire();
    expect(t.relogin).toHaveBeenCalledTimes(2);
  });

  /** The work an alarm or a closed socket starts goes on in real time. */
  const settle = () => new Promise((r) => realSetTimeout(r, 15));

  it.each([1, 2, 60])("reads open orders at least every six minutes when connections last %i minutes", async (life) => {
    const t = setup();
    await t.place();
    await t.stream.wake("order");
    let lastRead = Date.now();
    let reads = t.orderReads();
    let longest = 0;
    let opened = Date.now();
    let sockets = t.sockets.length;
    for (;;) {
      const closes = (await t.stream.status()).connected ? opened + life * MIN : Infinity;
      const next = Math.min(closes, t.storage.alarm ?? Infinity);
      if (next > MONDAY_10 + 90 * MIN) break;
      if (closes <= next) {
        vi.setSystemTime(closes);
        t.sockets.at(-1)!.emit("close");
      } else await t.fire(Math.max(Date.now(), next));
      await settle();
      if (t.sockets.length > sockets) opened = Date.now();
      sockets = t.sockets.length;
      if (t.orderReads() > reads) {
        longest = Math.max(longest, Date.now() - lastRead);
        lastRead = Date.now();
        reads = t.orderReads();
      } else if ((await t.stream.status()).connected) lastRead = Math.max(lastRead, Math.min(Date.now(), MONDAY_10 + 15 * MIN));
    }
    expect(Math.max(longest, Date.now() - lastRead)).toBeLessThanOrEqual(6 * MIN);
  });

  /** An emerging-board order that fills at 14:59 while the stream can't connect. */
  async function fillsJustBeforeTheClose() {
    const t = setup(taipei(2026, 12, 21, 14, 52));
    t.upgrade.answer = () => ({ status: 503, webSocket: null, body: null });
    const ordNo = await t.place();
    const order = t.fake.placed[0]!;
    order.apCode = "4";
    await t.stream.wake("order");
    const runUntil = async (at: number) => {
      while (t.storage.alarm !== null && t.storage.alarm < at) await t.fire(Math.max(Date.now(), t.storage.alarm));
    };
    await runUntil(taipei(2026, 12, 21, 14, 59));
    vi.setSystemTime(taipei(2026, 12, 21, 14, 59));
    Object.assign(order, { matQty: 2, matQtyShare: 2000 });
    return { ...t, ordNo, runUntil };
  }

  it("records the last fill before it sleeps, without a socket", async () => {
    const t = await fillsJustBeforeTheClose();
    await t.runUntil(taipei(2026, 12, 21, 18));
    expect(await t.ids()).toContain(`demo:2026-12-21:${t.ordNo}:filled:2000`);
  });

  it("looks again after the close until E.SUN answers, for a quarter of an hour at most", async () => {
    const t = await fillsJustBeforeTheClose();
    const orders = t.fake.orders.bind(t.fake);
    t.fake.orders = async () => {
      if (Date.now() < taipei(2026, 12, 21, 15, 10)) throw new Error("down");
      return orders();
    };
    await t.runUntil(taipei(2026, 12, 21, 18));
    expect(await t.ids()).toContain(`demo:2026-12-21:${t.ordNo}:filled:2000`);

    const down = await fillsJustBeforeTheClose();
    let last = 0;
    down.fake.orders = async () => {
      last = Date.now();
      throw new Error("down");
    };
    await down.runUntil(taipei(2026, 12, 21, 18));
    expect(last).toBeGreaterThan(taipei(2026, 12, 21, 15, 10));
    expect(last).toBeLessThan(taipei(2026, 12, 21, 15, 25));
  });

  it("looks again after a session's close when the rate limit left only an older answer", async () => {
    const t = setup(taipei(2026, 12, 21, 13));
    const ordNo = await t.place();
    await t.stream.wake("order");
    await t.fire(taipei(2026, 12, 21, 13, 32));
    vi.setSystemTime(taipei(2026, 12, 21, 13, 35));
    Object.assign(t.fake.placed[0]!, { matQty: 2, matQtyShare: 2000 });
    for (let i = 0; i < 10; i++) await t.owner.rateLimit("esun:orders", 10, MIN);
    await t.fire(taipei(2026, 12, 21, 13, 35) + 30_000);
    expect(t.storage.alarm).toBe(taipei(2026, 12, 21, 13, 36) + 30_000);
    await t.fire();
    expect(await t.ids()).toContain(`demo:2026-12-21:${ordNo}:filled:2000`);
    expect(t.storage.alarm).toBeNull();
  });

  it("asks E.SUN again at each look after a frame, not the cache", async () => {
    const t = setup();
    const ordNo = await t.place();
    await t.stream.wake("order");
    await vi.advanceTimersByTimeAsync(1_100);
    await settle();
    vi.setSystemTime(Date.now() + 20_000);
    const before = t.orderReads();
    t.sockets[0]!.emit("message", forOrder(ACK, ordNo));
    const reads: number[] = [];
    for (const ms of [1_100, 3_100, 10_100]) {
      await vi.advanceTimersByTimeAsync(ms);
      await settle();
      reads.push(t.orderReads() - before);
    }
    expect(reads).toEqual([1, 2, 3]);
  });

  it("never connects in demo mode", async () => {
    const t = setup(MONDAY_10, { ESUN_DEMO: "1" });
    await t.stream.wake("order");
    expect(t.urls).toEqual([]);
  });
});

describe("wakeStream", () => {
  function withStream(orders: "on" | "off") {
    vi.setSystemTime(MONDAY_10);
    const wake = vi.fn(async () => undefined);
    const get = vi.fn(() => ({ wake }));
    const env = testEnv({ STREAM: { idFromName: (n: string) => n, get } } as unknown as Partial<Env>, () => Date.now());
    const client = new FakeEsun();
    const account = new Account(env, client);
    return { env, wake, get, account, ready: env.VAULT.get(env.VAULT.idFromName("owner")).saveSettings({ ...DEFAULT_SETTINGS, orders }) };
  }

  it("wakes the stream after an order was sent", async () => {
    const w = withStream("on");
    await w.ready;
    const p = await preparePlace(w.env, ORIGIN, w.account, BUY);
    expect((await execute(w.env, w.account, p.id)).status).toBe("sent");
    expect(w.get).toHaveBeenCalledWith("owner", { locationHint: "apac-ne" });
    expect(w.wake).toHaveBeenCalledWith("order");
  });

  it("doesn't wake it when nothing was sent", async () => {
    const w = withStream("off");
    await w.ready;
    const p = await preparePlace(w.env, ORIGIN, w.account, BUY);
    expect((await execute(w.env, w.account, p.id)).status).toBe("refused");
    expect(w.wake).not.toHaveBeenCalled();
  });

  it("can't make an order fail when the stream is unavailable", async () => {
    vi.setSystemTime(MONDAY_10);
    const env = testEnv({}, () => Date.now());
    await env.VAULT.get(env.VAULT.idFromName("owner")).saveSettings({ ...DEFAULT_SETTINGS, orders: "on" });
    const account = new Account(env, new FakeEsun());
    const p = await preparePlace(env, ORIGIN, account, BUY);
    expect((await execute(env, account, p.id)).status).toBe("sent");
  });

  it("is sent by watching clients only in trading hours and at most once a minute", async () => {
    const w = withStream("on");
    vi.setSystemTime(taipei(2026, 12, 21, 20));
    await wakeStream(w.env, "watch");
    expect(w.wake).not.toHaveBeenCalled();
    vi.setSystemTime(MONDAY_10 + 7 * MIN);
    await wakeStream(w.env, "watch");
    await wakeStream(w.env, "watch");
    expect(w.wake).toHaveBeenCalledTimes(1);
    expect(w.wake).toHaveBeenCalledWith("watch");
  });

  it("does nothing in demo mode", async () => {
    const wake = vi.fn(async () => undefined);
    const env = testEnv({ ESUN_DEMO: "1", STREAM: { idFromName: (n: string) => n, get: () => ({ wake }) } } as unknown as Partial<Env>);
    await wakeStream(env);
    expect(wake).not.toHaveBeenCalled();
  });
});
