import type { ClientOptions } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import { Account } from "../src/account.js";
import { FakeEsun } from "../src/esun/fake.js";
import { vaultOf } from "../src/env.js";
import { DEFAULT_SETTINGS, type OrderSettings } from "../src/vault.js";
import { assistantOf, text } from "./support/client.js";
import { ORIGIN, testEnv } from "./support/env.js";
import { holdNext } from "./support/person.js";

/** An assistant, against made-up E.SUN data. */
async function connect(settings: Partial<OrderSettings> = {}, now: () => number = Date.now, options: ClientOptions = {}) {
  const env = testEnv({}, now);
  const owner = env.VAULT.get(env.VAULT.idFromName("owner"));
  await owner.saveSettings({ ...DEFAULT_SETTINGS, ...settings });
  const esun = new FakeEsun();
  return { client: await assistantOf(env, new Account(env, esun), options), esun, env, owner };
}

describe("MCP server", () => {
  it("lists its tools, marking the ones that change the account", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "esun_balance",
        "esun_cancel_order",
        "esun_candles",
        "esun_change_price",
        "esun_fills",
        "esun_holdings",
        "esun_market_status",
        "esun_order_history",
        "esun_order_limits",
        "esun_order_result",
        "esun_order_updates",
        "esun_orders",
        "esun_place_order",
        "esun_quote",
        "esun_settlements",
        "esun_ticker",
        "esun_trade_status",
      ].sort(),
    );
    for (const name of ["esun_place_order", "esun_change_price", "esun_cancel_order"]) {
      expect(tools.find((t) => t.name === name)!.annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false });
    }
    expect(tools.find((t) => t.name === "esun_holdings")!.annotations?.readOnlyHint).toBe(true);
  });

  it("tells the assistant that orders need the user's confirmation", async () => {
    const { client } = await connect();
    expect(client.getInstructions()).toContain("never confirm for the user");
  });

  it("reads holdings in shares", async () => {
    const { client } = await connect();
    const r = await client.callTool({ name: "esun_holdings", arguments: {} });
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain("2884");
    expect(JSON.stringify(r.structuredContent)).toContain("3000");
  });

  it("refuses orders while they're off, sending nothing", async () => {
    const { client, esun } = await connect();
    const r = await client.callTool({ name: "esun_place_order", arguments: { symbol: "2884", side: "buy", shares: 1000, price: 25 } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain(`${ORIGIN}/setup`);
    expect(esun.calls).not.toContain("placeOrder");
  });

  it("prepares an order for the approval page, sending nothing yet", async () => {
    const { client, esun } = await connect({ orders: "on" });
    const r = await client.callTool({ name: "esun_place_order", arguments: { symbol: "2884", side: "buy", shares: 1000, price: 25 } });
    expect(r.isError).toBeFalsy();
    const s = r.structuredContent as { status: string; ticket: string; approveUrl: string };
    expect(s.status).toBe("awaiting_confirmation");
    expect(s.approveUrl).toBe(`${ORIGIN}/approve/${s.ticket}`);
    expect(esun.calls).not.toContain("placeOrder");
    const result = await client.callTool({ name: "esun_order_result", arguments: { ticket: s.ticket } });
    expect(text(result)).toMatch(/not (been )?confirmed|waiting/i);
  });

  it("says that a price wasn't checked when the order trades on a later day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const env = testEnv({ ESUN_DEMO: "1" });
      await vaultOf(env).saveSettings({ ...DEFAULT_SETTINGS, orders: "on" });
      const client = await assistantOf(env, new Account(env, new FakeEsun()));
      const prepare = async (hour: number) => {
        vi.setSystemTime(Date.UTC(2026, 11, 21, hour - 8));
        return text(await client.callTool({ name: "esun_place_order", arguments: { symbol: "2884", side: "buy", shares: 1000, price: 25 } }));
      };
      expect(await prepare(10)).not.toContain("couldn't check the price");
      expect(await prepare(20)).toContain("couldn't check the price against the limit band of the day it trades");
    } finally {
      vi.useRealTimers();
    }
  });

  it("says when there are more order updates than fit in one answer", async () => {
    const { client, esun, owner } = await connect({ orders: "on" });
    await esun.placeOrder({ apCode: "1", trade: "0", buySell: "B", stockNo: "2884", quantity: "1", priceFlag: "0", price: "25", bsFlag: "R" });
    await client.callTool({ name: "esun_order_updates", arguments: {} });
    const [first] = await owner.events(0);
    for (let i = 2; i <= 51; i++) await owner.appendEvent({ ...first!, eventId: `e${i}` });
    const page = await client.callTool({ name: "esun_order_updates", arguments: {} });
    expect(page.structuredContent).toMatchObject({ cursor: 50, more: true });
    expect(text(page)).toContain("There are more: ask again now with since=50.");
    const rest = await client.callTool({ name: "esun_order_updates", arguments: { since: 50 } });
    expect(rest.structuredContent).toMatchObject({ cursor: 51, more: false });
    expect(text(rest)).toContain("Next time pass since=51.");
    // Exactly full isn't more
    expect((await client.callTool({ name: "esun_order_updates", arguments: { since: 1 } })).structuredContent).toMatchObject({ cursor: 51, more: false });
  });

  it("never says it wasn't sent for a confirmed ticket, even after its 10 minutes", async () => {
    let now = Date.now();
    const { client, env } = await connect({ orders: "on" }, () => now);
    const r = await client.callTool({ name: "esun_place_order", arguments: { symbol: "2884", side: "buy", shares: 1000, price: 25 } });
    const { ticket } = r.structuredContent as { ticket: string };
    // A confirmation that took the ticket and stopped before recording E.SUN's answer
    expect(await env.VAULT.get(env.VAULT.idFromName("owner")).takeTicket(ticket)).not.toBeNull();
    now += 10 * 60_000 + 1;
    const result = await client.callTool({ name: "esun_order_result", arguments: { ticket } });
    expect(text(result)).not.toMatch(/nothing was sent|wasn't sent/i);
    expect(text(result)).toContain("check today's orders");
  });

  it("never says it wasn't sent when it can't read a confirmed ticket", async () => {
    const { client, env } = await connect({ orders: "on" });
    const r = await client.callTool({ name: "esun_place_order", arguments: { symbol: "2884", side: "buy", shares: 1000, price: 25 } });
    const { ticket } = r.structuredContent as { ticket: string };
    const vault = env.VAULT.get(env.VAULT.idFromName("owner"));
    expect(await vault.takeTicket(ticket)).not.toBeNull();
    const lost = async (): Promise<never> => {
      throw new Error("Network connection lost.");
    };
    vault.peekTicket = lost;
    const undescribed = await client.callTool({ name: "esun_order_result", arguments: { ticket } });
    expect(text(undescribed)).not.toMatch(/nothing was sent|wasn't sent/i);
    expect(text(undescribed)).toContain("check today's orders");
    vault.ticketResult = lost;
    const unread = await client.callTool({ name: "esun_order_result", arguments: { ticket } });
    expect(text(unread)).not.toMatch(/nothing was sent|wasn't sent/i);
    expect(text(unread)).toContain("check today's orders");
  });

  it("explains an order that breaks the tick rules", async () => {
    const { client } = await connect({ orders: "on" });
    const r = await client.callTool({ name: "esun_place_order", arguments: { symbol: "2884", side: "buy", shares: 1000, price: 25.03 } });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/tick|0\.05/);
  });
});

