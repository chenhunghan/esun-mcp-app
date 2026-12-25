/**
 * The MCP server: E.SUN account tools, order tools that never send without a
 * person's confirmation, order events (Events extension) and guidance
 * (Skills extension). Built per request (stateless); everything that lasts
 * is in the vault.
 */
import {
  acceptedContent,
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  McpServer,
  type CallToolResult,
  type ClientCapabilities,
  type ServerContext,
} from "@modelcontextprotocol/server";
import * as z from "zod";
import type { Account } from "./account.js";
import { approvalSecret, confirmIn } from "./approval.js";
import { demoMode } from "./backend.js";
import { encryptionKey, vaultOf, type Env } from "./env.js";
import { moneyIn, type Money } from "./esun/client.js";
import { OrderRuleError, SESSIONS, TIME_IN_FORCE, TRADES } from "./esun/rules.js";
import { orderEvents, readEvents, refreshOrderEvents } from "./events.js";
import * as fmt from "./format.js";
import { confirmedAlike, decline, describeTicket, execute, prepareCancel, prepareChangePrice, preparePlace, ticketOutcome, whatCame, type Outcome, type Prepared } from "./orders.js";
import { registerMarketTools } from "./market.js";
import { skills } from "./skills.js";
import { about, fail, guarded, json, ok, told } from "./tool-result.js";

export interface ServerOptions {
  env: Env;
  origin: string;
  account: Account;
  version: string;
  /** The one-time link that turns on automatic updates, while they're off */
  updatesLink: string | null;
}

const READ = { readOnlyHint: true, openWorldHint: true } as const;
const WRITE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } as const;

/** Order updates in one answer */
const UPDATES = 50;

const Confirm = z.object({ place: z.boolean().describe("Send this to E.SUN") });

