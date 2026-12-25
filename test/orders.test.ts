import { afterEach, describe, expect, it, vi } from "vitest";
import { Account, POLICIES } from "../src/account.js";
import { Sealer } from "../src/crypto.js";
import { encryptionKey, vaultOf } from "../src/env.js";
import { EsunError, NotConfiguredError } from "../src/esun/client.js";
import { FakeEsun } from "../src/esun/fake.js";
import { readEvents, recordOrderChanges } from "../src/events.js";
import { orders } from "../src/format.js";
import { marketFor } from "../src/market.js";
import { decline, describeTicket, execute, prepareCancel, prepareChangePrice, preparePlace, ticketOutcome } from "../src/orders.js";
import type { OrderRequest } from "../src/esun/rules.js";
import { DEFAULT_SETTINGS } from "../src/vault.js";
import { ORIGIN, testEnv } from "./support/env.js";

const BUY: OrderRequest = { symbol: "2884", side: "buy", shares: 2000, price: 25, session: "regular", timeInForce: "ROD", trade: "cash" };

async function setup(orders: "on" | "off" = "on", client = new FakeEsun(), extra: Parameters<typeof testEnv>[0] = {}) {
  const env = testEnv(extra);
  const owner = vaultOf(env);
  await owner.saveSettings({ ...DEFAULT_SETTINGS, orders });
  return { env, owner, client, account: new Account(env, client) };
}

// A Monday, the day of the demo market data
const MORNING = Date.UTC(2026, 11, 21, 2);
const HOUR = 3_600_000;

afterEach(() => void vi.useRealTimers());

