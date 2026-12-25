/**
 * Order updates as events, found by comparing today's orders with the last
 * sealed copy. Each change gets a fixed id, and a check records only against
 * the copy it compared with, so two checks that race (a client polling, the
 * order stream after a push) record each change once.
 */
import { EventsExtension } from "@modelcontextprotocol/server/ext/events";
import * as z from "zod";
import type { Account, Answer } from "./account.js";
import { demoMode } from "./backend.js";
import { Sealer, UnsealError } from "./crypto.js";
import { encryptionKey, vaultOf, type Env } from "./env.js";
import type { Money } from "./esun/client.js";
import type { OrderResult } from "./esun/types.js";
import { orders as formatOrders } from "./format.js";
import { diffOrders, mergeOrders, type OrderRow } from "./order-diff.js";
import { wakeStream } from "./stream.js";

export const ORDER_EVENT = "esun.order_updated";

export const OrderEventPayload = z.object({
  kind: z.enum(["accepted", "filled", "cancelled", "error"]),
  orderNo: z.string(),
  /** The number it had when it was placed outside trading hours */
  preOrderNo: z.string().optional(),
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
  /** Whose money the order is about; "practice" is E.SUN's simulation */
  money: z.enum(["real", "practice", "demo"]).optional(),
});
export type OrderEvent = z.infer<typeof OrderEventPayload>;

/** An event's id starts with where its order is, also when the key was replaced since */
const MONEY: Record<string, Money> = { production: "real", simulation: "practice", demo: "demo" };

const SNAPSHOT = "order-snapshot";
const SNAPSHOT_TTL_MS = 2 * 86_400_000;
const COMMIT_TRIES = 3;

/**
 * For clients polling for events: records what changed, and keeps the order
 * stream running while they watch. Returns whose orders it looked at.
 */
export async function refreshOrderEvents(env: Env, account: Account): Promise<Money> {
  wakeStream(env, "watch").catch(() => undefined);
  return (await recordOrderChanges(env, account)).money;
}

/**
 * Compares today's orders with the last copy and records what changed.
 * `fresh` asks E.SUN even when the cached answer is seconds old; `stale` says
 * its rate limit left only an older answer.
 */
export async function recordOrderChanges(env: Env, account: Account, fresh = false): Promise<{ changes: { id: string; event: OrderEvent }[]; orders: OrderResult[] } & Pick<Answer<unknown>, "money" | "stale">> {
  const vault = vaultOf(env);
  const sealer = new Sealer(() => encryptionKey(env));
  // Read before the orders: if the key is replaced meanwhile, they may be the old account's and aren't recorded
  const saved = await vault.credentials();
  const key = saved?.version ?? 0;
  const environment = demoMode(env) ? "demo" : (saved?.info.environment ?? "demo");
  const answer = await account.orders(fresh);
  const now = formatOrders(answer.data);
  for (let i = 0; i < COMMIT_TRIES; i++) {
    const snapshot = await vault.orderSnapshot();
    let before: OrderRow[] = [];
    if (snapshot.sealed) {
      try {
        before = (await sealer.open<{ rows: OrderRow[] }>(`cache:${SNAPSHOT}`, snapshot.sealed)).rows;
      } catch {
        // Sealed with another server key: nothing to compare with
      }
    }
    const changes = diffOrders(before, now).map((c) => ({ ...c, id: `${environment}:${c.id}` }));
    const events = await Promise.all(changes.map(async ({ id, event }) => ({ eventId: id, name: ORDER_EVENT, sealed: await sealer.seal("event", event), at: answer.asOf })));
    const copy = await sealer.seal(`cache:${SNAPSHOT}`, { rows: mergeOrders(before, now) });
    if (await vault.commitOrderChanges(snapshot.version, events, copy, SNAPSHOT_TTL_MS, key)) return { changes, orders: answer.data, money: answer.money, stale: answer.stale };
  }
  // Other checks kept recording first, or the key was replaced; whatever this one saw, they or the next check record
  return { changes: [], orders: answer.data, money: answer.money, stale: answer.stale };
}

export interface RecordedEvent {
  seq: number;
  eventId: string;
  name: string;
  at: string;
  data: OrderEvent;
}

/** Recorded events after `afterSeq`, opened. Those sealed with another server key are passed over: nothing opens them again. */
export async function readEvents(env: Env, afterSeq: number, limit = 50): Promise<RecordedEvent[]> {
  const sealer = new Sealer(() => encryptionKey(env));
  const read: RecordedEvent[] = [];
  const atOnce = Math.max(limit, 100);
  for (let after = afterSeq; ; ) {
    const stored = await vaultOf(env).events(after, atOnce);
    for (const e of stored) {
      if (read.length === limit) return read;
      try {
        const event = await sealer.open<OrderEvent>("event", e.sealed);
        const money = MONEY[e.eventId.split(":")[0]!];
        read.push({ seq: e.seq, eventId: e.eventId, name: e.name, at: new Date(e.at).toISOString(), data: { ...event, ...(money && { money }) } });
      } catch (err) {
        if (!(err instanceof UnsealError)) throw err;
      }
    }
    if (stored.length < atOnce) return read;
    after = stored.at(-1)!.seq;
  }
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