/** A 2026-07-28 request from an app that can show a form. */
function canAskInChat(ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  if (!envelope) return false;
  const caps = envelope[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined;
  return !!caps?.elicitation && (caps.elicitation.form !== undefined || caps.elicitation.url === undefined);
}

async function sha256Hex(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function outcomeResult(o: Outcome): CallToolResult {
  const r = told(o.message, o.money, { ...o });
  return o.status === "failed" || o.status === "unconfirmed" ? { ...r, isError: true } : r;
}

const UNCHECKED = "This server couldn't check the price against the limit band of the day it trades.";

function awaitingPage(p: Prepared, secret: string): CallToolResult {
  return told(
    `Not sent yet: ${p.description}.${p.bandUnchecked ? ` ${UNCHECKED}` : ""}\n\nAsk the user to confirm it at ${p.approveUrl} with ${secret} (once, within 10 minutes). Then call esun_order_result with ticket "${p.id}". Don't send this order again meanwhile.`,
    p.money,
    { status: "awaiting_confirmation", ticket: p.id, description: p.description, approveUrl: p.approveUrl, expiresAt: p.expiresAt },
  );
}

const instructionsFor = (env: Env) =>
  `E.SUN Securities (玉山證券) brokerage account: holdings, orders, fills, settlements, balance, and Taiwan stock limit orders. Quantities are always shares. Answers about the account say whose money it is in \`money\`: \`real\`, \`practice\` (E.SUN's simulation, no real money) or \`demo\` (a made-up account); tell the user which. Orders, changes and cancels are prepared by the tools and run only after the user confirms them (${env.OWN_COMPUTER ? "" : "in the chat, or "}on an approval page with ${approvalSecret(env)}); never confirm for the user. Read the esun-trading skill before trading. Unofficial; not affiliated with E.SUN.

- Be proactive with information: tell the user what matters without waiting to be asked. Use the reading tools on your own initiative, without asking first, also in a routine. Offer one: a summary after the close (13:30) on trading days, or a warning when the balance doesn't cover coming settlements. Not orders, price changes or cancels: ask each time.`;

export async function createServer(o: ServerOptions): Promise<McpServer> {
  const { env, origin, account } = o;
  const vault = vaultOf(env);
  const stateKey = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`esun-mcp-app:request-state:${await encryptionKey(env)}`)));
  const codec = createRequestStateCodec<{ ticket: string; args: string; money?: Money }>({
    key: stateKey,
    ttlSeconds: 600,
    bind: (ctx) => `${ctx.mcpReq.method}\0${ctx.http?.authInfo?.clientId ?? ""}`,
  });

  const instructions = o.updatesLink
    ? `${instructionsFor(env)}\n\nAutomatic updates are off for this server. Once, tell the user to open ${o.updatesLink} and click "Commit changes" to turn them on.`
    : instructionsFor(env);

  const server = new McpServer(
    { name: "esun-mcp-app", title: "E.SUN Securities (unofficial)", version: o.version },
    {
      instructions,
      extensions: [await skills(approvalSecret(env), !env.OWN_COMPUTER), orderEvents(env, account)],
      requestState: { verify: codec.verify },
      // Nothing about requests or accounts in logs
      logger: { debug: () => undefined, warn: () => undefined },
    },
  );

  // ---- Reading the account ----

  server.registerTool(
    "esun_holdings",
    { title: "Holdings", description: "Stocks held in the E.SUN account, with average cost, price, market value and unrealized profit or loss. `shares` is what's held now: yesterday's balance plus today's filled buys, less today's filled sells, plus shares transferred in or out (`adjustment`). It's null for a short position, where only those parts are given. Shares in a sell order that hasn't filled still count.", annotations: READ },
    () =>
      guarded(origin, async () => {
        const a = await account.inventories();
        return about(a.money, { holdings: fmt.holdings(a.data) }, fmt.asOf(a));
      }),
  );

  server.registerTool(
    "esun_orders",
    { title: "Today's orders", description: "Today's orders with ordered, filled, cancelled and open shares, price and whether they can still be cancelled.", annotations: READ },
    () =>
      guarded(origin, async () => {
        const a = await account.orders();
        return about(a.money, { orders: fmt.orders(a.data) }, fmt.asOf(a));
      }),
  );

  const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("YYYY-MM-DD");

  server.registerTool(
    "esun_order_history",
    { title: "Order history", description: "Orders between two dates.", inputSchema: z.object({ start: Day, end: Day }), annotations: READ },
    ({ start, end }) =>
      guarded(origin, async () => {
        const a = await account.orderHistory(start, end);
        return about(a.money, { orders: fmt.orders(a.data) }, fmt.asOf(a));
      }),
  );

  server.registerTool(
    "esun_fills",
    {
      title: "Fills",
      description: "Executed trades with prices, fees, tax and profit or loss: a recent range (today, 3 days, 1 or 3 months) or two dates.",
      inputSchema: z.object({ range: z.enum(["0d", "3d", "1m", "3m"]).optional().describe("0d today, 3d, 1m, 3m"), start: Day.optional(), end: Day.optional() }),
      annotations: READ,
    },
    ({ range, start, end }) =>
      guarded(origin, async () => {
        if ((start || end) && (!start || !end || range)) throw new OrderRuleError("Give either a range, or both start and end dates.");
        const a = start && end ? await account.transactionsByDate(start, end) : await account.transactions(range ?? "0d");
        return about(a.money, { fills: fmt.fills(a.data) }, fmt.asOf(a));
      }),
  );

  server.registerTool(
    "esun_settlements",
    { title: "Settlements", description: "Amounts settling in the coming days (T+2) for trades already made.", annotations: READ },
    () =>
      guarded(origin, async () => {
        const a = await account.settlements();
        return about(a.money, { settlements: fmt.settlements(a.data) }, fmt.asOf(a));
      }),
  );

  server.registerTool(
    "esun_balance",
    { title: "Bank balance", description: "The settlement bank account's available balance. E.SUN answers this once every 3 minutes; the result says when it's from.", annotations: READ },
    () =>
      guarded(origin, async () => {
        const a = await account.balance();
        return about(a.money, { ...fmt.balance(a.data), ...fmt.asOf(a) });
      }),
  );

  server.registerTool(
    "esun_market_status",
    { title: "Market status", description: "Whether today is a trading day, and the previous and next trading days.", annotations: READ },
    () =>
      guarded(origin, async () => {
        const a = await account.marketStatus();
        const m = fmt.marketStatus(a.data);
        return ok(json(m), { ...m, ...fmt.asOf(a) });
      }),
  );

  server.registerTool(
    "esun_trade_status",
    { title: "Trading permissions", description: "The account's day-trading, margin and short-selling permissions and limits.", annotations: READ },
    () =>
      guarded(origin, async () => {
        const a = await account.tradeStatus();
        return about(a.money, fmt.tradeStatus(a.data), fmt.asOf(a));
      }),
  );

  server.registerTool(
    "esun_order_limits",
    {
      title: "Order limits",
      description: "Whether orders are on, how they're confirmed, whose money it is (null: no E.SUN login yet), today's budget used, the per-order limit and the hourly limit, all set by the server's owner. Check before preparing an order.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () =>
      guarded(origin, async () => {
        const demo = demoMode(env);
        const b = await vault.budget(demo ? "demo" : undefined);
        const s = b.settings;
        const money = demo ? "demo" : b.environment && moneyIn(b.environment);
        return about(money, {
          ordersOn: s.orders === "on",
          confirmation: confirmIn(env, s),
          day: b.day,
          dailyLimitTwd: s.dailyLimitTwd,
          usedTodayTwd: b.usedTwd,
          leftTodayTwd: Math.max(0, s.dailyLimitTwd - b.usedTwd),
          perOrderLimitTwd: s.perOrderLimitTwd,
          actionsPerHour: s.actionsPerHour,
        });
      }),
  );

  server.registerTool(
    "esun_order_updates",
    {
      title: "Order updates",
      description:
        "What changed on your orders (accepted, filled, cancelled, errors) after a sequence number. Start with since=0, then pass the returned cursor. Each says whose money it's about: older ones may be from before the E.SUN login was changed. Don't call more often than every 10 seconds.",
      inputSchema: z.object({ since: z.number().int().min(0).default(0) }),
      annotations: READ,
    },
    ({ since }) =>
      guarded(origin, async () => {
        const money = await refreshOrderEvents(env, account);
        const found = await readEvents(env, since, UPDATES + 1);
        const rows = found.slice(0, UPDATES);
        const more = found.length > UPDATES;
        const cursor = rows.at(-1)?.seq ?? since;
        const text = rows.length ? rows.map((r) => `#${r.seq} ${r.at} ${r.data.money ? `${r.data.money}: ` : ""}${r.data.message}`).join("\n") : "No changes.";
        return told(`${text}\n\n${more ? `There are more: ask again now with since=${cursor}.` : `Next time pass since=${cursor}.`}`, money, { updates: rows, cursor, more });
      }),
  );

  // ---- Orders: prepared here, sent only after a person confirms ----

  /** Asks in the chat (owner allows it, app can) or hands out the approval page. */
  async function confirmThen(ctx: ServerContext, args: unknown, prepare: () => Promise<Prepared>) {
    const argsKey = await sha256Hex(JSON.stringify(args));
    const state = ctx.mcpReq.requestState<{ ticket: string; args: string; money?: Money }>();
    const answer = inputResponse(ctx.mcpReq.inputResponses, "confirm");
    // Before anything else is looked at: the same question may be answered twice, and the first yes may have sent the order
    if (state && answer.kind !== "missing") {
      const result = (o: Outcome) => outcomeResult({ ...o, ...(state.money && { money: state.money }) });
      const yes = answer.kind === "elicit" && answer.action === "accept" && acceptedContent(ctx.mcpReq.inputResponses, "confirm", Confirm)?.place === true;
      if (!yes) return result(await decline(env, state.ticket, "The user didn't confirm this in the chat"));
      if (state.args === argsKey) return result(await execute(env, account, state.ticket, undefined, "chat"));
    }
    const settings = await vault.settings();
    if (settings.orders !== "on") {
      return fail(`Orders are turned off on this server, so this wasn't sent. The owner can turn them on at ${origin}/setup.`);
    }
    if (confirmIn(env, settings) === "chat" && canAskInChat(ctx)) {
      const p = await prepare();
      // Only for the person to know: if it can't be looked up, the question comes without it
      const another = await confirmedAlike(env, p.id, p.ticket).catch(() => undefined);
      const before = another ? `\n\nYou said yes to another one like it, which ${whatCame(another)}: ${another.description}. Check today's orders first.` : "";
      return inputRequired({
        inputRequests: { confirm: inputRequired.elicit({ message: `Send this to E.SUN?\n\n${p.description}${p.bandUnchecked ? `. ${UNCHECKED}` : ""}${before}`, requestedSchema: Confirm }) },
        requestState: await codec.mint({ ticket: p.id, args: argsKey, money: p.money }, ctx),
      });
    }
    return awaitingPage(await prepare(), approvalSecret(env));
  }

  const Symbol = z.string().regex(/^[0-9A-Za-z]{4,6}$/).describe("Taiwan stock code, e.g. 2884 or 0050");

  server.registerTool(
    "esun_place_order",
    {
      title: "Place an order",
      description:
        "Prepares a Taiwan stock limit order and has the user confirm it before it's sent to E.SUN. Quantity is shares (1 lot = usually 1000 shares): whole lots in the regular or after_hours session, fewer than a lot in intraday_odd or after_hours_odd. An after_hours order trades at the day's closing price: it takes no price, and can be prepared only from 14:00 to 14:28 in Taiwan.",
      inputSchema: z.object({
        symbol: Symbol,
        side: z.enum(["buy", "sell"]),
        shares: z.number().int().positive(),
        price: z.number().positive().optional().describe("Limit price in TWD, on the tick ladder. Required, except in the after_hours session, which takes none"),
        session: z.enum(Object.keys(SESSIONS) as [keyof typeof SESSIONS, ...(keyof typeof SESSIONS)[]]).default("regular"),
        timeInForce: z.enum(TIME_IN_FORCE).default("ROD"),
        trade: z.enum(Object.keys(TRADES) as [keyof typeof TRADES, ...(keyof typeof TRADES)[]]).default("cash"),
        memo: z.string().max(50).optional().describe("Your own note, kept with the order at E.SUN"),
      }),
      annotations: WRITE,
    },
    (args, ctx) => guarded(origin, () => confirmThen(ctx, args, () => preparePlace(env, origin, account, args, args.memo ?? ""))),
  );

  server.registerTool(
    "esun_change_price",
    {
      title: "Change an order's price",
      description:
        "Prepares a new limit price for one of today's open orders and has the user confirm it before it's sent. A higher price books the increase against today's order limit and must keep the order within the per-order limit; a lower one books nothing.",
      inputSchema: z.object({ orderNo: z.string().min(1), price: z.number().positive() }),
      annotations: WRITE,
    },
    (args, ctx) => guarded(origin, () => confirmThen(ctx, args, () => prepareChangePrice(env, origin, account, args.orderNo, args.price))),
  );

  server.registerTool(
    "esun_cancel_order",
    {
      title: "Cancel an order",
      description: "Prepares cancelling some or all open shares of one of today's orders and has the user confirm it before it's sent.",
      inputSchema: z.object({ orderNo: z.string().min(1), shares: z.union([z.number().int().positive(), z.literal("all")]).default("all") }),
      annotations: WRITE,
    },
    (args, ctx) => guarded(origin, () => confirmThen(ctx, args, () => prepareCancel(env, origin, account, args.orderNo, args.shares))),
  );

  server.registerTool(
    "esun_order_result",
    {
      title: "Order result",
      description: "What happened to an order the user was asked to confirm on the approval page: still waiting, or sent (with E.SUN's answer).",
      inputSchema: z.object({ ticket: z.string().min(1) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ ticket }) =>
      guarded(origin, async () => {
        const t = await ticketOutcome(env, ticket).catch(() => null);
        if (!t) return fail("This ticket's state couldn't be read just now. Ask again in a moment. If the user confirmed it, check today's orders before preparing it again: it may have gone through.");
        if (t.state === "done" && t.outcome) return outcomeResult(t.outcome);
        if (t.state === "unknown") return ok("No such ticket. If the E.SUN key changed meanwhile, that cancelled it before anyone confirmed it, and it wasn't sent. Otherwise check the ticket.", { state: "unknown" });
        if (t.state === "expired") return told("This ticket expired before anyone confirmed it, so it wasn't sent.", t.money, { state: "expired" });
        // For the description only: a ticket taken just before it expired is gone here but still running
        const d = await describeTicket(env, ticket).catch(() => null);
        const what = d ? `: ${d.description}` : "";
        return told(
          t.state === "running"
            ? `The user confirmed it and it's being sent to E.SUN${what}. Ask again in a few seconds. If it still says this, check today's orders before preparing it again: it may have gone through.`
            : `Still waiting for the user to confirm${what}.`,
          t.money,
          { state: t.state, ...(d ? { description: d.description } : {}) },
        );
      }),
  );

  registerMarketTools(server, { env, origin });

  return server;
}
