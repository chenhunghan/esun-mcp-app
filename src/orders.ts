/**
 * Orders, price changes and cancels as tickets: nothing reaches E.SUN until a
 * person confirms the ticket's exact description. A ticket runs at most once
 * and is never retried.
 */
import { Account } from "./account.js";
import { asksForCertificate, demoMode } from "./backend.js";
import { Sealer, UnsealError, randomId } from "./crypto.js";
import { encryptionKey, vaultOf, type Env } from "./env.js";
import { EsunError, KEY_CHANGED, LOGIN_REFUSED, moneyIn, NotConfiguredError, type Money, type OpenedKey } from "./esun/client.js";
import { cancelQuantity, describeOrder, notional, openShares, orderNumber, OrderRuleError, PRE_ORDER, preOrderNumber, priceChangeBooking, SESSIONS, toOrderObject, toOrderRef, type OrderRequest } from "./esun/rules.js";
import { stockToday, type StockToday } from "./market.js";
import type { OrderObject, OrderRef, OrderResult } from "./esun/types.js";
import { tradesNow, tradesToday, wakeStream } from "./stream.js";
import { taipeiDay, type LoginBy, type OrderSettings, type Reservation } from "./vault.js";

/** How long a prepared order can be confirmed. Prices move: keep it short. */
export const TICKET_TTL_MS = 10 * 60_000;

/** priceFlag of an order at a limit price; the others name no price */
const LIMIT = "0";

/** The stock's name, when market data gave one */
export type StockName = Pick<StockToday, "name" | "nameEn">;

/** What an after-hours order trades at is the day's closing price: at most that day's limit up */
export interface AtMost {
  price: number;
  /** The one day it holds for */
  day: string;
}

/** An order that arrives after its session is for the next day: longer than a login and an order take */
const ON_ITS_WAY_MS = 2 * 60_000;

/** Before the session opens E.SUN takes a pre-order, and nobody has seen for which day. */
const tradesAtTheCloseOf = (day: string) => [0, ON_ITS_WAY_MS].every((ms) => tradesNow(SESSIONS.after_hours, Date.now() + ms)) && taipeiDay(Date.now()) === day;

/** `key`: the version of the saved key it was prepared with, the only one it may be sent with */
export type Ticket = { key: number; money: Money } & (
  | { kind: "place"; request: OrderRequest; order: OrderObject; amountTwd: number; description: string; memo: string; stock?: StockName; atMost?: AtMost }
  | { kind: "change_price"; ref: OrderRef; price: number; openShares: number; amountTwd: number; orderValueTwd: number; description: string; stock?: StockName }
  | { kind: "cancel"; ref: OrderRef; quantity: number; shares: number; openShares: number; description: string }
);

export interface Prepared {
  id: string;
  ticket: Ticket;
  money: Money;
  description: string;
  /** The approval page, for apps that can't ask in the chat */
  approveUrl: string;
  expiresAt: string;
  /** Its price wasn't compared with a limit band: it trades on a later day, or market data had none of today */
  bandUnchecked?: boolean;
}