describe("an order ticket", () => {
  it("is sent once, after confirmation, and only once", async () => {
    const { env, client, account, owner } = await setup();
    const p = await preparePlace(env, ORIGIN, account, BUY);
    expect(p.approveUrl).toBe(`${ORIGIN}/approve/${p.id}`);
    expect(p.description).toContain("2,000 shares (2 lots) of 2884 at 25.00 TWD");
    expect(client.calls).not.toContain("placeOrder");

    const first = await execute(env, account, p.id);
    expect(first.status).toBe("sent");
    expect(first.orderNo).toBe("F0001");
    // A second click gets the first one's answer, not "it wasn't sent"
    const again = await execute(env, account, p.id);
    expect(again).toEqual(first);
    expect(client.calls.filter((c) => c === "placeOrder")).toHaveLength(1);
    expect((await owner.budget()).usedTwd).toBe(50_000);
    expect(await ticketOutcome(env, p.id)).toMatchObject({ state: "done", outcome: { status: "sent" } });
  });

  it("never tells a second confirmation that nothing was sent while the first is sending", async () => {
    const client = new FakeEsun();
    const place = client.placeOrder.bind(client);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    client.placeOrder = async (...args: Parameters<FakeEsun["placeOrder"]>) => {
      await held;
      return place(...args);
    };
    const { env, account } = await setup("on", client);
    const p = await preparePlace(env, ORIGIN, account, BUY);
    const first = execute(env, account, p.id);
    for (let i = 0; i < 1000 && (await ticketOutcome(env, p.id)).state !== "running"; i++) await new Promise((r) => setTimeout(r, 0));
    const second = await execute(env, account, p.id);
    expect(second.status).toBe("unconfirmed");
    expect(second.message).not.toMatch(/nothing was sent|wasn't sent/i);
    expect(second.message).toContain("check today's orders");
    release();
    expect((await first).status).toBe("sent");
    expect(client.calls.filter((c) => c === "placeOrder")).toHaveLength(1);
  });

  it("isn't shown or sent when an earlier version prepared it, but keeps the answer it had", async () => {
    const { env, client, account, owner } = await setup();
    const sealer = new Sealer(() => encryptionKey(env));
    for (const id of ["waiting", "answered"]) {
      await owner.createTicket(id, await sealer.seal(`ticket:${id}`, { key: 1, kind: "cancel", ref: {}, quantity: 1, description: "Cancel all 1000 open shares" }), 60_000);
    }
    await owner.settleTicket("answered", JSON.stringify({ status: "sent", message: "E.SUN accepted the cancel" }));
    expect(await describeTicket(env, "waiting")).toBeNull();
    expect(await execute(env, account, "waiting")).toMatchObject({ status: "refused", message: expect.stringContaining("so it wasn't sent to E.SUN") });
    expect(await ticketOutcome(env, "waiting")).toMatchObject({ state: "done", outcome: { status: "refused" } });
    expect(client.calls).not.toContain("cancelQuantity");
    expect(await describeTicket(env, "answered")).toBeNull();
    expect(await ticketOutcome(env, "answered")).toMatchObject({ state: "done", outcome: { status: "sent" } });
  });

  it("says after a no only that this one wasn't sent, and names one like it that was or may have been", async () => {
    const { env, client, account, owner } = await setup();
    await owner.saveSettings({ dailyLimitTwd: 1_000_000, actionsPerHour: 60 });
    const prepare = async (order: Partial<OrderRequest> = {}) => (await preparePlace(env, ORIGIN, account, { ...BUY, ...order })).id;
    const no = async (order: Partial<OrderRequest> = {}) => decline(env, await prepare(order));
    const yes = async (order: Partial<OrderRequest> = {}) => execute(env, account, await prepare(order));
    const alone = await no();
    expect(alone).toMatchObject({ status: "declined", message: expect.stringMatching(/so it wasn't sent to E\.SUN\.$/) });
    // Neither one that was refused nor one the person said no to
    await owner.saveSettings({ perOrderLimitTwd: 10_000 });
    expect((await yes()).status).toBe("refused");
    await owner.saveSettings({ perOrderLimitTwd: 50_000 });
    expect(await no()).toEqual(alone);

    const { orderNo } = await yes();
    // The market moved, so the assistant asks with another price
    const again = await prepare({ price: 24.95 });
    const after = await decline(env, again);
    expect(after).toMatchObject({ status: "declined", another: { status: "sent", description: expect.stringContaining("Buy 2,000 shares (2 lots) of 2884 at 25.00 TWD") } });
    expect(after.message).toMatch(/so it wasn't sent to E\.SUN\. Another one like it was confirmed and sent: Buy 2,000 .* Check today's orders\.$/);
    // Also when it's asked about later
    expect((await ticketOutcome(env, again)).outcome).toMatchObject(after);
    for (const other of [{ symbol: "0050", price: 177, shares: 10, session: "intraday_odd" }, { side: "sell" }, { shares: 1000 }] as const) expect(await no(other)).toEqual(alone);

    client.modifyPrice = async () => {
      throw new Error("Network connection lost.");
    };
    const change = async (price = 24.95) => (await prepareChangePrice(env, ORIGIN, account, orderNo!, price)).id;
    expect((await execute(env, account, await change())).status).toBe("unconfirmed");
    expect(await decline(env, await change())).toMatchObject({ another: { status: "unconfirmed" }, message: expect.stringContaining("Another one like it was confirmed and may have been sent: Change order F0001") });
    expect((await decline(env, await change(24.9))).another).toBeUndefined();
    expect((await decline(env, (await prepareCancel(env, ORIGIN, account, orderNo!, "all")).id)).another).toBeUndefined();
    // Taken, and nothing on record of what came of it
    await owner.takeTicket((await prepareCancel(env, ORIGIN, account, orderNo!, "all")).id);
    const cancelling = async (shares: number | "all") => decline(env, (await prepareCancel(env, ORIGIN, account, orderNo!, shares)).id);
    expect((await cancelling("all")).another).toMatchObject({ status: "unconfirmed" });
    expect((await cancelling(1000)).another).toBeUndefined();
  });

  it("never says it wasn't sent when the vault can't be read after a yes, and never that a no counts that it didn't take", async () => {
    const { env, client, account, owner } = await setup();
    const lost = async (): Promise<never> => {
      throw new Error("Network connection lost.");
    };
    const p = await preparePlace(env, ORIGIN, account, BUY);
    const first = await execute(env, account, p.id);
    const { takeTicket, declineTicket, ticketResult } = owner;
    Object.assign(owner, { takeTicket: lost, declineTicket: lost });
    expect(await execute(env, account, p.id)).toEqual(first);
    expect(await decline(env, p.id)).toEqual(first);
    owner.ticketResult = lost;
    for (const said of [await execute(env, account, p.id), await decline(env, p.id)]) expect(said).toMatchObject({ status: "unconfirmed", message: expect.stringContaining("check today's orders") });

    owner.ticketResult = ticketResult;
    const waiting = await preparePlace(env, ORIGIN, account, { ...BUY, shares: 1000 });
    for (const said of [await execute(env, account, waiting.id), await decline(env, waiting.id)]) expect(said).toMatchObject({ status: "refused", message: expect.stringContaining("still waits") });
    Object.assign(owner, { takeTicket, declineTicket });
    expect((await decline(env, waiting.id)).status).toBe("declined");
    expect(client.calls.filter((c) => c === "placeOrder")).toHaveLength(1);
  });

  it("is refused while orders are off, and nothing is sent", async () => {
    const { env, client, account } = await setup("off");
    const p = await preparePlace(env, ORIGIN, account, BUY);
    expect((await execute(env, account, p.id)).status).toBe("refused");
    expect(client.calls).not.toContain("placeOrder");
  });

  it("is refused above the per-order limit", async () => {
    const { env, client, account } = await setup();
    const p = await preparePlace(env, ORIGIN, account, { ...BUY, shares: 3000 });
    const out = await execute(env, account, p.id);
    expect(out.status).toBe("refused");
    expect(client.calls).not.toContain("placeOrder");
  });

  it("keeps the budget booked when E.SUN's answer is lost", async () => {
    const client = new FakeEsun();
    client.placeOrder = async () => {
      throw new EsunError("connection reset", undefined, true);
    };
    const { env, account, owner } = await setup("on", client);
    const p = await preparePlace(env, ORIGIN, account, BUY);
    const out = await execute(env, account, p.id);
    expect(out.status).toBe("unconfirmed");
    expect(out.message).toContain("check today's orders");
    expect((await owner.budget()).usedTwd).toBe(50_000);
  });

  it("keeps the budget booked when the call to the session object is lost after it sent the order", async () => {
    const client = new FakeEsun();
    client.placeOrder = async () => {
      throw new Error("Network connection lost.");
    };
    const { env, account, owner } = await setup("on", client);
    const p = await preparePlace(env, ORIGIN, account, BUY);
    const out = await execute(env, account, p.id);
    expect(out.status).toBe("unconfirmed");
    expect((await owner.budget()).usedTwd).toBe(50_000);
  });

  it("doesn't send without a key", async () => {
    const client = new FakeEsun();
    client.placeOrder = async () => {
      throw new NotConfiguredError();
    };
    const { env, account, owner } = await setup("on", client);
    const p = await preparePlace(env, ORIGIN, account, BUY);
    expect((await execute(env, account, p.id)).status).toBe("failed");
    expect((await owner.budget()).usedTwd).toBe(0);
  });

  it("reports and records what E.SUN said even when a later step fails", async () => {
    const { env, account } = await setup();
    account.changed = async () => {
      throw new Error("Durable Object reset because its code was updated.");
    };
    const p = await preparePlace(env, ORIGIN, account, BUY);
    expect((await execute(env, account, p.id)).status).toBe("sent");
    expect(await ticketOutcome(env, p.id)).toMatchObject({ state: "done", outcome: { status: "sent" } });
  });

  it("gives the budget back when E.SUN refuses", async () => {
    const client = new FakeEsun();
    client.placeOrder = async () => {
      throw new EsunError("insufficient funds", "C00123");
    };
    const { env, account, owner } = await setup("on", client);
    const p = await preparePlace(env, ORIGIN, account, BUY);
    const out = await execute(env, account, p.id);
    expect(out).toMatchObject({ status: "failed" });
    expect(out.message).toContain("C00123");
    expect((await owner.budget()).usedTwd).toBe(0);
  });

  it("cancels part of an open order in lots", async () => {
    const { env, client, account } = await setup();
    const placed = await execute(env, account, (await preparePlace(env, ORIGIN, account, BUY)).id);
    const p = await prepareCancel(env, ORIGIN, account, placed.orderNo!, 1000);
    expect(p.description).toContain("1000 of 2000 open shares");
    expect((await execute(env, account, p.id)).status).toBe("sent");
    expect(client.placed[0]!.celQtyShare).toBe(1000);
  });

  it("won't cancel more than is open", async () => {
    const { env, account } = await setup();
    const placed = await execute(env, account, (await preparePlace(env, ORIGIN, account, BUY)).id);
    await expect(prepareCancel(env, ORIGIN, account, placed.orderNo!, 3000)).rejects.toThrow(/2000 shares open/);
  });

  it("refuses a price outside today's limit band before it becomes a ticket", async () => {
    // Demo market data: 2884's band is 24.95–30.45
    vi.useFakeTimers({ toFake: ["Date"], now: MORNING });
    const { env, account } = await setup("on", new FakeEsun(), { ESUN_DEMO: "1" });
    await expect(preparePlace(env, ORIGIN, account, { ...BUY, price: 31 })).rejects.toThrow(/outside today's limit band for 2884 \(24\.95–30\.45 TWD\)/);
    await expect(preparePlace(env, ORIGIN, account, { ...BUY, price: 30.45 })).resolves.toMatchObject({ approveUrl: expect.any(String), bandUnchecked: false });
  });

  it.each([
    ["once its session is over", MORNING + 3.5 * HOUR],
    ["in the evening", MORNING + 10 * HOUR],
    ["the next morning, while market data is still the day before's", MORNING + 21 * HOUR],
    ["on Sunday", MORNING - 24 * HOUR],
  ])("isn't held to the limit band of another day than it trades on: %s", async (_when, now) => {
    vi.useFakeTimers({ toFake: ["Date"], now });
    const { env, account } = await setup("on", new FakeEsun(), { ESUN_DEMO: "1" });
    for (const price of [31, 25]) await expect(preparePlace(env, ORIGIN, account, { ...BUY, price })).resolves.toMatchObject({ bandUnchecked: true });
  });

  it("says that the price wasn't checked when market data has no limit band", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: MORNING });
    const { env, account } = await setup("on", new FakeEsun(), { ESUN_DEMO: "1" });
    const facts = await marketFor(env).ticker("2884");
    const ticker = vi.spyOn(marketFor(env), "ticker").mockResolvedValue({ ...facts, limitUp: null });
    const prepared = await preparePlace(env, ORIGIN, account, { ...BUY, price: 31 }).finally(() => ticker.mockRestore());
    expect(prepared.bandUnchecked).toBe(true);
  });

  it("holds a new price to today's limit band while the order's session trades", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: MORNING });
    const { env, account } = await setup("on", new FakeEsun(), { ESUN_DEMO: "1" });
    const { orderNo } = await execute(env, account, (await preparePlace(env, ORIGIN, account, BUY)).id);
    await expect(prepareChangePrice(env, ORIGIN, account, orderNo!, 31)).rejects.toThrow(/outside today's limit band/);
  });
});

