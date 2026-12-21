import { describe, expect, it } from "vitest";
import type { Account } from "../src/account.js";
import { FakeEsun } from "../src/esun/fake.js";
import { toOrderObject } from "../src/esun/rules.js";
import type { OrderResult } from "../src/esun/types.js";
import { readEvents, recordOrderChanges } from "../src/events.js";
import { testEnv } from "./support/env.js";

/** An account whose today's orders are this one order, with this many shares filled. */
function seeing(order: OrderResult, filled: number): Account {
  const data = [{ ...order, matQtyShare: filled, matQty: filled / 1000 }];
  return { orders: async () => ({ data, asOf: Date.now(), stale: false }) } as unknown as Account;
}

describe("order events", () => {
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
