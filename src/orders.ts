/**
 * Orders, price changes and cancels as tickets: nothing reaches E.SUN until a
 * person confirms the ticket's exact description. A ticket runs at most once
 * and is never retried.
 */
import { Account } from "./account.js";
import { Sealer, randomId } from "./crypto.js";
import { encryptionKey, vaultOf, type Env } from "./env.js";
import { EsunError, NotConfiguredError } from "./esun/client.js";
import { cancelQuantity, describeOrder, notional, openShares, orderNumber, OrderRuleError, priceChangeBooking, toOrderObject, toOrderRef, type OrderRequest } from "./esun/rules.js";
import { limitBand } from "./market.js";
import type { OrderObject, OrderRef, OrderResult } from "./esun/types.js";
import { wakeStream } from "./stream.js";

/** How long a prepared order can be confirmed. Prices move: keep it short. */
export const TICKET_TTL_MS = 10 * 60_000;

/** ordStatus of an order placed outside trading hours, waiting for the next session */
const PRE_ORDER = "1";

export type Ticket =
  | { kind: "place"; request: OrderRequest; order: OrderObject; amountTwd: number; description: string; memo: string }
  | { kind: "change_price"; ref: OrderRef; price: number; amountTwd: number; orderValueTwd: number; description: string }
  | { kind: "cancel"; ref: OrderRef; quantity: number; description: string };

export interface Prepared {
  id: string;
  description: string;
  /** The approval page, for apps that can't ask in the chat */
  approveUrl: string;
  expiresAt: string;
}

export interface Outcome {
  status: "sent" | "refused" | "failed" | "unconfirmed";
  message: string;
  orderNo?: string;
}

function sealer(env: Env): Sealer {
  return new Sealer(() => encryptionKey(env));
}

async function saveTicket(env: Env, origin: string, ticket: Ticket): Promise<Prepared> {
  const id = randomId();
  await vaultOf(env).createTicket(id, await sealer(env).seal(`ticket:${id}`, ticket), TICKET_TTL_MS);
  return { id, description: ticket.description, approveUrl: `${origin}/approve/${id}`, expiresAt: new Date(Date.now() + TICKET_TTL_MS).toISOString() };
}

/** Refuses a price outside today's limit band; passes when the band can't be had (no market data, emerging board). */
async function checkLimitBand(env: Env, symbol: string, price: number): Promise<void> {
  const band = await limitBand(env, symbol);
  if (band && (price > band.limitUp || price < band.limitDown)) {
    throw new OrderRuleError(`${price.toFixed(2)} TWD is outside today's limit band for ${symbol} (${band.limitDown.toFixed(2)}–${band.limitUp.toFixed(2)} TWD). E.SUN would refuse it.`);
  }
}

export async function preparePlace(env: Env, origin: string, account: Account, request: OrderRequest, memo = ""): Promise<Prepared> {
  const unit = await account.volumePerUnit(request.symbol.trim().toUpperCase());
  const order = toOrderObject(request, unit);
  await checkLimitBand(env, order.stockNo, request.price);
  const description = describeOrder(request, unit);
  return saveTicket(env, origin, { kind: "place", request, order, amountTwd: notional(request), description, memo: memo.slice(0, 50) });
}

async function findOrder(account: Account, orderNo: string): Promise<OrderResult> {
  const o = (await account.orders(true)).data.find((r) => orderNumber(r) === orderNo);
  if (!o) throw new EsunError(`No order ${orderNo} today.`);
  return o;
}

export async function prepareChangePrice(env: Env, origin: string, account: Account, orderNo: string, price: number): Promise<Prepared> {
  const o = await findOrder(account, orderNo);
  const unit = await account.volumePerUnit(o.stockNo);
  if (o.celable !== "1" || openShares(o) === 0) throw new EsunError(`Order ${orderNo} can't be changed any more.`);
  if (o.ordStatus === PRE_ORDER) throw new EsunError(`Order ${orderNo} is a pre-order, and E.SUN doesn't change those. Cancel it and place a new one.`, "AG00006");
  // Throws if the new price is off the tick ladder
  toOrderObject({ symbol: o.stockNo, side: o.buySell === "B" ? "buy" : "sell", shares: unit, price, session: "regular", timeInForce: "ROD", trade: "cash" }, unit);
  await checkLimitBand(env, o.stockNo, price);
  const { amountTwd, orderValueTwd } = priceChangeBooking(o, price);
  const booked = amountTwd > 0 ? `; books ${amountTwd.toLocaleString("en-US")} TWD more against today's order limit` : "";
  const description = `Change order ${orderNo} (${o.buySell === "B" ? "buy" : "sell"} ${o.stockNo}, ${openShares(o)} shares open) from ${o.odPrice} to ${price.toFixed(2)} TWD${booked}`;
  return saveTicket(env, origin, { kind: "change_price", ref: toOrderRef(o), price, amountTwd, orderValueTwd, description });
}

