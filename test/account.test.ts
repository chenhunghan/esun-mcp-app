import { describe, expect, it } from "vitest";
import { Account } from "../src/account.js";
import { FakeEsun } from "../src/esun/fake.js";
import { testEnv } from "./support/env.js";

describe("cached answers", () => {
  it("aren't kept when they started before an order dropped them", async () => {
    const esun = new FakeEsun();
    const fetchOrders = esun.orders.bind(esun);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let first = true;
    esun.orders = async () => {
      const rows = await fetchOrders();
      if (first) {
        first = false;
        await held;
      }
      return rows;
    };
    const account = new Account(testEnv(), esun);

    const reading = account.orders();
    for (let i = 0; i < 100 && !esun.calls.includes("orders"); i++) await new Promise((r) => setTimeout(r, 0));
    await account.changed();
    release();
    await reading;

    await account.orders();
    expect(esun.calls.filter((c) => c === "orders")).toHaveLength(2);
  });
});
