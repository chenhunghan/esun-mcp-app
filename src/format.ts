/**
 * E.SUN's answers in shapes people and assistants read: plain names, numbers
 * as numbers, shares rather than lots. Field meanings come from the official
 * SDK's types and docs; "unverified" marks a meaning no real answer has
 * confirmed.
 */
import type { Answer } from "./account.js";
import { countsShares, hasError, openShares, orderNumber, preOrderNumber, SESSIONS, TRADES } from "./esun/rules.js";
import type { Balance, FillSummary, Holding, MarketStatus, OrderHistoryEntry, OrderResult, Settlement, TradeStatus } from "./esun/types.js";

const num = (s: string): number => {
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
};

const SESSION_NAME = Object.fromEntries(Object.entries(SESSIONS).map(([k, v]) => [v, k])) as Record<string, string>;
const TRADE_NAME = Object.fromEntries(Object.entries(TRADES).map(([k, v]) => [v, k])) as Record<string, string>;
const PRICE_TYPE: Record<string, string> = { "0": "limit", "1": "flat", "2": "limit_down", "3": "limit_up", "4": "market" };
const TIF: Record<string, string> = { R: "ROD", I: "IOC", F: "FOK" };

/** YYYYMMDD → YYYY-MM-DD; anything else unchanged */
export function isoDate(d: string): string {
  return /^\d{8}$/.test(d) ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : d;
}

export function asOf<T>(a: Answer<T>): { asOf: string; fromCache: boolean } {
  return { asOf: new Date(a.asOf).toISOString(), fromCache: a.stale };
}

/**
 * Shares held now. E.SUN gives yesterday's balance (昨餘額) and today's trades
 * apart; unverified: that they add up this way, as no doc gives the sum.
 */
function shareCounts(h: Holding) {
  const [sharesYesterday, boughtToday, soldToday, adjustment] = [num(h.qtyL), num(h.qtyBm), num(h.qtySm), num(h.qtyC)];
  // Selling opens a short position, so the same sum could be wrong for one
  const long = h.trade === TRADES.cash || h.trade === TRADES.margin;
  return { shares: long ? sharesYesterday + boughtToday - soldToday + adjustment : null, sharesYesterday, boughtToday, soldToday, adjustment };
}

export function holdings(rows: Holding[]) {
  return rows.map((h) => ({
    symbol: h.stkNo,
    name: h.stkNa,
    trade: TRADE_NAME[h.trade] ?? h.trade,
    ...shareCounts(h),
    averagePrice: num(h.priceAvg),
    breakEvenPrice: num(h.priceEvn),
    price: num(h.priceNow),
    marketValue: num(h.valueNow),
    cost: num(h.costSum),
    unrealizedPnl: num(h.makeASum),
    unrealizedPnlPercent: num(h.makeAPer),
  }));
}

/** Today's or past orders, with shares in every session */
export function orders(rows: (OrderResult | OrderHistoryEntry)[]) {
  return rows.map((o) => {
    const today = "workDate" in o ? o : null;
    return {
      orderNo: today ? orderNumber(today) : o.ordNo,
      // What it was called when it was placed outside trading hours
      ...(today?.ordNo && preOrderNumber(today) ? { preOrderNo: preOrderNumber(today) } : {}),
      date: isoDate(o.ordDate || (today?.workDate ?? "")),
      time: o.ordTime,
      symbol: o.stockNo,
      side: o.buySell === "B" ? "buy" : "sell",
      session: SESSION_NAME[o.apCode] ?? o.apCode,
      trade: TRADE_NAME[o.trade] ?? o.trade,
      priceType: PRICE_TYPE[o.priceFlag] ?? o.priceFlag,
      timeInForce: TIF[o.bsFlag] ?? o.bsFlag,
      // An after-hours order trades at the day's closing price, and E.SUN lists it at 0
      ...(o.apCode !== SESSIONS.after_hours && { price: o.odPrice }),
      averageFillPrice: o.avgPrice,
      orderedShares: o.orgQtyShare,
      filledShares: o.matQtyShare,
      cancelledShares: o.celQtyShare,
      openShares: openShares(o),
      countsShares: countsShares(o.apCode),
      // E.SUN's code: 1 is a pre-order (placed outside trading hours), 2 an order in today's session
      ...(today ? { status: today.ordStatus } : {}),
      cancellable: o.celable === "1",
      ...(today && hasError(today) ? { error: `${today.errCode} ${today.errMsg}`.trim() } : {}),
    };
  });
}

export function fills(rows: FillSummary[]) {
  return rows.map((f) => ({
    symbol: f.stkNo,
    name: f.stkNa,
    side: f.buySell === "B" ? "buy" : "sell",
    tradeDate: isoDate(f.tDate),
    settlementDate: isoDate(f.cDate),
    trade: TRADE_NAME[f.trade] ?? f.trade,
    quantity: num(f.qty),
    averagePrice: num(f.priceAvg),
    value: num(f.priceQty),
    cost: num(f.cost),
    receivable: num(f.recv),
    pnl: num(f.make),
    pnlPercent: num(f.makePer),
    fills: f.matDats.map((d) => ({
      orderNo: d.orderNo,
      time: d.tTime,
      quantity: num(d.qty),
      price: num(d.price),
      fee: num(d.fee),
      tax: num(d.tax),
      ...(d.userDef ? { memo: d.userDef } : {}),
    })),
  }));
}

export function settlements(rows: Settlement[]) {
  // unverified: the sign convention (negative: you pay)
  return rows.map((s) => ({ settlementDate: isoDate(s.date), tradeDate: isoDate(s.cDate), amount: num(s.price) }));
}

export function balance(b: Balance) {
  return { availableBalance: b.availableBalance, exchangeBalance: b.exchangeBalance, reservedForStock: b.stockPreSaveAmount };
}

export function marketStatus(m: MarketStatus) {
  return { isTradingDay: m.isTradingDay, lastTradingDay: isoDate(m.lastTradingDay), nextTradingDay: isoDate(m.nextTradingDay) };
}

export function tradeStatus(t: TradeStatus) {
  return {
    dayTrading: t.dayTradeCode || "none",
    marginCode: t.marginCode || "none",
    shortCode: t.shortCode || "none",
    tradeLimit: t.tradeLimit,
    marginLimit: t.marginLimit,
    shortLimit: t.shortLimit,
  };
}
