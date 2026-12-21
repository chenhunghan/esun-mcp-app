import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler, type AuthInfo } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { Account } from "../src/account.js";
import { FakeEsun } from "../src/esun/fake.js";
import { createServer } from "../src/server.js";
import { DEFAULT_SETTINGS, type OrderSettings } from "../src/vault.js";
import { ORIGIN, testEnv } from "./support/env.js";

const QUIET = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const authInfo: AuthInfo = { token: "t", clientId: "test-client", scopes: [], extra: { sub: "owner" } };

/** A client talking HTTP to the same handler the Worker serves, against made-up E.SUN data. */
async function connect(settings: Partial<OrderSettings> = {}, now: () => number = Date.now) {
  const env = testEnv({}, now);
  await env.VAULT.get(env.VAULT.idFromName("owner")).saveSettings({ ...DEFAULT_SETTINGS, ...settings });
  const esun = new FakeEsun();
  const account = new Account(env, esun);
  const handler = createMcpHandler(() => createServer({ env, origin: ORIGIN, account, version: "test", updatesLink: null }), { logger: QUIET });
  const transport = new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
    fetch: (url, init) => handler.fetch(new Request(url, init), { authInfo }),
  });
  const client = new Client({ name: "test", version: "1" });
  await client.connect(transport);
  return { client, esun, env };
}

const text = (r: { content?: unknown }) => (r.content as { type: string; text: string }[])[0]!.text;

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

  it("never says nothing was sent for a confirmed ticket, even after its 10 minutes", async () => {
    let now = Date.now();
    const { client, env } = await connect({ orders: "on" }, () => now);
    const r = await client.callTool({ name: "esun_place_order", arguments: { symbol: "2884", side: "buy", shares: 1000, price: 25 } });
    const { ticket } = r.structuredContent as { ticket: string };
    // A confirmation that took the ticket and stopped before recording E.SUN's answer
    expect(await env.VAULT.get(env.VAULT.idFromName("owner")).takeTicket(ticket)).not.toBeNull();
    now += 10 * 60_000 + 1;
    const result = await client.callTool({ name: "esun_order_result", arguments: { ticket } });
    expect(text(result)).not.toMatch(/nothing was sent/i);
    expect(text(result)).toContain("check today's orders");
  });

  it("never says nothing was sent when it can't read a confirmed ticket", async () => {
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
    expect(text(undescribed)).not.toMatch(/nothing was sent/i);
    expect(text(undescribed)).toContain("check today's orders");
    vault.ticketResult = lost;
    const unread = await client.callTool({ name: "esun_order_result", arguments: { ticket } });
    expect(text(unread)).not.toMatch(/nothing was sent/i);
    expect(text(unread)).toContain("check today's orders");
  });

  it("explains an order that breaks the tick rules", async () => {
    const { client } = await connect({ orders: "on" });
    const r = await client.callTool({ name: "esun_place_order", arguments: { symbol: "2884", side: "buy", shares: 1000, price: 25.03 } });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/tick|0\.05/);
  });
});
