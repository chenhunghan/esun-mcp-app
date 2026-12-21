import { describe, expect, it } from "vitest";
import { Account } from "../src/account.js";
import { EsunError } from "../src/esun/client.js";
import { FakeEsun } from "../src/esun/fake.js";
import { execute, preparePlace, prepareCancel, ticketOutcome } from "../src/orders.js";
import type { OrderRequest } from "../src/esun/rules.js";
import { DEFAULT_SETTINGS } from "../src/vault.js";
import { ORIGIN, testEnv } from "./support/env.js";

const BUY: OrderRequest = { symbol: "2884", side: "buy", shares: 2000, price: 25, session: "regular", timeInForce: "ROD", trade: "cash" };

async function setup(orders: "on" | "off" = "on", client = new FakeEsun(), extra: Parameters<typeof testEnv>[0] = {}) {
  const env = testEnv(extra);
  const owner = env.VAULT.get(env.VAULT.idFromName("owner"));
  await owner.saveSettings({ ...DEFAULT_SETTINGS, orders });
  return { env, owner, client, account: new Account(env, client) };
}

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
    const again = await execute(env, account, p.id);
    expect(again.status).toBe("refused");
    expect(client.calls.filter((c) => c === "placeOrder")).toHaveLength(1);
    expect((await owner.budget()).usedTwd).toBe(50_000);
    expect(await ticketOutcome(env, p.id)).toMatchObject({ state: "done", outcome: { status: "sent" } });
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
    const { env, account } = await setup("on", new FakeEsun(), { ESUN_DEMO: "1" });
    await expect(preparePlace(env, ORIGIN, account, { ...BUY, price: 31 })).rejects.toThrow(/outside today's limit band for 2884 \(24\.95–30\.45 TWD\)/);
    await expect(preparePlace(env, ORIGIN, account, { ...BUY, price: 30.45 })).resolves.toMatchObject({ approveUrl: expect.any(String) });
  });
});