describe("an order at the day's closing price", () => {
  const { price: _, ...CLOSING } = { ...BUY, session: "after_hours" as const };
  const at = (hour: number, minute: number) => vi.useFakeTimers({ toFake: ["Date"], now: MORNING + (hour - 10) * HOUR + minute * 60_000 });
  const demo = () => setup("on", new FakeEsun(), { ESUN_DEMO: "1" });

  it.each(["buy", "sell"] as const)("is sent without a price, and is shown and counted at today's limit up: %s", async (side) => {
    at(14, 5);
    const { env, client, account, owner } = await demo();
    const sent = vi.spyOn(client, "placeOrder");
    const p = await preparePlace(env, ORIGIN, account, { ...CLOSING, side });
    expect(p.description).toContain("at the day's closing price, at most 30.45 TWD");
    expect(p.description).toContain("(at most 60,900 TWD)");
    expect(await execute(env, account, p.id)).toMatchObject({ status: "refused", limit: "per_order" });
    await owner.saveSettings({ perOrderLimitTwd: 60_900 });
    const { status, orderNo } = await execute(env, account, (await preparePlace(env, ORIGIN, account, { ...CLOSING, side })).id);
    expect(status).toBe("sent");
    expect(sent.mock.calls.map(([o]) => [o.price, o.priceFlag])).toEqual([["", "0"]]);
    expect((await owner.budget("practice")).usedTwd + (await owner.budget("real")).usedTwd + (await owner.budget("demo")).usedTwd).toBe(60_900);
    expect((await prepareCancel(env, ORIGIN, account, orderNo!, "all")).description).toContain("at the day's closing price)");
  });

  it("is never told as one at 0.00", async () => {
    at(14, 5);
    const { env, account, owner } = await demo();
    await owner.saveSettings({ perOrderLimitTwd: 60_900 });
    await execute(env, account, (await preparePlace(env, ORIGIN, account, CLOSING)).id);
    await recordOrderChanges(env, account, true);
    expect((await readEvents(env, 0)).map((e) => e.data.message)).toEqual([expect.stringContaining("(buy 2884 at the day's closing price, 2000 shares)")]);
    const row = orders((await account.orders(true)).data).at(-1);
    expect(row).toMatchObject({ session: "after_hours" });
    expect(row).not.toHaveProperty("price");
  });

  it.each([
    [10, 0],
    [13, 59],
    [14, 28],
    [15, 30],
    [38, 5],
  ])("isn't prepared when the day it trades isn't known to be today: %i:%i", async (hour, minute) => {
    at(hour, minute);
    const { env, account } = await demo();
    await expect(preparePlace(env, ORIGIN, account, CLOSING)).rejects.toThrow(/closing price.*wasn't prepared/);
  });

  it("isn't prepared when market data has no limit up, or can't be asked", async () => {
    at(14, 5);
    const { env, account } = await demo();
    const facts = await marketFor(env).ticker("2884");
    const ticker = vi.spyOn(marketFor(env), "ticker").mockResolvedValue({ ...facts, limitUp: null });
    await expect(preparePlace(env, ORIGIN, account, CLOSING)).rejects.toThrow(/wasn't prepared/);
    ticker.mockRejectedValue(new Error("away"));
    await expect(preparePlace(env, ORIGIN, account, CLOSING).finally(() => ticker.mockRestore())).rejects.toThrow(/wasn't prepared/);
  });

  it("isn't sent or counted when it's confirmed too late, or was prepared before the most it can cost was known", async () => {
    at(14, 25);
    const { env, client, account, owner } = await demo();
    await owner.saveSettings({ perOrderLimitTwd: 60_900 });
    const late = await preparePlace(env, ORIGIN, account, CLOSING);
    const { atMost: __, ...old } = late.ticket as Extract<typeof late.ticket, { kind: "place" }>;
    await owner.createTicket("old", await new Sealer(() => encryptionKey(env)).seal("order:old", old), 60_000);
    expect(await execute(env, account, "old")).toMatchObject({ status: "refused", message: expect.stringContaining("isn't sure any more") });
    at(14, 28);
    expect(await execute(env, account, late.id)).toMatchObject({ status: "refused", message: expect.stringContaining("wasn't sent") });
    expect(client.calls).not.toContain("placeOrder");
    expect((await owner.budget("demo")).usedTwd).toBe(0);
  });
});

describe("an order to change or cancel", () => {
  it("is found by the number it was placed with in the evening, and by the one it has since", async () => {
    const { env, client, account } = await setup();
    for (let i = 0; i < 2; i++) await execute(env, account, (await preparePlace(env, ORIGIN, account, { ...BUY, price: 25 - i })).id);
    const [o, another] = client.placed;
    Object.assign(o!, { preOrdNo: "P0000123", ordNo: "A0001" });
    for (const number of ["P0000123", "A0001"]) {
      expect((await prepareCancel(env, ORIGIN, account, number, "all")).ticket).toMatchObject({ ref: { ordNo: "A0001" } });
      expect((await prepareChangePrice(env, ORIGIN, account, number, 24.9)).ticket).toMatchObject({ ref: { ordNo: "A0001" } });
    }
    // Zeros stand for no number
    another!.preOrdNo = "00000";
    await expect(prepareCancel(env, ORIGIN, account, "00000", "all")).rejects.toThrow(/No order 00000 today/);
    // A number that an order has today comes first
    another!.ordNo = "P0000123";
    expect((await prepareCancel(env, ORIGIN, account, "P0000123", "all")).description).toContain("at 24");
  });

  it("isn't taken from an older copy when E.SUN's read limit is reached", async () => {
    const { env, client, account } = await setup();
    const placed = await execute(env, account, (await preparePlace(env, ORIGIN, account, BUY)).id);
    await account.orders();
    // Order history counts against the same limit, and leaves the copy of today's orders as it was
    for (let i = 1; i < POLICIES.orders.limit; i++) await account.orderHistory(`2026-11-${10 + i}`, "2026-12-21");
    client.placed[0]!.matQtyShare = 1000;
    await expect(prepareCancel(env, ORIGIN, account, placed.orderNo!, 1000)).rejects.toThrow(/can't be checked right now.*Try again in a minute/);
    await expect(prepareChangePrice(env, ORIGIN, account, placed.orderNo!, 26)).rejects.toThrow(/can't be checked right now.*Try again in a minute/);
  });
});

describe("a price change", () => {
  const ONE_LOT = { ...BUY, shares: 1000 };

  it("books a higher price against today's budget, and a lower one books nothing", async () => {
    const { env, account, owner } = await setup();
    const placed = await execute(env, account, (await preparePlace(env, ORIGIN, account, ONE_LOT)).id);
    expect((await owner.budget()).usedTwd).toBe(25_000);
    const up = await prepareChangePrice(env, ORIGIN, account, placed.orderNo!, 30);
    expect(up.description).toContain("5,000 TWD more");
    expect((await execute(env, account, up.id)).status).toBe("sent");
    expect((await owner.budget()).usedTwd).toBe(30_000);
    const down = await prepareChangePrice(env, ORIGIN, account, placed.orderNo!, 26);
    expect((await execute(env, account, down.id)).status).toBe("sent");
    expect((await owner.budget()).usedTwd).toBe(30_000);
  });

  it("won't raise an order past the per-order limit", async () => {
    const { env, client, account, owner } = await setup();
    const placed = await execute(env, account, (await preparePlace(env, ORIGIN, account, BUY)).id);
    const out = await execute(env, account, (await prepareChangePrice(env, ORIGIN, account, placed.orderNo!, 25.5)).id);
    expect(out).toMatchObject({ status: "refused" });
    expect(out.message).toContain("limit for one order");
    expect(client.calls).not.toContain("modifyPrice");
    expect((await owner.budget()).usedTwd).toBe(50_000);
  });

  it("won't raise an order past today's budget", async () => {
    const { env, client, account, owner } = await setup();
    await owner.saveSettings({ ...DEFAULT_SETTINGS, orders: "on", dailyLimitTwd: 30_000 });
    const placed = await execute(env, account, (await preparePlace(env, ORIGIN, account, ONE_LOT)).id);
    const out = await execute(env, account, (await prepareChangePrice(env, ORIGIN, account, placed.orderNo!, 31)).id);
    expect(out).toMatchObject({ status: "refused" });
    expect(client.calls).not.toContain("modifyPrice");
    expect((await owner.budget()).usedTwd).toBe(25_000);
  });

  it("books only the open shares, and counts filled ones at their price for the per-order limit", async () => {
    const { env, client, account, owner } = await setup();
    await owner.saveSettings({ ...DEFAULT_SETTINGS, orders: "on", perOrderLimitTwd: 60_000 });
    const placed = await execute(env, account, (await preparePlace(env, ORIGIN, account, BUY)).id);
    client.placed[0]!.matQtyShare = 1000;
    // 1,000 filled at 25 and 1,000 open at 35: 60,000 TWD
    expect((await execute(env, account, (await prepareChangePrice(env, ORIGIN, account, placed.orderNo!, 35)).id)).status).toBe("sent");
    expect((await owner.budget()).usedTwd).toBe(60_000);
    expect((await execute(env, account, (await prepareChangePrice(env, ORIGIN, account, placed.orderNo!, 35.05)).id)).status).toBe("refused");
  });

  it("goes through at a lower price, and so does a cancel, once the day's limit is below what's used", async () => {
    const { env, client, account, owner } = await setup();
    const place = async () => execute(env, account, (await preparePlace(env, ORIGIN, account, ONE_LOT)).id);
    const placed = await place();
    await place();
    await owner.saveSettings({ dailyLimitTwd: 30_000 });
    const change = async (price: number) => execute(env, account, (await prepareChangePrice(env, ORIGIN, account, placed.orderNo!, price)).id);
    expect(await change(25.05)).toMatchObject({ status: "refused", limit: "daily" });
    expect((await change(24)).status).toBe("sent");
    expect((await execute(env, account, (await prepareCancel(env, ORIGIN, account, placed.orderNo!, "all")).id)).status).toBe("sent");
    expect(client.placed[0]).toMatchObject({ odPrice: 24, celQtyShare: 1000 });
    expect((await owner.budget()).usedTwd).toBe(50_000);
  });

  it("is still held by the day's limit at a higher price that adds less than 1 TWD", async () => {
    const { env, client, account, owner } = await setup();
    const placeOne = async () => execute(env, account, (await preparePlace(env, ORIGIN, account, { ...BUY, shares: 1, session: "intraday_odd" })).id);
    const placed = await placeOne();
    await placeOne();
    await owner.saveSettings({ dailyLimitTwd: 50 });
    const up = await prepareChangePrice(env, ORIGIN, account, placed.orderNo!, 25.05);
    expect(up.ticket).toMatchObject({ amountTwd: 1, orderValueTwd: 26 });
    expect(await execute(env, account, up.id)).toMatchObject({ status: "refused", limit: "daily" });
    expect(client.calls).not.toContain("modifyPrice");
  });

  it("counts filled shares at what they filled at, after a lower price", async () => {
    const { env, client, account } = await setup();
    const placed = await execute(env, account, (await preparePlace(env, ORIGIN, account, BUY)).id);
    Object.assign(client.placed[0]!, { matQtyShare: 1000, avgPrice: 25 });
    expect((await execute(env, account, (await prepareChangePrice(env, ORIGIN, account, placed.orderNo!, 24)).id)).status).toBe("sent");
    // 1,000 filled at 25 and 1,000 open at 25.05: 50,050 TWD, over the 50,000 limit
    const out = await execute(env, account, (await prepareChangePrice(env, ORIGIN, account, placed.orderNo!, 25.05)).id);
    expect(out).toMatchObject({ status: "refused" });
    expect(out.message).toContain("limit for one order");
  });

  it.each([
    ["flat", { priceFlag: "1" }],
    ["limit-down", { priceFlag: "2" }],
    ["limit-up", { priceFlag: "3" }],
    ["market", { priceFlag: "4" }],
    ["after-hours fixed-price", { apCode: "2" }],
  ] as const)("is refused on %s orders, which can still be cancelled", async (_, kind) => {
    const { env, client, account } = await setup();
    const { ordNo } = await client.placeOrder({ apCode: "1", trade: "0", buySell: "B", stockNo: "2884", quantity: "1", priceFlag: "0", price: "", bsFlag: "R", ...kind });
    await expect(prepareChangePrice(env, ORIGIN, account, ordNo, 25)).rejects.toThrow(/isn't a limit order/);
    await expect(prepareCancel(env, ORIGIN, account, ordNo, "all")).resolves.toMatchObject({ description: expect.stringContaining("Cancel all 1000 open shares") });
  });

  it("gives the increase back when E.SUN refuses the change", async () => {
    const client = new FakeEsun();
    client.modifyPrice = async () => {
      throw new EsunError("price refused", "E01");
    };
    const { env, account, owner } = await setup("on", client);
    const placed = await execute(env, account, (await preparePlace(env, ORIGIN, account, ONE_LOT)).id);
    expect((await execute(env, account, (await prepareChangePrice(env, ORIGIN, account, placed.orderNo!, 30)).id)).status).toBe("failed");
    expect((await owner.budget()).usedTwd).toBe(25_000);
  });
});

describe("a pre-order (placed outside trading hours)", () => {
  async function withPreOrder() {
    const t = await setup();
    await t.client.placeOrder({ apCode: "1", trade: "0", buySell: "B", stockNo: "2884", quantity: "2", priceFlag: "0", price: "25", bsFlag: "R" });
    Object.assign(t.client.placed[0]!, { ordNo: "", preOrdNo: "P0000123", ordStatus: "1" });
    return t;
  }

  it("is found and cancelled by its pre-order number", async () => {
    const { env, client, account } = await withPreOrder();
    const sent: string[] = [];
    client.cancelQuantity = async (ref) => {
      sent.push(ref.ordNo);
      return { retCode: "000000", retMsg: "", ordDate: "", ordTime: "" };
    };
    const p = await prepareCancel(env, ORIGIN, account, "P0000123", "all");
    expect(p.description).toContain("order P0000123");
    expect((await execute(env, account, p.id)).status).toBe("sent");
    expect(sent).toEqual(["P0000123"]);
  });

  it("can't be changed, as E.SUN refuses that", async () => {
    const { env, account } = await withPreOrder();
    await expect(prepareChangePrice(env, ORIGIN, account, "P0000123", 24)).rejects.toMatchObject({ code: "AG00006", maybeSent: false });
  });

  it("is cancelled whole or not at all, as E.SUN refuses a part", async () => {
    const { env, client, account } = await withPreOrder();
    const sent: number[] = [];
    client.cancelQuantity = async (_ref, quantity) => {
      sent.push(quantity);
      return { retCode: "000000", retMsg: "", ordDate: "", ordTime: "" };
    };
    await expect(prepareCancel(env, ORIGIN, account, "P0000123", 1000)).rejects.toMatchObject({ code: "AG00006", maybeSent: false });
    await execute(env, account, (await prepareCancel(env, ORIGIN, account, "P0000123", 2000)).id);
    expect(sent).toEqual([0]);
  });

  it("is confirmed without a number when E.SUN gives none yet", async () => {
    const { env, client, account } = await setup();
    client.placeOrder = async () => ({ retCode: "000000", retMsg: "", workDate: "20261222", ordType: "1", ordNo: "", ordDate: "20261222", ordTime: "142500000" });
    const out = await execute(env, account, (await preparePlace(env, ORIGIN, account, BUY)).id);
    expect(out).toMatchObject({ status: "sent", message: expect.stringContaining("Its number is in today's orders.") });
    expect(out).not.toHaveProperty("orderNo");
  });
});
