/**
 * Taiwan stock order rules, checked before an order is shown for confirmation
 * or sent. People and assistants speak in shares; E.SUN's regular and
 * after-hours sessions count lots, so the conversion happens here and only
 * here. A mistake no later check can see (shares sent as lots) would be a
 * 1000-times-larger order, so nothing else builds an OrderObject.
 */
import type { ApCode, BsFlag, OrderObject, OrderRef, OrderResult, Side, TradeType } from "./types.js";

export const SESSIONS = {
  regular: "1",
  after_hours: "2",
  after_hours_odd: "3",
  emerging: "4",
  intraday_odd: "5",
} as const satisfies Record<string, ApCode>;
export type Session = keyof typeof SESSIONS;

export const TRADES = {
  cash: "0",
  margin: "3",
  short: "4",
  day_trade_sell: "A",
} as const satisfies Record<string, TradeType>;
export type Trade = keyof typeof TRADES;

export const TIME_IN_FORCE = ["ROD", "IOC", "FOK"] as const;
export type TimeInForce = (typeof TIME_IN_FORCE)[number];
const BS_FLAG: Record<TimeInForce, BsFlag> = { ROD: "R", IOC: "I", FOK: "F" };

/** A limit order as a person states it. */
export interface OrderRequest {
  symbol: string;
  side: "buy" | "sell";
  /** Always shares, in every session */
  shares: number;
  /** Limit price in TWD; none in the after_hours session, which trades at the day's closing price */
  price?: number;
  session: Session;
  timeInForce: TimeInForce;
  trade: Trade;
}

export class OrderRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrderRuleError";
  }
}

const SYMBOL = /^[0-9A-Z]{4,6}$/;

/** ETFs (00…), ETNs (02…) and REITs (01…T) trade in finer ticks. Other certificates starting 01 have those of shares. */
function hasFineTicks(symbol: string): boolean {
  return /^0[02]|^01\d{3}T$/.test(symbol);
}

/** The tick size at a price, in hundredths of a TWD (TWSE/TPEx rules since 2005; ETFs since 2015). */
export function tickCents(price: number, symbol: string): number {
  if (hasFineTicks(symbol)) return price < 50 ? 1 : 5;
  if (price < 10) return 1;
  if (price < 50) return 5;
  if (price < 100) return 10;
  if (price < 500) return 50;
  if (price < 1000) return 100;
  return 500;
}

/** The price in whole hundredths of a TWD, or null if it has more decimals than that. */
function cents(price: number): number | null {
  const c = Math.round(price * 100);
  return Math.abs(c - price * 100) < 1e-6 ? c : null;
}

function noPrice(price: number | undefined): string {
  if (price !== undefined) throw new OrderRuleError("An after_hours order trades at the day's closing price, not at a price of your own: leave the price out.");
  // The only form E.SUN was seen to take
  return "";
}

/** On the tick ladder, and written as the SDK does: 30.5, 31 */
function limitPrice(price: number | undefined, symbol: string): string {
  if (!price || !(price > 0) || !Number.isFinite(price)) throw new OrderRuleError("A limit price above 0 is required.");
  const c = cents(price);
  if (c === null) throw new OrderRuleError(`${price} has more than two decimals.`);
  const tick = tickCents(price, symbol);
  if (c % tick !== 0) {
    throw new OrderRuleError(`${price} isn't on a valid tick: at this price ${symbol} moves in steps of ${(tick / 100).toFixed(2)} TWD.`);
  }
  return String(c / 100);
}

/**
 * The OrderObject for a request, with lots for the sessions that count lots.
 * `sharesPerLot` comes from E.SUN (volumePerUnit), 1000 for nearly every stock.
 */
