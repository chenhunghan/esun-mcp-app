import { describe, expect, it } from "vitest";
import { Account, POLICIES } from "../src/account.js";
import { Sealer } from "../src/crypto.js";
import { encryptionKey } from "../src/env.js";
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

  it("keep saying whose money they're about, also when a limit leaves only an old one", async () => {
    const env = testEnv();
    let now = Date.now();
    const clock = () => now;
    await new Account(env, new FakeEsun("practice"), clock).inventories();
    const later = new Account(env, new FakeEsun("real"), clock);
    expect(await later.inventories()).toMatchObject({ money: "practice", stale: false });
    now += POLICIES.inventories.freshMs;
    const vault = env.VAULT.get(env.VAULT.idFromName("owner"));
    for (let i = 0; i < POLICIES.inventories.limit; i++) await vault.rateLimit("esun:inventories", POLICIES.inventories.limit, POLICIES.inventories.windowMs);
    expect(await later.inventories()).toMatchObject({ money: "practice", stale: true });
  });

  it("are asked for again when an earlier version kept them without saying whose money it was", async () => {
    const env = testEnv();
    const kept = await new Sealer(() => encryptionKey(env)).seal("cache:inventories", { data: [], at: Date.now() });
    await env.VAULT.get(env.VAULT.idFromName("owner")).cachePut("inventories", kept, 60_000);
    const answer = await new Account(env, new FakeEsun("practice")).inventories();
    expect(answer).toMatchObject({ money: "practice", stale: false });
    expect(answer.data).toHaveLength(2);
  });
});
