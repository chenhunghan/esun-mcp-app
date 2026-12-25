import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account } from "../src/account.js";
import { saveCredentials, type Credentials } from "../src/credentials.js";
import { Sealer } from "../src/crypto.js";
import { encryptionKey, vaultOf } from "../src/env.js";
import { FakeEsun } from "../src/esun/fake.js";
import { toOrderObject } from "../src/esun/rules.js";
import type { OrderResult } from "../src/esun/types.js";
import { readEvents, recordOrderChanges } from "../src/events.js";
import { orders as format } from "../src/format.js";
import { testEnv } from "./support/env.js";

/** An account whose today's orders are this one order, with this many shares filled. */
function seeing(order: OrderResult, filled: number): Account {
  const data = [{ ...order, matQtyShare: filled, matQty: filled / 1000 }];
  return { orders: async () => ({ data, asOf: Date.now(), stale: false }) } as unknown as Account;
}

const listing = (data: OrderResult[]): Account => ({ orders: async () => ({ data, asOf: Date.now(), stale: false }) }) as unknown as Account;

async function anOrder(): Promise<OrderResult> {
  const esun = new FakeEsun();
  await esun.placeOrder(toOrderObject({ symbol: "2884", side: "buy", shares: 2000, price: 25, session: "regular", timeInForce: "ROD", trade: "cash" }, 1000));
  return esun.placed[0]!;
}

describe("order events", () => {
  it("are recorded for an order with the number of an earlier day's", async () => {
    const env = testEnv();
    const o = { ...(await anOrder()), ordNo: "A0001" };
    await recordOrderChanges(env, listing([o]));
    await recordOrderChanges(env, listing([{ ...o, ordDate: "20261222", workDate: "20261222", stockNo: "0050" }]));
    const accepted = (await readEvents(env, 0, 100)).filter((e) => e.data.kind === "accepted");
    expect(accepted.map((e) => e.data.symbol)).toEqual(["2884", "0050"]);
  });

  it("count each filled share once when today's list mixes order dates", async () => {
    const env = testEnv();
    const o = await anOrder();
    const lastEvening = (filled: number) => ({ ...o, ordNo: "A0001", ordDate: "20261221", workDate: "20261222", matQtyShare: filled, matQty: filled / 1000 });
    await recordOrderChanges(env, listing([lastEvening(1000)]));
    await recordOrderChanges(env, listing([{ ...o, ordNo: "A0002", ordDate: "20261222", workDate: "20261222" }, lastEvening(2000)]));
    const fills = (await readEvents(env, 0, 100)).filter((e) => e.data.kind === "filled");
    expect(fills.map((e) => e.data.shares)).toEqual([1000, 1000]);
  });

  it("can be read again after the server's key changed, but for the ones from before", async () => {
    const env = testEnv();
    const o = await anOrder();
    const see = (...numbers: string[]) => recordOrderChanges(env, listing(numbers.map((ordNo) => ({ ...o, ordNo }))));
    await see("A0001", "A0002", "A0003");
    env.TOKEN_ENCRYPTION_KEY = "b".repeat(64);
    expect(await readEvents(env, 0, 100)).toEqual([]);
    await see("A0004", "A0005", "A0006");
    expect((await readEvents(env, 0, 100)).map((e) => e.data.orderNo)).toEqual(["A0004", "A0005", "A0006"]);
    // Also with fewer asked for than there are to pass over
    expect((await readEvents(env, 0, 2)).map((e) => [e.seq, e.data.orderNo])).toEqual([
      [4, "A0004"],
      [5, "A0005"],
    ]);
  });

  it("are never passed over because the server's key can't be used at all", async () => {
    const env = testEnv();
    await recordOrderChanges(env, listing([await anOrder()]));
    env.TOKEN_ENCRYPTION_KEY = "short";
    await expect(readEvents(env, 0, 100)).rejects.toThrow(/TOKEN_ENCRYPTION_KEY/);
  });

  it("don't come from an answer for a key that was replaced meanwhile", async () => {
    const env = testEnv();
    const key = (account: string, environment: Credentials["environment"]) => saveCredentials(env, { account, environment, entry: "https://x" } as Credentials);
    await key("1", "simulation");
    const o = { ...(await anOrder()), ordNo: "A0001" };
    const slow = {
      orders: async () => {
        await key("2", "production");
        return { data: [o], asOf: Date.now(), stale: false };
      },
    } as unknown as Account;
    await recordOrderChanges(env, slow);
    expect(await readEvents(env, 0, 100)).toEqual([]);
    await recordOrderChanges(env, listing([{ ...o, stockNo: "0050" }]));
    expect((await readEvents(env, 0, 100)).map((e) => [e.eventId, e.data.symbol])).toEqual([["production:2026-12-21:A0001:accepted", "0050"]]);
  });

  it("count each filled share once when two checks race", async () => {
    const env = testEnv();
    const esun = new FakeEsun();
    await esun.placeOrder(toOrderObject({ symbol: "2884", side: "buy", shares: 2000, price: 25, session: "regular", timeInForce: "ROD", trade: "cash" }, 1000));
    const order = esun.placed[0]!;
    await recordOrderChanges(env, seeing(order, 0));

    // The stream's re-read saw the first lot fill, a poll saw both; neither has recorded yet
    await Promise.all([recordOrderChanges(env, seeing(order, 1000)), recordOrderChanges(env, seeing(order, 2000))]);

    const fills = (await readEvents(env, 0, 100)).filter((e) => e.data.kind === "filled");
    expect(fills.reduce((sum, e) => sum + (e.data.shares ?? 0), 0)).toBe(2000);
  });

  it("aren't found again from an older answer read late", async () => {
    const env = testEnv();
    const esun = new FakeEsun();
    await esun.placeOrder(toOrderObject({ symbol: "2884", side: "buy", shares: 3000, price: 25, session: "regular", timeInForce: "ROD", trade: "cash" }, 1000));
    const order = esun.placed[0]!;
    await recordOrderChanges(env, seeing(order, 0));
    await recordOrderChanges(env, seeing(order, 2000));
    await recordOrderChanges(env, seeing(order, 1000));
    await recordOrderChanges(env, seeing(order, 3000));

    const fills = (await readEvents(env, 0, 100)).filter((e) => e.data.kind === "filled");
    expect(fills.map((e) => e.data.shares)).toEqual([2000, 1000]);
  });
});

