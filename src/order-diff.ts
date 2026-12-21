import type { OrderEvent } from "./events.js";
import type { orders } from "./format.js";

export type OrderRow = ReturnType<typeof orders>[number];

/** The events between two copies of today's orders. */
export function diffOrders(before: OrderRow[], after: OrderRow[]): { id: string; event: OrderEvent }[] {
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

/**
 * The later of two copies of today's orders, order by order. Counts only grow,
 * so an answer that was asked for earlier but arrives later can't take the copy
 * back and have the same shares found again.
 */
export function mergeOrders(before: OrderRow[], after: OrderRow[]): OrderRow[] {
  const prev = new Map(before.map((o) => [o.orderNo, o]));
  const seen = new Set(after.map((o) => o.orderNo));
  const rows = before.filter((o) => !seen.has(o.orderNo));
  for (const o of after) {
    const p = prev.get(o.orderNo);
    if (!p) {
      rows.push(o);
      continue;
    }
    const merged: OrderRow = { ...o, filledShares: Math.max(o.filledShares, p.filledShares), cancelledShares: Math.max(o.cancelledShares, p.cancelledShares) };
    if (!merged.error && p.error) merged.error = p.error;
    rows.push(merged);
  }
  return rows;
}