export function toOrderObject(req: OrderRequest, sharesPerLot: number): OrderObject {
  const symbol = req.symbol.trim().toUpperCase();
  if (!SYMBOL.test(symbol)) throw new OrderRuleError(`"${req.symbol}" isn't a Taiwan stock code (4 to 6 digits or letters).`);
  if (!Number.isSafeInteger(req.shares) || req.shares < 1) throw new OrderRuleError("Shares must be a whole number of at least 1.");
  if (!Number.isSafeInteger(sharesPerLot) || sharesPerLot < 1) throw new OrderRuleError("E.SUN gave no lot size for this stock.");
  const price = req.session === "after_hours" ? noPrice(req.price) : limitPrice(req.price, symbol);

  let quantity: number;
  switch (req.session) {
    case "regular":
    case "after_hours": {
      if (req.shares % sharesPerLot !== 0) {
        throw new OrderRuleError(
          `${req.shares} shares isn't a whole number of lots (${sharesPerLot} shares each). Use the intraday_odd or after_hours_odd session for the remainder.`,
        );
      }
      quantity = req.shares / sharesPerLot;
      if (quantity > 499) throw new OrderRuleError(`At most 499 lots in one order (${499 * sharesPerLot} shares).`);
      break;
    }
    case "intraday_odd":
    case "after_hours_odd":
      if (req.shares >= sharesPerLot) {
        throw new OrderRuleError(`Odd-lot orders are for fewer than ${sharesPerLot} shares; use the regular session for whole lots.`);
      }
      quantity = req.shares;
      break;
    case "emerging":
      if (req.shares > 499_000 || (req.shares > 1000 && req.shares % 1000 !== 0)) {
        throw new OrderRuleError("Emerging-board orders are 1 to 1000 shares, or whole thousands up to 499,000.");
      }
      quantity = req.shares;
      break;
    default:
      throw new OrderRuleError(`Unknown session "${String(req.session)}".`);
  }
  if (req.session !== "regular" && req.timeInForce !== "ROD") {
    throw new OrderRuleError("IOC and FOK are only for the regular session.");
  }
  if (req.trade === "day_trade_sell" && req.side !== "sell") throw new OrderRuleError("A day-trade sell must be a sell.");

  const side: Side = req.side === "buy" ? "B" : "S";
  return {
    stockNo: symbol,
    buySell: side,
    price,
    quantity: String(quantity),
    apCode: SESSIONS[req.session],
    priceFlag: "0",
    bsFlag: BS_FLAG[req.timeInForce],
    trade: TRADES[req.trade],
  };
}

/** In hundredths of a TWD: exact at a limit price, and never less than it is at an average price, which may have more decimals */
const valueCents = (o: { shares: number; price: number }) => Math.ceil(Number((o.shares * o.price * 100).toFixed(4)));

/** The value at this price in whole TWD, rounded up: the owner's limits say "at most". */
export function notional(o: { shares: number; price: number }): number {
  return Math.ceil(valueCents(o) / 100);
}

/**
 * One line a person can check: "Buy 2,000 shares (2 lots) of 2884 at 25.00 TWD,
 * ROD, cash, regular session". `atMost`: the most the day's closing price can be,
 * for an order without a price.
 */
export function describeOrder(req: OrderRequest, sharesPerLot: number, atMost?: number): string {
  const price = atMost ?? req.price ?? 0;
  const closing = req.session === "after_hours";
  const lots = req.session === "regular" || req.session === "after_hours" ? ` (${req.shares / sharesPerLot} lot${req.shares === sharesPerLot ? "" : "s"})` : "";
  const session = req.session.replaceAll("_", " ");
  const trade = req.trade.replaceAll("_", " ");
  return `${req.side === "buy" ? "Buy" : "Sell"} ${req.shares.toLocaleString("en-US")} shares${lots} of ${req.symbol.toUpperCase()} at ${closing ? "the day's closing price, at most " : ""}${price.toFixed(2)} TWD, ${req.timeInForce}, ${trade}, ${session} session (${closing ? "at most" : "about"} ${notional({ shares: req.shares, price }).toLocaleString("en-US")} TWD)`;
}

const SHARE_SESSIONS = new Set(["3", "4", "5"]);

/** Whether an order's quantities count shares (odd lots, emerging) rather than lots. */
export function countsShares(apCode: string): boolean {
  return SHARE_SESSIONS.has(apCode);
}

