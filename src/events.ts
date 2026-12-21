/**
 * Order updates as events, found by comparing today's orders with the last
 * sealed copy. Each change gets a fixed id, and a check records only against
 * the copy it compared with, so two checks that race (a client polling, the
 * order stream after a push) record each change once.
 */
import { EventsExtension } from "@modelcontextprotocol/server/ext/events";
import * as z from "zod";
import type { Account } from "./account.js";
import { Sealer } from "./crypto.js";
import { encryptionKey, vaultOf, type Env } from "./env.js";
import type { OrderResult } from "./esun/types.js";
import { orders as formatOrders } from "./format.js";
import { diffOrders, mergeOrders, type OrderRow } from "./order-diff.js";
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

const SNAPSHOT = "order-snapshot";
const SNAPSHOT_TTL_MS = 2 * 86_400_000;
const COMMIT_TRIES = 3;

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
  for (let i = 0; i < COMMIT_TRIES; i++) {
    const snapshot = await vault.orderSnapshot();
    let before: { day: string; rows: OrderRow[] } | null = null;
    if (snapshot.sealed) {
      try {
        before = await sealer.open(`cache:${SNAPSHOT}`, snapshot.sealed);
      } catch {
        before = null;
      }
    }
    const day = now[0]?.date ?? before?.day ?? "";
    // A new trading day starts a new list: nothing to compare with
    const prevRows = before && before.day === day ? before.rows : [];
    const changes = diffOrders(prevRows, now);
    const events = await Promise.all(changes.map(async ({ id, event }) => ({ eventId: id, name: ORDER_EVENT, sealed: await sealer.seal("event", event), at: answer.asOf })));
    const copy = await sealer.seal(`cache:${SNAPSHOT}`, { day, rows: mergeOrders(prevRows, now) });
    if (await vault.commitOrderChanges(snapshot.version, events, copy, SNAPSHOT_TTL_MS)) return { changes, orders: answer.data };
  }
  // Other checks kept recording first; whatever this one saw, they or the next check record
  return { changes: [], orders: answer.data };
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
