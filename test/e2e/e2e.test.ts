import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FAKE_ACCOUNT } from "../emulator/serve.js";
import { Browser, connectApp } from "./browser.js";
import { PIN, startWorker } from "./worker.js";

type Update = { data: { kind: string; orderNo: string; shares?: number } };

/** Each step goes on from the one before, as one owner's first morning. */
describe("the deployed server, against the emulator", { timeout: 30_000 }, () => {
  let worker: Awaited<ReturnType<typeof startWorker>>;
  let owner: Browser;
  let app: Client;
  let orderNo = "";

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await app.callTool({ name, arguments: args });
    const text = (r.content as { text: string }[])[0]!.text;
    expect(r.isError, text).toBeFalsy();
    return { text, data: (r.structuredContent ?? {}) as Record<string, any> };
  };
  const until = async (what: string, check: () => boolean | Promise<boolean>, ms = 10_000) => {
    for (const end = Date.now() + ms; !(await check()); await new Promise((r) => setTimeout(r, 25))) {
      if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    }
  };
  const BUY = { symbol: "2884", side: "buy", shares: 3000, price: 36 };

  beforeAll(async () => {
    worker = await startWorker();
    owner = new Browser(worker.origin);
  }, 60_000);
  afterAll(() => worker?.stop());

  it("takes the owner's key on the setup page and logs in with it", async () => {
    expect((await owner.open("/setup")).html).toContain("Your PIN");
    expect((await owner.submit("/setup", { action: "pin", pin: "000000" })).html).toContain("isn&#39;t right");
    expect((await owner.submit("/setup", { action: "pin", pin: PIN })).html).toContain("Choose your key file");
    const saved = await owner.saveKey(FAKE_ACCOUNT);
    expect(saved.html).toContain("Done. Now connect your assistant.");
    expect(worker.count("/User/Login")).toBe(1);
    expect((await owner.answer("/setup?at=login", {})).html).toContain("It works");
  });

  it("lets an app in only through the PIN", async () => {
    expect((await fetch(`${worker.origin}/mcp`, { method: "POST" })).status).toBe(401);
    const connect = await connectApp(worker.origin, owner);
    app = await connect();
    expect((await app.listTools()).tools.map((t) => t.name)).toContain("esun_place_order");
    // Newer apps say in a header what each request is, and the server checks it
    const newer = await connect({ versionNegotiation: { mode: "auto" } });
    expect(newer.getNegotiatedProtocolVersion()).toBe("2026-07-28");
    expect((await newer.callTool({ name: "esun_order_limits", arguments: {} })).structuredContent).toMatchObject({ money: "practice" });
    await newer.close();
  });

  it("reads the account, still with the one login and sign-in after a restart", async () => {
    expect((await call("esun_holdings")).data.holdings).toEqual([]);
    expect((await call("esun_balance")).text).toContain("500000");
    await worker.restart();
    expect((await call("esun_settlements")).data.settlements).toEqual([]);
    expect(worker.count("/User/Login")).toBe(1);
  });

  it("sends an order only after it's approved with the PIN", async () => {
    const off = await app.callTool({ name: "esun_place_order", arguments: BUY });
    expect(off.isError).toBe(true);
    await owner.answer("/setup?at=day", { amount: "500,000" });
    await owner.answer("/setup?at=order", { amount: "200,000" });

    const { data } = await call("esun_place_order", BUY);
    expect(data).toMatchObject({ status: "awaiting_confirmation" });
    const order = await owner.open(data.approveUrl);
    expect(order.html).toContain("Practice, no real money");
    expect(order.html).not.toContain('type="password"');
    expect((await owner.submit(new URL(data.approveUrl).pathname, { pin: "000000" })).html).toContain("isn&#39;t right");
    expect(worker.emulator.orders).toHaveLength(0);

    expect((await owner.approve(data.approveUrl)).html).toContain("Sent to E.SUN");
    expect(worker.emulator.orders).toMatchObject([{ stock: "2884", side: "B", price: 36, ordered: 3 }]);
    orderNo = worker.emulator.orders[0]!.number;
    expect((await call("esun_order_result", { ticket: data.ticket })).data).toMatchObject({ status: "sent", orderNo });

    await owner.approve(data.approveUrl);
    expect(worker.emulator.orders).toHaveLength(1);
  });

  it("drops an order the owner says no to", async () => {
    const { data } = await call("esun_place_order", { ...BUY, price: 35 });
    expect((await owner.submit(new URL(data.approveUrl).pathname, { answer: "no" })).html).toContain("OK, this one wasn&#39;t sent.");
    // The one before
    expect((await owner.approve(data.approveUrl)).html).toContain("You said yes to another one like it, which was sent.");
    expect(worker.emulator.orders).toHaveLength(1);
    expect((await call("esun_order_result", { ticket: data.ticket })).data).toMatchObject({ status: "declined" });
  });

  it("records a fill from E.SUN's stream while no app is asking", async () => {
    await until("the stream", () => worker.connections() === 1);
    await until("the accepted order to be recorded", async () => (await worker.updatesRecorded()) === 1);
    worker.emulator.fill(orderNo, 1);
    await until("the fill to be recorded", async () => (await worker.updatesRecorded()) === 2);

    const updates = (await call("esun_order_updates")).data.updates as Update[];
    expect(updates.map((u) => [u.data.kind, u.data.orderNo, u.data.shares])).toEqual([
      ["accepted", orderNo, undefined],
      ["filled", orderNo, 1000],
    ]);
  });

  it("connects to the stream again when E.SUN closes it", async () => {
    worker.dropConnections();
    await until("the connection to close", () => worker.connections() === 0);
    await until("a new connection", () => worker.connections() === 1);
  });

  it("changes the price and cancels the rest, each with its own approval", async () => {
    const change = (await call("esun_change_price", { orderNo, price: 36.5 })).data;
    expect((await owner.approve(change.approveUrl)).html).toContain("Sent to E.SUN");
    expect(worker.emulator.orders[0]!.price).toBe(36.5);

    const cancel = (await call("esun_cancel_order", { orderNo })).data;
    expect((await owner.approve(cancel.approveUrl)).html).toContain("Sent to E.SUN");
    expect(worker.emulator.orders[0]).toMatchObject({ filled: 1, cancelled: 2 });
    expect((await call("esun_holdings")).data.holdings).toMatchObject([{ symbol: "2884", shares: 1000, sharesYesterday: 0, boughtToday: 1000 }]);
  });

  it("reads quotes with the market-data token E.SUN grants", async () => {
    await call("esun_quote", { symbol: "2884" });
    expect(worker.count("/marketdata/v1.0/auth/sdk-token")).toBe(1);
  });

  it("cancels a waiting order when the key is replaced", async () => {
    const { data } = await call("esun_place_order", BUY);
    expect((await owner.saveKey(FAKE_ACCOUNT)).html).toContain("Done. Your assistant can see your holdings.");
    expect((await owner.open(data.approveUrl)).html).toContain("This order isn&#39;t here any more");
    await owner.approve(data.approveUrl);
    expect(worker.emulator.orders).toHaveLength(1);
    expect((await call("esun_order_result", { ticket: data.ticket })).text).toContain("it wasn't sent");
  });

  it("asks for setup once the key is removed", async () => {
    expect((await owner.answer("/setup?at=remove", {})).html).toContain("Your E.SUN login is removed");
    const r = await app.callTool({ name: "esun_holdings", arguments: {} });
    expect(r.isError).toBe(true);
    expect((r.content as { text: string }[])[0]!.text).toContain("/setup");
  });

  it("never reached anything but E.SUN and Fugle", () => {
    expect(worker.strays).toEqual([]);
  });
});