/**
 * The reference to an existing order that changes and cancels send back to
 * E.SUN, with orgQty in the unit E.SUN counts that order in: lots, or shares
 * for odd lots and the emerging board. The official SDK gets those shares as
 * floor(orgQty × unit), which loses one when the fraction isn't exact
 * (1.005 × 1000 is 1004.999…); orgQtyShare is already whole shares.
 */
export function toOrderRef(o: OrderResult): OrderRef {
  const orgQty = countsShares(o.apCode) ? o.orgQtyShare : o.orgQty;
  if (!Number.isSafeInteger(orgQty) || orgQty < 0) throw new OrderRuleError(`E.SUN reported order ${orderNumber(o)} for ${orgQty}, which isn't a whole quantity.`);
  return {
    workDate: o.workDate,
    ordStatus: o.ordStatus,
    apCode: o.apCode,
    trade: o.trade,
    buySell: o.buySell,
    stockNo: o.stockNo,
    orgQty: String(orgQty),
    priceFlag: o.priceFlag,
    // As the SDK's wrapper writes the number back: 30.5, 31
    odPrice: String(o.odPrice),
    bsFlag: o.bsFlag,
    ordNo: orderNumber(o),
  };
}

/**
 * The number E.SUN knows an order by. One placed outside trading hours is a
 * pre-order, which has only a pre-order number.
 */
export function orderNumber(o: Pick<OrderResult, "ordNo" | "preOrdNo">): string {
  return o.ordNo || o.preOrdNo;
}

/** The number an order had while it was a pre-order, or "": zeros stand for none, as in E.SUN's other fields. */
export function preOrderNumber(o: Pick<OrderResult, "preOrdNo">): string {
  return /[^0]/.test(o.preOrdNo) ? o.preOrdNo : "";
}

/** ordStatus of an order placed outside trading hours, waiting for the next session */
export const PRE_ORDER = "1";

/** Whether E.SUN reports an error on an order: its code for none is empty or all zeros. */
export function hasError(o: Pick<OrderResult, "errCode">): boolean {
  return /[^0]/.test(o.errCode);
}

type ShareCounts = Pick<OrderResult, "orgQtyShare" | "matQtyShare" | "celQtyShare">;

/** Shares still open on an order (ordered minus filled minus cancelled). */
export function openShares(o: ShareCounts): number {
  return Math.max(0, o.orgQtyShare - o.matQtyShare - o.celQtyShare);
}

/**
 * What a new limit price books against the order limits: the open shares'
 * rise in value, and the order's value after it for the per-order limit. A
 * lower price books nothing and isn't held to the per-order limit, which may
 * have been lowered since: it only makes the order smaller.
 */
export function priceChangeBooking(o: ShareCounts & Pick<OrderResult, "odPrice" | "avgPrice">, price: number): { amountTwd: number; orderValueTwd: number } {
  const open = openShares(o);
  if (open === 0 || price <= o.odPrice) return { amountTwd: 0, orderValueTwd: 0 };
  const amountTwd = Math.ceil((valueCents({ shares: open, price }) - valueCents({ shares: open, price: o.odPrice })) / 100);
  // Shares that filled before a lower price filled above it; the limit price stands in when no average is given
  const filledAt = Math.max(o.avgPrice, o.odPrice);
  return { amountTwd, orderValueTwd: Math.ceil((valueCents({ shares: o.matQtyShare, price: filledAt }) + valueCents({ shares: open, price })) / 100) };
}

/**
 * What modifyVolume takes to cancel `shares` of an order: lots in lot
 * sessions, shares otherwise. 0 cancels all that's left (E.SUN's meaning).
 */
export function cancelQuantity(o: Pick<OrderResult, "apCode">, shares: number | "all", sharesPerLot: number): number {
  if (shares === "all") return 0;
  if (!Number.isSafeInteger(shares) || shares < 1) throw new OrderRuleError("Shares to cancel must be a whole number of at least 1, or all.");
  if (countsShares(o.apCode)) return shares;
  if (shares % sharesPerLot !== 0) throw new OrderRuleError(`This order counts lots: cancel a whole number of lots (${sharesPerLot} shares each).`);
  return shares / sharesPerLot;
}