describe("asking in the chat", () => {
  const BUY = { symbol: "2884", side: "buy", shares: 1000, price: 25, session: "regular", timeInForce: "ROD", trade: "cash" };
  type Reply = { action: "accept" | "decline" | "cancel"; content?: { place: boolean } };
  const YES: Reply = { action: "accept", content: { place: true } };
  const NOES = [{ action: "decline" }, { action: "cancel" }, { action: "accept", content: { place: false } }] as Reply[];

  /** An app that shows the question itself, so the same one can be answered in two windows, or again when an answer got lost. */
  async function chat() {
    const s = await connect({ orders: "on", confirm: "chat", dailyLimitTwd: 500_000 }, Date.now, {
      capabilities: { elicitation: { form: {} } },
      versionNegotiation: { mode: "auto" },
      inputRequired: { autoFulfill: false },
    });
    const call = (params: object) => s.client.request({ method: "tools/call", params } as never, { allowInputRequired: true }) as Promise<object>;
    return {
      ...s,
      orders: () => s.esun.calls.filter((c) => c === "placeOrder").length,
      ask: async (args: object = BUY, name = "esun_place_order") => (await call({ name, arguments: args })) as { requestState: string; inputRequests: { confirm: { params: { message: string } } } },
      answer: async (q: { requestState: string }, reply: Reply, args: object = BUY, name = "esun_place_order") =>
        (await call({ name, arguments: args, requestState: q.requestState, inputResponses: { confirm: reply } })) as { content: unknown; structuredContent: { status: string; money: string } },
      /** E.SUN takes the next order, and its answer doesn't come back */
      loseTheNextAnswer: () => {
        const place = s.esun.placeOrder;
        s.esun.placeOrder = async (...args) => {
          s.esun.placeOrder = place;
          await place.apply(s.esun, args);
          throw new Error("Network connection lost.");
        };
      },
    };
  }

  it("sends the order after a yes, once, also when the yes comes twice", async () => {
    const { ask, answer, orders } = await chat();
    const q = await ask();
    expect(q.inputRequests.confirm.params.message).toContain("Buy 1,000 shares (1 lot) of 2884 at 25.00 TWD");
    expect(orders()).toBe(0);
    const first = await answer(q, YES);
    expect(first.structuredContent).toMatchObject({ status: "sent", money: "demo" });
    expect(await answer(q, YES)).toEqual(first);
    expect(orders()).toBe(1);
  });

  it.each(NOES)("never sends it after a no, whatever comes later: %j", async (no) => {
    const { ask, answer, orders } = await chat();
    const q = await ask();
    const said = await answer(q, no);
    expect(said.structuredContent).toMatchObject({ status: "declined", money: "demo" });
    expect(text(said)).toMatch(/^The user didn't confirm this in the chat, so it wasn't sent to E\.SUN\.\n/);
    expect(await answer(q, YES)).toEqual(said);
    // The app may have changed the request: the no was still about that question
    const other = await ask();
    expect((await answer(other, no, { ...BUY, price: 26 })).structuredContent.status).toBe("declined");
    await answer(other, YES);
    expect(orders()).toBe(0);
  });

  it.each(NOES)("tells a no that comes after a yes what the yes did: %j", async (no) => {
    const { ask, answer, esun } = await chat();
    const q = await ask();
    const held = holdNext(esun, "placeOrder");
    const yes = answer(q, YES);
    await held.asked;
    const meanwhile = await answer(q, no);
    expect(meanwhile.structuredContent.status).toBe("unconfirmed");
    expect(text(meanwhile)).toContain("may have been confirmed already and be on its way to E.SUN");
    held.answer();
    const sent = await yes;
    expect(sent.structuredContent.status).toBe("sent");
    expect(await answer(q, no)).toEqual(sent);
  });

  it.each([{ orders: "off" }, { confirm: "page" }] as Partial<OrderSettings>[])("gives a yes that comes again its answer after the owner changed %j, and sends nothing new", async (change) => {
    const { ask, answer, owner, orders } = await chat();
    const [q, unanswered] = [await ask(), await ask()];
    const first = await answer(q, YES);
    await owner.saveSettings(change);
    expect(await answer(q, YES)).toEqual(first);
    const refused = await answer(unanswered, YES);
    expect(refused.structuredContent.status).toBe("refused");
    expect(text(refused)).toMatch(/This (wasn't|hasn't been) sent to E\.SUN/);
    expect(orders()).toBe(1);
  });

  it("names the order that went before when the assistant asks again because the answer got lost", async () => {
    const { ask, answer, loseTheNextAnswer, orders } = await chat();
    await answer(await ask(), YES);
    const again = await answer(await ask(), { action: "decline" });
    expect(again.structuredContent).toMatchObject({ status: "declined", another: { status: "sent" } });
    expect(text(again)).toMatch(/^The user didn't confirm this in the chat, so it wasn't sent to E\.SUN\. Another one like it was confirmed and sent: Buy 1,000 shares .* Check today's orders\.\n/);
    loseTheNextAnswer();
    expect((await answer(await ask(), YES)).structuredContent.status).toBe("unconfirmed");
    expect(text(await answer(await ask(), { action: "decline" }))).toContain("Another one like it was confirmed and may have been sent");
    expect(orders()).toBe(2);
  });

  it("says with the question when one like it was sent before, or may have been", async () => {
    const { ask, answer, esun, owner, loseTheNextAnswer } = await chat();
    const question = async (...about: Parameters<typeof ask>) => (await ask(...about)).inputRequests.confirm.params.message;
    const first = await ask();
    expect(first.inputRequests.confirm.params.message).not.toContain("another one like it");
    await answer(first, { action: "decline" });
    expect(await question()).not.toContain("another one like it");

    const held = holdNext(esun, "placeOrder");
    const yes = answer(await ask(), YES);
    await held.asked;
    const mayBe = /another one like it, which may have been sent: Buy 1,000 shares/;
    expect(await question()).toMatch(mayBe);
    held.answer();
    await yes;
    expect(await question()).toMatch(
      /^Send this to E\.SUN\?\n\nBuy 1,000 shares .*\n\nYou said yes to another one like it, which was sent: Buy 1,000 shares \(1 lot\) of 2884 at 25\.00 TWD.*\. Check today's orders first\.$/,
    );
    // The price may have moved meanwhile
    expect(await question({ ...BUY, price: 25.05 })).toContain("which was sent: Buy 1,000 shares (1 lot) of 2884 at 25.00 TWD");
    for (const other of [{ symbol: "0050", price: 177 }, { side: "sell" }, { shares: 2000 }]) expect(await question({ ...BUY, ...other })).not.toContain("another one like it");

    loseTheNextAnswer();
    expect((await answer(await ask(), YES)).structuredContent.status).toBe("unconfirmed");
    expect(await question()).toMatch(mayBe);

    // A price change is about its price: another one isn't the same again
    const { ordNo: orderNo } = esun.placed[0]!;
    const change = { orderNo, price: 25.05 };
    expect(await question(change, "esun_change_price")).not.toContain("another one like it");
    await answer(await ask(change, "esun_change_price"), YES, change, "esun_change_price");
    expect(await question(change, "esun_change_price")).toContain("another one like it, which was sent: Change order");
    expect(await question({ orderNo, price: 25.1 }, "esun_change_price")).not.toContain("another one like it");
    expect(await question({ orderNo }, "esun_cancel_order")).not.toContain("another one like it");

    // It only informs: without it the question still comes
    owner.answeredTickets = (async () => {
      throw new Error("Network connection lost.");
    }) as never;
    expect(await question()).toMatch(/^Send this to E\.SUN\?\n\nBuy 1,000 shares/);
    expect(await question()).not.toContain("another one like it");
  });

  it("asks anew when the request changed", async () => {
    const { ask, answer, orders } = await chat();
    const changed = (await answer(await ask(), YES, { ...BUY, shares: 2000 })) as unknown as Awaited<ReturnType<typeof ask>>;
    expect(changed.inputRequests.confirm.params.message).toContain("Buy 2,000 shares");
    expect(orders()).toBe(0);
  });

  it("gives an app that can't ask the approval page", async () => {
    const { client } = await connect({ orders: "on", confirm: "chat" });
    const r = await client.callTool({ name: "esun_place_order", arguments: BUY });
    expect(r.structuredContent).toMatchObject({ status: "awaiting_confirmation" });
  });
});