export interface Outcome {
  /** "declined": the person said no. "refused": this server didn't send it. "failed": E.SUN didn't take it. "unconfirmed": it may have. */
  status: "sent" | "declined" | "refused" | "failed" | "unconfirmed";
  message: string;
  /** Which of the owner's limits it went over */
  limit?: Extract<Reservation, { ok: false }>["reason"];
  orderNo?: string;
  /** Missing when the order itself is gone or can't be opened */
  money?: Money;
  /** After a no: one like it that a person said yes to, and that is or may be at E.SUN */
  another?: { status: "sent" | "unconfirmed"; description: string };
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

function sealer(env: Env): Sealer {
  return new Sealer(() => encryptionKey(env));
}

/** The key an order is being prepared with, read before anything else is asked with it. */
async function keyInUse(env: Env): Promise<{ key: number; money: Money; where: string }> {
  // 0 is no saved key's version: a made-up order never reaches E.SUN, even if demo mode is turned off meanwhile
  if (demoMode(env)) return { key: 0, money: "demo", where: "demo: made-up account" };
  const saved = await vaultOf(env).credentials();
  if (!saved) return { key: 0, money: "demo", where: "no E.SUN key" };
  const money = moneyIn(saved.info.environment);
  return { key: saved.version, money, where: money === "practice" ? "simulation (practice) environment" : "production: real money" };
}

async function saveTicket(env: Env, origin: string, { key, money, where }: Awaited<ReturnType<typeof keyInUse>>, prepared: DistributiveOmit<Ticket, "key" | "money">): Promise<Prepared> {
  const ticket: Ticket = { ...prepared, key, money, description: `${prepared.description} · ${where}` };
  const id = randomId();
  await vaultOf(env).createTicket(id, await sealer(env).seal(`order:${id}`, ticket), TICKET_TTL_MS);
  return { id, ticket, money, description: ticket.description, approveUrl: `${origin}/approve/${id}`, expiresAt: new Date(Date.now() + TICKET_TTL_MS).toISOString() };
}

/**
 * Refuses a price outside today's limit band. An order for a later day has that
 * day's band, which nobody has yet: it passes unchecked, as it does without
 * market data of today. Gives the stock's name, for the page.
 */
async function checkLimitBand(env: Env, symbol: string, price: number, apCode: string): Promise<{ bandUnchecked: boolean; stock?: StockName }> {
  const stock = await stockToday(env, symbol);
  const now = Date.now();
  const band = stock?.date === taipeiDay(now) && tradesToday(apCode, now) ? stock.band : null;
  if (band && (price > band.limitUp || price < band.limitDown)) {
    throw new OrderRuleError(`${price.toFixed(2)} TWD is outside today's limit band for ${symbol} (${band.limitDown.toFixed(2)}–${band.limitUp.toFixed(2)} TWD). E.SUN would refuse it.`);
  }
  return { bandUnchecked: !band, ...(stock && { stock: { name: stock.name, nameEn: stock.nameEn } }) };
}

async function closingAtMost(env: Env, symbol: string): Promise<{ atMost: AtMost; stock: StockName }> {
  const stock = await stockToday(env, symbol);
  const price = stock?.band?.limitUp;
  if (!stock || !price || !tradesAtTheCloseOf(stock.date)) {
    throw new OrderRuleError(
      `An after_hours order trades at the day's closing price. The most that can be is known only on a trading day from 14:00 to 14:28 in Taiwan, and only when market data has today's limit up for ${symbol}. It isn't known now, so this wasn't prepared.`,
    );
  }
  return { atMost: { price, day: stock.date }, stock: { name: stock.name, nameEn: stock.nameEn } };
}

export async function preparePlace(env: Env, origin: string, account: Account, request: OrderRequest, memo = ""): Promise<Prepared> {
  const using = await keyInUse(env);
  const unit = await account.volumePerUnit(request.symbol.trim().toUpperCase());
  const order = toOrderObject(request, unit);
  const closing = request.price === undefined ? await closingAtMost(env, order.stockNo) : undefined;
  const price = closing?.atMost.price ?? Number(order.price);
  const { bandUnchecked, ...named } = closing ? { ...closing, bandUnchecked: false } : await checkLimitBand(env, order.stockNo, price, order.apCode);
  const description = describeOrder(request, unit, closing?.atMost.price);
  return { ...(await saveTicket(env, origin, using, { kind: "place", request, order, amountTwd: notional({ shares: request.shares, price }), description, memo: memo.slice(0, 50), ...named })), bandUnchecked };
}

async function findOrder(account: Account, orderNo: string, by?: LoginBy): Promise<OrderResult> {
  const { data, stale } = await account.orders(true, by);
  // An older copy may miss a fill or a new price, and the person would confirm what it says
  if (stale) throw new EsunError(`Today's orders can be read only so often, so order ${orderNo} can't be checked right now, and this wasn't sent. Try again in a minute.`);
  // A pre-order gets an order number when it trades; the person may only know the first one
  const o = data.find((r) => orderNumber(r) === orderNo) ?? data.find((r) => preOrderNumber(r) === orderNo);
  if (!o) throw new EsunError(`No order ${orderNo} today.`);
  return o;
}

export async function prepareChangePrice(env: Env, origin: string, account: Account, orderNo: string, price: number): Promise<Prepared> {
  const using = await keyInUse(env);
  const o = await findOrder(account, orderNo);
  const unit = await account.volumePerUnit(o.stockNo);
  if (o.celable !== "1" || openShares(o) === 0) throw new EsunError(`Order ${orderNo} can't be changed any more.`);
  if (o.ordStatus === PRE_ORDER) throw new EsunError(`Order ${orderNo} is a pre-order, and E.SUN doesn't change those. Cancel it and place a new one.`, "AG00006");
  // The after-hours session has one fixed price, though its orders carry the limit flag
  if (o.priceFlag !== LIMIT || o.apCode === SESSIONS.after_hours) throw new EsunError(`Order ${orderNo} isn't a limit order, so it has no price to change. Cancel it and place a limit order instead.`);
  // Throws if the new price is off the tick ladder
  toOrderObject({ symbol: o.stockNo, side: o.buySell === "B" ? "buy" : "sell", shares: unit, price, session: "regular", timeInForce: "ROD", trade: "cash" }, unit);
  const { bandUnchecked, ...named } = await checkLimitBand(env, o.stockNo, price, o.apCode);
  const { amountTwd, orderValueTwd } = priceChangeBooking(o, price);
  const booked = amountTwd > 0 ? `; books ${amountTwd.toLocaleString("en-US")} TWD more against today's order limit` : "";
  const description = `Change order ${orderNo} (${o.buySell === "B" ? "buy" : "sell"} ${o.stockNo}, ${openShares(o)} shares open) from ${o.odPrice} to ${price.toFixed(2)} TWD${booked}`;
  return { ...(await saveTicket(env, origin, using, { kind: "change_price", ref: toOrderRef(o), price, openShares: openShares(o), amountTwd, orderValueTwd, description, ...named })), bandUnchecked };
}

export async function prepareCancel(env: Env, origin: string, account: Account, orderNo: string, shares: number | "all"): Promise<Prepared> {
  const using = await keyInUse(env);
  const o = await findOrder(account, orderNo, "cancel");
  const unit = await account.volumePerUnit(o.stockNo);
  const open = openShares(o);
  if (o.celable !== "1" || open === 0) throw new EsunError(`Order ${orderNo} has nothing left to cancel.`);
  if (shares !== "all" && shares > open) throw new EsunError(`Order ${orderNo} has ${open} shares open; can't cancel ${shares}.`);
  const preOrder = o.ordStatus === PRE_ORDER;
  if (preOrder && shares !== "all" && shares !== open) throw new EsunError(`Order ${orderNo} is a pre-order, and E.SUN cancels those whole. Cancel all of it and place a new one.`, "AG00006");
  const all = shares === "all" || preOrder;
  const quantity = cancelQuantity(o, all ? "all" : shares, unit);
  const what = all ? `all ${open} open shares` : `${shares} of ${open} open shares`;
  return saveTicket(env, origin, using, { kind: "cancel", ref: toOrderRef(o), quantity, shares: all ? open : shares, openShares: open, description: `Cancel ${what} of order ${orderNo} (${o.buySell === "B" ? "buy" : "sell"} ${o.stockNo} at ${o.apCode === SESSIONS.after_hours ? "the day's closing price" : o.odPrice})` });
}

/** A write's error as E.SUN's: anything else came between us and E.SUN, so the order may exist. */
function writeError(err: unknown): EsunError {
  if (err instanceof EsunError) return err;
  return new EsunError(String((err as Error)?.message ?? err), undefined, !(err instanceof NotConfiguredError));
}

/**
 * Null when an earlier version of this server prepared it. Those are sealed
 * as "ticket:…" and lack what the approval page has to show, such as whether
 * it's real money.
 */
function openTicket(env: Env, id: string, sealed: string): Promise<Ticket | null> {
  return sealer(env)
    .open<Ticket>(`order:${id}`, sealed)
    .catch((err: unknown) => {
      if (err instanceof UnsealError) return null;
      throw err;
    });
}

/** The ticket and its description, to show before confirming; null when it's gone, expired or from an earlier version. */
export async function describeTicket(env: Env, id: string): Promise<{ description: string; state: string; ticket: Ticket } | null> {
  const t = await vaultOf(env).peekTicket(id);
  if (!t) return null;
  const ticket = await openTicket(env, id, t.sealed);
  return ticket && { description: ticket.description, state: t.state, ticket };
}

/** The person said no: nothing can send this ticket any more. If a confirmation came first, that one's answer. */
export async function decline(env: Env, id: string, answer = "The user said no to this on the approval page"): Promise<Outcome> {
  const outcome: Outcome = { status: "declined", message: `${answer}, so it wasn't sent to E.SUN.` };
  // If the vault's answer gets lost, what it has on record counts
  const declined = await vaultOf(env).declineTicket(id, JSON.stringify(outcome)).catch(() => false);
  return declined ? withAnother(env, id, outcome) : untaken(env, id);
}

/**
 * What stays the same when an order is asked about again. Its price may not:
 * the market moves meanwhile. For a price change the price is what it's about.
 */
function aim(t: Ticket): string {
  const what = t.kind === "place" ? [t.order.stockNo, t.order.buySell, t.request.shares] : [t.ref.ordNo, t.ref.workDate, t.kind === "cancel" ? t.shares : t.price];
  return [t.money, t.kind, ...what].join();
}

/**
 * A no is about one ticket. When the answer to a yes gets lost, the assistant
 * asks again with a new ticket, and after a no to that one the person must
 * still hear of the first.
 */
async function withAnother(env: Env, id: string, outcome: Outcome): Promise<Outcome> {
  const another = await confirmedAlike(env, id).catch(() => undefined);
  if (!another) return outcome;
  const was = another.status === "sent" ? "sent" : "may have been sent";
  return { ...outcome, message: `${outcome.message} Another one like it was confirmed and ${was}: ${another.description}. Check today's orders.`, another };
}

/** One like this ticket that a person said yes to in the last day, and that is or may be at E.SUN. `asked`: the ticket itself, while it waits for an answer. */
export async function confirmedAlike(env: Env, id: string, asked?: Ticket): Promise<Outcome["another"]> {
  const answered = await vaultOf(env).answeredTickets();
  const own = answered.find((t) => t.id === id);
  const ticket = asked ?? (own && (await openTicket(env, id, own.sealed)));
  if (!ticket) return undefined;
  for (const t of answered.toReversed()) {
    // Without a result it's still being sent, or its answer never came
    const status = t.result ? (JSON.parse(t.result) as Outcome).status : "unconfirmed";
    if (t.id === id || (status !== "sent" && status !== "unconfirmed")) continue;
    const other = await openTicket(env, t.id, t.sealed);
    if (other && aim(other) === aim(ticket)) return { status, description: other.description };
  }
  return undefined;
}

export const whatCame = ({ status }: NonNullable<Outcome["another"]>) => (status === "sent" ? "was sent" : "may have been sent");

/**
 * Runs a ticket the owner confirmed: once, within the budget, never retried.
 * Only call after a person agreed to this ticket's description. `opened` is
 * the signing key, where a person opens it for each order.
 */
export async function execute(env: Env, account: Account, id: string, opened?: OpenedKey, by: OrderSettings["confirm"] = "page"): Promise<Outcome> {
  if (asksForCertificate(env) && !opened) return { status: "refused", message: "Approve this order on its approval page. This wasn't sent to E.SUN." };
  const vault = vaultOf(env);
  // If the vault's answer gets lost, an earlier yes may have sent it: what's on record counts
  const sealed = await vault.takeTicket(id, by).catch(() => null);
  if (!sealed) return untaken(env, id);
  const ticket = await openTicket(env, id, sealed);
  if (!ticket) {
    const outcome: Outcome = { status: "refused", message: "This was prepared before this server was updated, so it wasn't sent to E.SUN. Prepare it again if you still want it." };
    await vault.settleTicket(id, JSON.stringify(outcome));
    return outcome;
  }
  if (ticket.kind === "place" && ticket.order.apCode === SESSIONS.after_hours && !(ticket.atMost && tradesAtTheCloseOf(ticket.atMost.day))) {
    const outcome: Outcome = { status: "refused", message: "This order trades at the day's closing price, and it isn't sure any more that it would trade today, so it wasn't sent to E.SUN. Prepare it again if you still want it." };
    await vault.settleTicket(id, JSON.stringify(outcome));
    return { ...outcome, money: ticket.money };
  }
  const shrinks = ticket.kind === "cancel" || (ticket.kind === "change_price" && ticket.price < Number(ticket.ref.odPrice));
  const reservation = await vault.reserveOrder(ticket.kind === "cancel" ? 0 : ticket.amountTwd, ticket.kind === "change_price" ? ticket.orderValueTwd : undefined, shrinks, ticket.money);
  if (!reservation.ok) {
    const outcome: Outcome = { status: "refused", message: `${reservation.message} This wasn't sent to E.SUN.`, limit: reservation.reason };
    await vault.settleTicket(id, JSON.stringify(outcome));
    return { ...outcome, money: ticket.money };
  }
  let outcome: Outcome;
  try {
    if (ticket.kind === "place") {
      const r = await account.client.placeOrder(ticket.order, ticket.memo, ticket.key, opened);
      outcome = { status: "sent", message: `E.SUN accepted the order: ${ticket.description}. ${r.ordNo ? `Order number ${r.ordNo}.` : "Its number is in today's orders."}`, ...(r.ordNo && { orderNo: r.ordNo }) };
    } else if (ticket.kind === "change_price") {
      await account.client.modifyPrice(ticket.ref, { price: ticket.price }, ticket.key, opened);
      outcome = { status: "sent", message: `E.SUN accepted the change: ${ticket.description}.`, orderNo: ticket.ref.ordNo };
    } else {
      await account.client.cancelQuantity(ticket.ref, ticket.quantity, ticket.key, opened);
      outcome = { status: "sent", message: `E.SUN accepted the cancel: ${ticket.description}.`, orderNo: ticket.ref.ordNo };
    }
  } catch (err) {
    const e = writeError(err);
    const what = `${e.message}${e.code ? ` (${e.code})` : ""}`;
    if (e.maybeSent) {
      // Booked against the budget: it may exist at E.SUN
      outcome = {
        status: "unconfirmed",
        message: `There's no clear answer from E.SUN: ${what}. The order may or may not have gone through: check today's orders before trying again. Don't send it again until then.`,
      };
    } else {
      // Kept booked if this fails: the budget errs on the side of less
      if (reservation.amountTwd > 0) await vault.releaseOrder(reservation.day, reservation.amountTwd, ticket.money).catch(() => undefined);
      if (e.code === KEY_CHANGED) outcome = { status: "refused", message: "The E.SUN key was changed after this was prepared, so it wasn't carried out. It changed nothing at E.SUN. Prepare it again if you still want it." };
      else if (e.code === LOGIN_REFUSED) outcome = { status: "failed", message: `${e.message} It changed nothing at E.SUN. Check the E.SUN login in this server's settings first.` };
      else outcome = { status: "failed", message: `It didn't go through: ${what}. It changed nothing at E.SUN.` };
    }
  }
  // From here nothing may throw: the caller would say this wasn't sent. A
  // ticket left unsettled reads as "may have gone through".
  await vault.settleTicket(id, JSON.stringify(outcome)).catch(() => undefined);
  if (outcome.status === "sent" || outcome.status === "unconfirmed") wakeStream(env).catch(() => undefined);
  await account.changed().catch(() => undefined);
  return { ...outcome, money: ticket.money };
}

/**
 * The answer for a ticket that can't be taken. Another confirmation may have
 * taken it and sent the order, so only one nobody confirmed is "not sent".
 */
async function untaken(env: Env, id: string): Promise<Outcome> {
  const t = await ticketOutcome(env, id).catch(() => null);
  if (t?.state === "done" && t.outcome) return t.outcome;
  if (t?.state === "expired" || t?.state === "unknown") return { status: "refused", message: "This expired before it was confirmed, or was cancelled because the E.SUN key changed, so it wasn't sent to E.SUN.", ...(t.money && { money: t.money }) };
  if (t?.state === "pending") return { status: "refused", message: "This hasn't been sent to E.SUN: the answer couldn't be taken. It still waits for one, and expires within 10 minutes.", ...(t.money && { money: t.money }) };
  return {
    status: "unconfirmed",
    message: "This may have been confirmed already and be on its way to E.SUN. Don't confirm it again: check today's orders in a moment.",
    ...(t?.money && { money: t.money }),
  };
}

/**
 * What happened to a ticket, from one read. Only "expired" and "unknown" mean
 * it wasn't sent; "running" is a ticket someone confirmed whose result isn't
 * recorded, which may never be if that run stopped after sending. `money` is
 * the order's own: the key may have been replaced since.
 */
export async function ticketOutcome(env: Env, id: string): Promise<{ state: "pending" | "expired" | "running" | "done" | "unknown"; outcome?: Outcome; money?: Money }> {
  const t = await vaultOf(env).ticketResult(id);
  if (!t) return { state: "unknown" };
  // What happened counts more than whose money it was: one that can't be opened still gets its answer
  const ticket = await openTicket(env, id, t.sealed).catch(() => null);
  const about = ticket ? { money: ticket.money } : {};
  if (t.state === "done" && t.result) {
    const outcome = { ...(JSON.parse(t.result) as Outcome), ...about };
    return { state: "done", outcome: outcome.status === "declined" ? await withAnother(env, id, outcome) : outcome, ...about };
  }
  if (t.state === "pending") return { state: t.expired ? "expired" : "pending", ...about };
  return { state: "running", ...about };
}
