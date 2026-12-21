/**
 * Order updates as events, found by comparing today's orders with the last
 * sealed copy. Each change gets a fixed id, so two checks that race (a client
 * polling, the order stream after a push) record it once.
 */
import { EventsExtension } from "@modelcontextprotocol/server/ext/events";
import * as z from "zod";
import type { Account } from "./account.js";
import { Sealer } from "./crypto.js";
import { encryptionKey, vaultOf, type Env } from "./env.js";
import type { OrderResult } from "./esun/types.js";
import { orders as formatOrders } from "./format.js";
import { wakeStream } from "./stream.js";

export const ORDER_EVENT = "esun.order_updated";

export const OrderEventPayload = z.object({
  kind: z.enum(["accepted", "filled", "cancelled", "error"]),
  orderNo: z.string(),
  symbol: z.string(),
  side: z.enum(["buy", "sell"]),
  price: z.number(),
  orderedShares: z.number(),
  filledShares: z.number(),
  cancelledShares: z.number(),
  openShares: z.number(),
  /** Shares this event added (filled or cancelled) */
  shares: z.number().optional(),
  averageFillPrice: z.number().optional(),
  error: z.string().optional(),
  message: z.string(),
});
export type OrderEvent = z.infer<typeof OrderEventPayload>;

type Row = ReturnType<typeof formatOrders>[number];

/** The events between two copies of today's orders. */
export function diffOrders(before: Row[], after: Row[]): { id: string; event: OrderEvent }[] {
  const prev = new Map(before.map((o) => [o.orderNo, o]));
  const out: { id: string; event: OrderEvent }[] = [];
  for (const o of after) {
    const p = prev.get(o.orderNo);
    const base = {
      orderNo: o.orderNo,
      symbol: o.symbol,
      side: o.side as "buy" | "sell",
      price: o.price,
      orderedShares: o.orderedShares,
      filledShares: o.filledShares,
      cancelledShares: o.cancelledShares,
      openShares: o.openShares,
    };
    const what = `${o.side} ${o.symbol} at ${o.price.toFixed(2)}`;
    if (!p) {
      out.push({ id: `${o.orderNo}:accepted`, event: { ...base, kind: "accepted", message: `Order ${o.orderNo} (${what}, ${o.orderedShares} shares) is at E.SUN.` } });
    }
    const filledBefore = p?.filledShares ?? 0;
    if (o.filledShares > filledBefore) {
      const done = o.openShares === 0 && o.cancelledShares === 0;
      out.push({
        id: `${o.orderNo}:filled:${o.filledShares}`,
        event: {
          ...base,
          kind: "filled",
          shares: o.filledShares - filledBefore,
          averageFillPrice: o.averageFillPrice,
          message: `${o.filledShares - filledBefore} shares of order ${o.orderNo} (${what}) filled; ${o.filledShares} of ${o.orderedShares} in all${done ? ", fully filled" : ""}.`,
        },
      });
    }
    const cancelledBefore = p?.cancelledShares ?? 0;
    if (o.cancelledShares > cancelledBefore) {
      out.push({
        id: `${o.orderNo}:cancelled:${o.cancelledShares}`,
        event: { ...base, kind: "cancelled", shares: o.cancelledShares - cancelledBefore, message: `${o.cancelledShares - cancelledBefore} shares of order ${o.orderNo} (${what}) cancelled.` },
      });
    }
    if ("error" in o && o.error && !(p && "error" in p && p.error === o.error)) {
      out.push({ id: `${o.orderNo}:error:${o.error}`, event: { ...base, kind: "error", error: o.error, message: `Order ${o.orderNo} (${what}): ${o.error}` } });
    }
  }
  return out;
}

const SNAPSHOT = "order-snapshot";

/**
 * For clients polling for events: records what changed, and keeps the order
 * stream running while they watch.
 */
export async function refreshOrderEvents(env: Env, account: Account): Promise<void> {
  wakeStream(env, "watch").catch(() => undefined);
  await recordOrderChanges(env, account);
}

/** Compares today's orders with the last copy and records what changed. */
export async function recordOrderChanges(env: Env, account: Account): Promise<{ changes: { id: string; event: OrderEvent }[]; orders: OrderResult[] }> {
  const vault = vaultOf(env);
  const sealer = new Sealer(() => encryptionKey(env));
  const answer = await account.orders();
  const now = formatOrders(answer.data);
  const sealed = await vault.cacheGet(SNAPSHOT);
  let before: { day: string; rows: Row[] } | null = null;
  if (sealed) {
    try {
      before = await sealer.open(`cache:${SNAPSHOT}`, sealed);
    } catch {
      before = null;
    }
  }
  const day = now[0]?.date ?? before?.day ?? "";
  // A new trading day starts a new list: nothing to compare with
  const prevRows = before && before.day === day ? before.rows : [];
  const changes = diffOrders(prevRows, now);
  for (const { id, event } of changes) {
    await vault.appendEvent({ eventId: id, name: ORDER_EVENT, sealed: await sealer.seal("event", event), at: answer.asOf });
  }
  await vault.cachePut(SNAPSHOT, await sealer.seal(`cache:${SNAPSHOT}`, { day, rows: now }), 2 * 86_400_000);
  return { changes, orders: answer.data };
}

/** Recorded events after `afterSeq`, opened. */
export async function readEvents(env: Env, afterSeq: number, limit = 50) {
  const sealer = new Sealer(() => encryptionKey(env));
  const stored = await vaultOf(env).events(afterSeq, limit);
  return Promise.all(
    stored.map(async (e) => ({ seq: e.seq, eventId: e.eventId, name: e.name, at: new Date(e.at).toISOString(), data: await sealer.open<OrderEvent>("event", e.sealed) })),
  );
}

/** The Events extension for one request (state lives in the vault, not in this isolate). */
export function orderEvents(env: Env, account: Account): EventsExtension {
  const events = new EventsExtension({
    // One owner per server: every connected app sees the same account
    getPrincipal: () => "owner",
    onerror: () => undefined,
  });
  events.registerEvent(ORDER_EVENT, {
    description:
      "Your E.SUN orders as they change: accepted, filled (partly or fully), cancelled, or refused with an error. While orders are open in trading hours, E.SUN's order stream records changes as they happen; otherwise checked against today's orders every few seconds while subscribed.",
    payloadSchema: OrderEventPayload,
    delivery: { webhook: false },
    async check(ctx, _args, cursor) {
      await refreshOrderEvents(env, account);
      const vault = vaultOf(env);
      // A new subscription starts now: only the position is kept
      if (cursor === null) return { events: [], cursor: String(await vault.lastEventSeq()), nextPollMs: 10_000 };
      const after = Number(cursor) || 0;
      const max = Math.min(ctx.maxEvents ?? 50, 50);
      const rows = await readEvents(env, after, max + 1);
      const page = rows.slice(0, max);
      return {
        events: page.map((r) => ({ eventId: r.eventId, name: ORDER_EVENT, timestamp: r.at, data: r.data })),
        cursor: String(page.at(-1)?.seq ?? after),
        hasMore: rows.length > max,
        nextPollMs: 10_000,
      };
    },
  });
  return events;
}