describe("an order placed in the evening, which gets another number the next day", () => {
  const FRIDAY = "20261218";
  afterEach(() => void vi.useRealTimers());

  async function days(date: string) {
    const o = { ...(await anOrder()), ordDate: FRIDAY, ordTime: "200000" };
    const evening = { ...o, ordNo: "", preOrdNo: "P0000123", ordStatus: "1", workDate: "20261221" };
    const nextDay = (filled = 0) => ({ ...evening, ordNo: "A0001", ordStatus: "2", ordDate: date, matQtyShare: filled, matQty: filled / 1000 });
    return { o, evening, nextDay };
  }
  const said = async (env: ReturnType<typeof testEnv>) => (await readEvents(env, 0, 100)).map((e) => `${e.data.kind} ${e.data.orderNo} ${e.data.shares ?? ""}`.trim());

  const dates = [["keeps its date", FRIDAY], ["gets the new day's date", "20261221"]] as const;

  it.each(dates)("is announced once when it %s, and its fills say both numbers", async (_, date) => {
    const env = testEnv();
    const { evening, nextDay } = await days(date);
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 18, 12), toFake: ["Date"] });
    await recordOrderChanges(env, listing([evening]));
    // Nobody looked over the weekend
    vi.setSystemTime(Date.UTC(2026, 11, 21, 2));
    await recordOrderChanges(env, listing([nextDay()]));
    await recordOrderChanges(env, listing([nextDay(1000)]));
    await recordOrderChanges(env, listing([nextDay(1000)]));
    expect(await said(env)).toEqual(["accepted P0000123", "filled A0001 1000"]);
    expect((await readEvents(env, 0, 100)).at(-1)!.data.preOrderNo).toBe("P0000123");
  });

  it.each(dates)("isn't announced or counted again from the copy an earlier version kept, when it %s", async (_, date) => {
    const env = testEnv();
    const { evening, nextDay } = await days(date);
    // It took them for two orders, and knew only one number of each
    const rows = [...(date === FRIDAY ? format([evening]) : []), ...format([nextDay(1000)])].map(({ preOrderNo: _new, ...r }) => r);
    const vault = vaultOf(env);
    await vault.commitOrderChanges(0, [], await new Sealer(() => encryptionKey(env)).seal("cache:order-snapshot", { rows }), 86_400_000, 0);
    await recordOrderChanges(env, listing([nextDay(1000)]));
    expect(await said(env)).toEqual([]);
    await recordOrderChanges(env, listing([nextDay(2000)]));
    await recordOrderChanges(env, listing([nextDay(2000)]));
    expect(await said(env)).toEqual(["filled A0001 1000"]);
  });

  it("isn't taken for an order that had one of its numbers", async () => {
    const env = testEnv();
    const { o, evening, nextDay } = await days(FRIDAY);
    // Friday's own A0001, and a pre-order that was cancelled before its number was given out again
    const daytime = { ...o, ordNo: "A0001", ordTime: "093000", stockNo: "0050" };
    const cancelled = { ...evening, ordTime: "180000", celQtyShare: 2000, celQty: 2 };
    await recordOrderChanges(env, listing([daytime]));
    await recordOrderChanges(env, listing([nextDay()]));
    expect(await said(env)).toEqual(["accepted A0001", "accepted A0001"]);
    const other = testEnv();
    await recordOrderChanges(other, listing([cancelled]));
    await recordOrderChanges(other, listing([{ ...nextDay(), ordDate: "20261222" }]));
    expect((await said(other)).filter((e) => e.startsWith("accepted"))).toEqual(["accepted P0000123", "accepted A0001"]);
  });
});