export async function prepareCancel(env: Env, origin: string, account: Account, orderNo: string, shares: number | "all"): Promise<Prepared> {
  const o = await findOrder(account, orderNo);
  const unit = await account.volumePerUnit(o.stockNo);
  const open = openShares(o);
  if (o.celable !== "1" || open === 0) throw new EsunError(`Order ${orderNo} has nothing left to cancel.`);
  if (shares !== "all" && shares > open) throw new EsunError(`Order ${orderNo} has ${open} shares open; can't cancel ${shares}.`);
  const preOrder = o.ordStatus === PRE_ORDER;
  if (preOrder && shares !== "all" && shares !== open) throw new EsunError(`Order ${orderNo} is a pre-order, and E.SUN cancels those whole. Cancel all of it and place a new one.`, "AG00006");
  const all = shares === "all" || preOrder;
  const quantity = cancelQuantity(o, all ? "all" : shares, unit);
  const what = all ? `all ${open} open shares` : `${shares} of ${open} open shares`;
  return saveTicket(env, origin, { kind: "cancel", ref: toOrderRef(o), quantity, description: `Cancel ${what} of order ${orderNo} (${o.buySell === "B" ? "buy" : "sell"} ${o.stockNo} at ${o.odPrice})` });
}

/** A write's error as E.SUN's: anything else came between us and E.SUN, so the order may exist. */
function writeError(err: unknown): EsunError {
  if (err instanceof EsunError) return err;
  return new EsunError(String((err as Error)?.message ?? err), undefined, !(err instanceof NotConfiguredError));
}

/** The ticket's description, to show before confirming; null when it's gone, used or expired. */
export async function describeTicket(env: Env, id: string): Promise<{ description: string; state: string } | null> {
  const t = await vaultOf(env).peekTicket(id);
  if (!t) return null;
  const ticket = await sealer(env).open<Ticket>(`ticket:${id}`, t.sealed);
  return { description: ticket.description, state: t.state };
}

/**
 * Runs a ticket the owner confirmed: once, within the budget, never retried.
 * Only call after a person agreed to this ticket's description.
 */
export async function execute(env: Env, account: Account, id: string): Promise<Outcome> {
  const vault = vaultOf(env);
  const sealed = await vault.takeTicket(id);
  if (!sealed) return untaken(env, id);
  const ticket = await sealer(env).open<Ticket>(`ticket:${id}`, sealed);
  const reservation = await vault.reserveOrder(ticket.kind === "cancel" ? 0 : ticket.amountTwd, ticket.kind === "change_price" ? ticket.orderValueTwd : undefined);
  if (!reservation.ok) {
    const outcome: Outcome = { status: "refused", message: `${reservation.message} Nothing was sent to E.SUN.` };
    await vault.settleTicket(id, JSON.stringify(outcome));
    return outcome;
  }
  let outcome: Outcome;
  try {
    if (ticket.kind === "place") {
      const r = await account.client.placeOrder(ticket.order, ticket.memo);
      outcome = { status: "sent", message: `E.SUN accepted the order: ${ticket.description}. ${r.ordNo ? `Order number ${r.ordNo}.` : "Its number is in today's orders."}`, ...(r.ordNo && { orderNo: r.ordNo }) };
    } else if (ticket.kind === "change_price") {
      await account.client.modifyPrice(ticket.ref, { price: ticket.price });
      outcome = { status: "sent", message: `E.SUN accepted the change: ${ticket.description}.`, orderNo: ticket.ref.ordNo };
    } else {
      await account.client.cancelQuantity(ticket.ref, ticket.quantity);
      outcome = { status: "sent", message: `E.SUN accepted the cancel: ${ticket.description}.`, orderNo: ticket.ref.ordNo };
    }
  } catch (err) {
    const e = writeError(err);
    if (e.maybeSent) {
      // Booked against the budget: it may exist at E.SUN
      outcome = {
        status: "unconfirmed",
        message: `E.SUN's answer didn't come back (${e.message}). The order may or may not have gone through: check today's orders before trying again. Don't send it again until then.`,
      };
    } else {
      // Kept booked if this fails: the budget errs on the side of less
      if (reservation.amountTwd > 0) await vault.releaseOrder(reservation.day, reservation.amountTwd).catch(() => undefined);
      outcome = { status: "failed", message: `E.SUN refused it: ${e.message}${e.code ? ` (${e.code})` : ""}. Nothing was changed.` };
    }
  }
  // From here nothing may throw: the caller would say nothing was sent. A
  // ticket left unsettled reads as "may have gone through".
  await vault.settleTicket(id, JSON.stringify(outcome)).catch(() => undefined);
  if (outcome.status !== "failed") wakeStream(env).catch(() => undefined);
  await account.changed().catch(() => undefined);
  return outcome;
}

/**
 * The answer for a ticket that can't be taken. Another confirmation may have
 * taken it and sent the order, so only one nobody confirmed is "not sent".
 */
async function untaken(env: Env, id: string): Promise<Outcome> {
  const t = await ticketOutcome(env, id).catch(() => null);
  if (t?.state === "done" && t.outcome) return t.outcome;
  if (t?.state === "expired" || t?.state === "unknown") return { status: "refused", message: "This order expired before it was confirmed. Nothing was sent to E.SUN." };
  return {
    status: "unconfirmed",
    message: "This order was already confirmed and may be on its way to E.SUN. Don't confirm it again: check today's orders in a moment.",
  };
}

/**
 * What happened to a ticket, from one read. Only "expired" and "unknown" mean
 * nothing was sent; "running" is a ticket someone confirmed whose result isn't
 * recorded, which may never be if that run stopped after sending.
 */
export async function ticketOutcome(env: Env, id: string): Promise<{ state: "pending" | "expired" | "running" | "done" | "unknown"; outcome?: Outcome }> {
  const t = await vaultOf(env).ticketResult(id);
  if (!t) return { state: "unknown" };
  if (t.state === "done" && t.result) return { state: "done", outcome: JSON.parse(t.result) as Outcome };
  if (t.state === "pending") return { state: t.expired ? "expired" : "pending" };
  return { state: "running" };
}
