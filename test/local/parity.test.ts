import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Browser, connectApp } from "../e2e/browser.js";
import { PIN, startWorker } from "../e2e/worker.js";
import { FAKE_ACCOUNT } from "../emulator/serve.js";
import { allowOrders, PASSWORD, startComputer, type Computer } from "./computer.js";

/** What may differ, all of it: how the owner approves an order. Deployed text first, local text second. */
const SECRET = "their certificate's password, which they type only on that page and never in a chat";
const INTENDED: [string, string][] = [
  ["(in the chat, or on an approval page with their PIN)", `(on an approval page with ${SECRET})`],
  ["with their PIN (once, within 10 minutes)", `with ${SECRET} (once, within 10 minutes)`],
  ["It either asks the user in the chat, or returns an approval link:", "It returns an approval link:"],
  ["(they confirm with their PIN)", `(they confirm with ${SECRET})`],
];

interface Side {
  name: "deployed" | "local";
  origin: string;
  app: Client;
  owner: Browser;
  emulator: Computer["emulator"];
  approve: (url: string) => ReturnType<Browser["approve"]>;
  tickets: string[];
}

describe("the server on this computer and the deployed one", { timeout: 60_000 }, () => {
  let worker: Awaited<ReturnType<typeof startWorker>>;
  let computer: Computer;
  let sides: [Side, Side];
  let orderNo = "";

  beforeAll(async () => {
    [worker, computer] = await Promise.all([startWorker(), startComputer()]);
    const deployed = new Browser(worker.origin);
    await deployed.submit("/setup", { action: "pin", pin: PIN });
    const own = await computer.owner();
    // A deployed server lets an app in only once there's a login, so both get one, removed again below
    for (const owner of [deployed, own]) await owner.saveKey(FAKE_ACCOUNT);
    sides = [
      { name: "deployed", origin: worker.origin, owner: deployed, app: await (await connectApp(worker.origin, deployed))(), emulator: worker.emulator, approve: (url) => deployed.approve(url), tickets: [] },
      { name: "local", origin: own.origin, owner: own, app: await computer.assistant(), emulator: computer.emulator, approve: (url) => own.approve(url, PASSWORD), tickets: [] },
    ];
    for (const { owner } of sides) await owner.answer("/setup?at=remove", {});
  }, 90_000);
  afterAll(() => Promise.all([worker?.stop(), computer?.stop()]));

  /** Without what no two servers share: address, ticket and time, and the size of a text that may differ. */
  const plain = (side: Side, value: unknown): string => {
    let text = JSON.stringify(value, null, 1).replaceAll(side.origin, "ORIGIN");
    side.tickets.forEach((t, i) => (text = text.replaceAll(t, `TICKET ${i}`)));
    text = text.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?Z?/g, "TIME").replace(/\b\d\d:\d\d:\d\d\b/g, "TIME").replace(/(time\\*": \\*")\d{9}\b/g, "$1TIME").replace(/"size": \d+/g, "SIZE");
    if (side.name === "deployed") for (const [a, b] of INTENDED) text = text.replaceAll(a, b);
    return text;
  };
  /** Does the same on both, one after the other, and gives the one answer both gave. */
  const both = async <T>(what: (side: Side) => Promise<T>): Promise<T> => {
    const [deployed, local] = [await what(sides[0]), await what(sides[1])];
    expect(plain(sides[1], local)).toBe(plain(sides[0], deployed));
    return local;
  };
  const call = (name: string, args: Record<string, unknown> = {}) =>
    both(async (side) => {
      const r = await side.app.callTool({ name, arguments: args });
      const { ticket } = (r.structuredContent ?? {}) as { ticket?: string };
      if (ticket && !side.tickets.includes(ticket)) side.tickets.push(ticket);
      return r;
    });
  const text = (r: Awaited<ReturnType<typeof call>>) => (r.content as { text: string }[])[0]!.text;
  /** Approves the last prepared order on both, each in its way. */
  const approve = async () => {
    const pages = await both(async (side) => {
      const { status, html } = await side.approve(`${side.origin}/approve/${side.tickets.at(-1)}`);
      return { status, html };
    });
    return pages.html;
  };
  // Few calls that read orders: the server asks E.SUN for them 10 times a minute at most
  const BUY = { symbol: "2884", side: "buy", shares: 3000, price: 36 };

  it("introduce themselves with the same tools, instructions and guidance", async () => {
    const said = await both(async ({ app }) => ({
      server: app.getServerVersion(),
      protocol: app.getNegotiatedProtocolVersion(),
      capabilities: app.getServerCapabilities(),
      instructions: app.getInstructions(),
      tools: (await app.listTools()).tools,
    }));
    expect(said.tools).toHaveLength(17);
    expect(said.instructions).toContain(SECRET);
    const { resources } = await both(({ app }) => app.listResources());
    expect(resources.length).toBeGreaterThan(0);
    for (const [i] of resources.entries()) await both(async ({ app }) => app.readResource({ uri: (await app.listResources()).resources[i]!.uri }));
  });

  it("send the owner to the same setup page before there's a key", async () => {
    for (const name of ["esun_holdings", "esun_orders", "esun_order_limits", "esun_quote"]) await call(name, name === "esun_quote" ? { symbol: "2884" } : {});
    expect(text(await call("esun_place_order", BUY))).toContain(`${sides[1].origin}/setup`);
  });

  it("read the account the same", async () => {
    for (const side of sides) expect((await side.owner.saveKey(FAKE_ACCOUNT)).html).toMatch(/Done\. (Your assistant can see your holdings|Now connect your assistant)\./);
    for (const name of ["esun_holdings", "esun_orders", "esun_settlements", "esun_balance", "esun_market_status", "esun_trade_status", "esun_order_limits"]) expect((await call(name)).isError, name).toBeFalsy();
    const dates = { start: "2026-12-01", end: "2026-12-20" };
    for (const [name, args] of [["esun_fills", { range: "3d" }], ["esun_fills", dates], ["esun_order_history", dates], ["esun_quote", { symbol: "2884" }], ["esun_ticker", { symbol: "2884" }]] as const) {
      expect((await call(name, args)).isError, name).toBeFalsy();
    }
    // The emulator has no candles
    for (const [name, args] of [["esun_candles", { symbol: "2884" }], ["esun_fills", { range: "3d", ...dates }], ["esun_order_history", { ...dates, start: "yesterday" }], ["esun_ticker", { symbol: "0000" }]] as const) {
      expect((await call(name, args)).isError, name).toBe(true);
    }
  });

  it("prepare, refuse, send, change and cancel orders the same", async () => {
    expect((await call("esun_place_order", BUY)).isError).toBe(true);
    for (const side of sides) await allowOrders(side.owner, "250000");
    await call("esun_order_limits");
    for (const wrong of [{ price: 36.03 }, { price: 99 }, { shares: 1500 }, { shares: 0 }, { symbol: "nope!" }, { side: "hold" }]) await call("esun_place_order", { ...BUY, ...wrong });

    const placed = await call("esun_place_order", BUY);
    expect(text(placed)).toContain(SECRET);
    const result = () => both((side) => side.app.callTool({ name: "esun_order_result", arguments: { ticket: side.tickets.at(-1)! } }));
    expect(text(await result())).toContain("Still waiting");
    expect(await approve()).toMatch(/<h1>Sent to E\.SUN<[^]*E\.SUN accepted the order/);
    orderNo = ((await result()).structuredContent as { orderNo: string }).orderNo;
    expect(sides.map((s) => s.emulator.orders.length)).toEqual([1, 1]);
    expect(await approve()).toContain("Already sent to E.SUN");
    await call("esun_orders");
    // Records it now on both: when the stream would is a matter of timing
    await call("esun_order_updates");
    await call("esun_order_limits");

    await call("esun_place_order", { ...BUY, shares: 5000 });
    expect(await approve()).toContain("This wasn&#39;t sent to E.SUN");
    expect((await result()).structuredContent).toMatchObject({ status: "refused" });
    await call("esun_place_order", { ...BUY, shares: 6000 });

    await call("esun_change_price", { orderNo, price: 36.5 });
    expect(await approve()).toContain("E.SUN accepted the change");
    await call("esun_cancel_order", { orderNo, shares: 1000 });
    expect(await approve()).toContain("E.SUN accepted the cancel");
    for (const side of sides) expect(side.emulator.orders[0]).toMatchObject({ price: 36.5, cancelled: 1 });
    await call("esun_order_result", { ticket: "x".repeat(22) });
    await call("esun_order_limits");
  });

  it("tell of fills the same, from E.SUN's stream", async () => {
    // Records what the approvals changed first, so the fill comes after it on both
    await call("esun_order_updates");
    for (const side of sides) side.emulator.fill(orderNo, 1);
    // Each looks a second after E.SUN tells; asking more often would only use up the reads E.SUN allows
    await new Promise((r) => setTimeout(r, 2500));
    const { updates, cursor } = (await call("esun_order_updates")).structuredContent as { updates: { seq: number }[]; cursor: number };
    expect(updates.length).toBeGreaterThanOrEqual(2);
    expect(((await call("esun_order_updates", { since: cursor - 1 })).structuredContent as { updates: unknown[] }).updates).toHaveLength(1);
    await call("esun_holdings");
  });

  it("forget a removed key the same", async () => {
    await call("esun_place_order", { ...BUY, shares: 1000 });
    for (const side of sides) expect((await side.owner.answer("/setup?at=remove", {})).html).toContain("Your E.SUN login is removed");
    expect(await approve()).toContain("This order isn&#39;t here any more");
    await both((side) => side.app.callTool({ name: "esun_order_result", arguments: { ticket: side.tickets.at(-1)! } }));
    await call("esun_holdings");
  });

  it("reached nothing but E.SUN and Fugle, with one login for each key", () => {
    expect([worker.strays, computer.strays()]).toEqual([[], []]);
    expect([worker.count("/User/Login"), computer.count("/User/Login")]).toEqual([2, 2]);
  });
});
