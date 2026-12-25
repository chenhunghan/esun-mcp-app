import type { OrderEvent } from "./events.js";
import type { orders } from "./format.js";

export type OrderRow = ReturnType<typeof orders>[number];

/** E.SUN starts its order numbers over, so a number alone may be another day's order. */
const keyOf = (o: OrderRow) => `${o.date}:${o.preOrderNo ?? o.orderNo}`;

/**
 * Whether `o` can be what became of pre-order `p`: numbers may be given out
 * again. Its price may change since, and its trade type reads differently. An
 * emerging-board order reads 0 shares while it trades.
 */
const became = (p: OrderRow, o: OrderRow) =>
  p.status === "1" && p.openShares > 0 && p.symbol === o.symbol && p.side === o.side && p.session === o.session && (p.orderedShares === o.orderedShares || !o.orderedShares);

/**
 * What an earlier copy has of this order. A pre-order gets an order number, and
 * maybe a later date, once it trades; an answer from before that may come late,
 * and then the copy is ahead. Version 0.3 kept one number of each row,
 * so its copy may have the order twice: under each.
 */
function earlier(before: OrderRow[], o: OrderRow): OrderRow[] {
  return before.filter(
    (p) =>
      keyOf(p) === keyOf(o) ||
      (p.preOrderNo === o.orderNo && o.date < p.date && became(o, p)) ||
      (o.preOrderNo !== undefined &&
        ((p.orderNo === o.preOrderNo && became(p, o)) ||
          (!p.preOrderNo && p.orderNo === o.orderNo && p.date === o.date && p.time === o.time))),
  );
}

const most = (rows: OrderRow[], count: "filledShares" | "cancelledShares") => Math.max(0, ...rows.map((p) => p[count]));

/** The events between two copies of today's orders. */
export function diffOrders(before: OrderRow[], after: OrderRow[]): { id: string; event: OrderEvent }[] {
  const out: { id: string; event: OrderEvent }[] = [];
  for (const o of after) {
    const known = earlier(before, o);
    const base = {
      orderNo: o.orderNo,
      ...(o.preOrderNo && { preOrderNo: o.preOrderNo }),
      symbol: o.symbol,
      side: o.side as "buy" | "sell",
      // Subscribers are promised a number
      price: o.price ?? 0,
      orderedShares: o.orderedShares,
      filledShares: o.filledShares,
      cancelledShares: o.cancelledShares,
      openShares: o.openShares,
    };
    const what = `${o.side} ${o.symbol} at ${o.price === undefined ? "the day's closing price" : o.price.toFixed(2)}`;
    if (!known.length) {
      out.push({ id: `${keyOf(o)}:accepted`, event: { ...base, kind: "accepted", message: `Order ${o.orderNo} (${what}, ${o.orderedShares} shares) is at E.SUN.` } });
    }
    const filledBefore = most(known, "filledShares");
    if (o.filledShares > filledBefore) {
      const done = o.openShares === 0 && o.cancelledShares === 0;
      out.push({
        id: `${keyOf(o)}:filled:${o.filledShares}`,
        event: {
          ...base,
          kind: "filled",
          shares: o.filledShares - filledBefore,
          averageFillPrice: o.averageFillPrice,
          message: `${o.filledShares - filledBefore} shares of order ${o.orderNo} (${what}) filled; ${o.filledShares} of ${o.orderedShares} in all${done ? ", fully filled" : ""}.`,
        },
      });
    }
    const cancelledBefore = most(known, "cancelledShares");
    if (o.cancelledShares > cancelledBefore) {
      out.push({
        id: `${keyOf(o)}:cancelled:${o.cancelledShares}`,
        event: { ...base, kind: "cancelled", shares: o.cancelledShares - cancelledBefore, message: `${o.cancelledShares - cancelledBefore} shares of order ${o.orderNo} (${what}) cancelled.` },
      });
    }
    if (o.error && !known.some((p) => p.error === o.error)) {
      out.push({ id: `${keyOf(o)}:error:${o.error}`, event: { ...base, kind: "error", error: o.error, message: `Order ${o.orderNo} (${what}): ${o.error}` } });
    }
  }
  return out;
}

/**
 * The later of two copies of today's orders, order by order. Counts only grow,
 * so an answer that was asked for earlier but arrives later can't take the copy
 * back and have the same shares found again. An order missing from the later answer is kept
 * while its date is the newest; earlier days' orders go once E.SUN stops listing them.
 */
export function mergeOrders(before: OrderRow[], after: OrderRow[]): OrderRow[] {
  const seen = new Set(after.flatMap((o) => earlier(before, o)));
  const newest = [...before, ...after].reduce((day, o) => (o.date > day ? o.date : day), "");
  const rows = before.filter((o) => !seen.has(o) && o.date === newest);
  for (const o of after) {
    const known = earlier(before, o);
    const same = [o, ...known];
    // Its order number shows that the copy is ahead of an answer that still has the pre-order
    const latest = known.find((p) => p.preOrderNo !== undefined && p.preOrderNo === o.orderNo) ?? o;
    const merged: OrderRow = { ...latest, filledShares: most(same, "filledShares"), cancelledShares: most(same, "cancelledShares") };
    const error = same.find((p) => p.error)?.error;
    if (error) merged.error = error;
    rows.push(merged);
  }
  return rows;
}
