/**
 * A made-up E.SUN account for tests and demo mode (ESUN_DEMO=1): a few
 * holdings, today's orders, and orders that are accepted but never filled
 * (like E.SUN's simulation environment). Nothing here talks to E.SUN.
 */
import { EsunError, type EsunClient, type Money, type Read } from "./client.js";
import type {
  Balance,
  FillSummary,
  Holding,
  MarketStatus,
  OrderHistoryEntry,
  OrderObject,
  OrderRef,
  OrderResult,
  PlaceOrderResponse,
  ReplaceOrderResponse,
  Settlement,
  TradeStatus,
} from "./types.js";

function holding(stkNo: string, stkNa: string, shares: number, avg: number, now: number): Holding {
  const qty = String(shares);
  const value = String(Math.round(shares * now));
  const cost = String(Math.round(shares * avg));
  return {
    apCode: "",
    costQty: qty,
    costSum: cost,
    makeAPer: (((now - avg) / avg) * 100).toFixed(2),
    makeASum: String(Math.round(shares * (now - avg))),
    priceAvg: avg.toFixed(2),
    priceEvn: avg.toFixed(2),
    priceMkt: now.toFixed(2),
    priceNow: now.toFixed(2),
    priceQtySum: cost,
    qtyB: "0",
    qtyBm: "0",
    qtyC: "0",
    qtyL: qty,
    qtyS: "0",
    qtySm: "0",
    recVaSum: value,
    stkNa,
    stkNo,
    sType: "H",
    trade: "0",
    valueMkt: value,
    valueNow: value,
    stkDats: [],
  };
}

export class FakeEsun implements EsunClient {
  placed: OrderResult[] = [];
  calls: string[] = [];
  private seq = 0;

  constructor(private money: Money = "demo") {}

  private read<T>(data: T): Read<T> {
    return { money: this.money, data };
  }

  async inventories(): Promise<Read<Holding[]>> {
    this.calls.push("inventories");
    return this.read([holding("2884", "玉山金", 3000, 26.4, 27.85), holding("0050", "元大台灣50", 2000, 160.2, 178.5)]);
  }
  async orders(): Promise<Read<OrderResult[]>> {
    this.calls.push("orders");
    return this.read(this.placed.map((o) => ({ ...o })));
  }
  async orderHistory(): Promise<Read<(OrderResult & OrderHistoryEntry)[]>> {
    this.calls.push("orderHistory");
    return this.read(this.placed.map((o) => ({ ...o, ackDate: o.ordDate })));
  }
  async transactions(): Promise<Read<FillSummary[]>> {
    this.calls.push("transactions");
    return this.read([]);
  }
  async transactionsByDate(): Promise<Read<FillSummary[]>> {
    this.calls.push("transactionsByDate");
    return this.read([]);
  }
  async settlements(): Promise<Read<Settlement[]>> {
    this.calls.push("settlements");
    return this.read([{ date: "2026-12-23", cDate: "2026-12-21", price: "-52800" }]);
  }
  async balance(): Promise<Read<Balance>> {
    this.calls.push("balance");
    return this.read({ availableBalance: 250_000, exchangeBalance: 0, stockPreSaveAmount: 0, isLatestData: true, updatedAt: 1_797_800_000 });
  }
  async tradeStatus(): Promise<Read<TradeStatus>> {
    this.calls.push("tradeStatus");
    return this.read({ dayTradeCode: "Y", marginCode: "0", shortCode: "0", tradeLimit: 500_000, marginLimit: 0, shortLimit: 0 });
  }
  async marketStatus(): Promise<Read<MarketStatus>> {
    this.calls.push("marketStatus");
    return this.read({ isTradingDay: true, lastTradingDay: "2026-12-18", nextTradingDay: "2026-12-22" });
  }
  async volumePerUnit(): Promise<Read<number>> {
    this.calls.push("volumePerUnit");
    return this.read(1000);
  }
  async placeOrder(order: OrderObject, memo = ""): Promise<PlaceOrderResponse> {
    this.calls.push("placeOrder");
    const ordNo = `F${String(++this.seq).padStart(4, "0")}`;
    const lots = order.apCode === "1" || order.apCode === "2";
    const qty = Number(order.quantity);
    this.placed.push({
      workDate: "20261221",
      ordDate: "20261221",
      ordTime: "090000000",
      ordStatus: "2",
      ordNo,
      preOrdNo: "",
      stockNo: order.stockNo,
      buySell: order.buySell,
      apCode: order.apCode,
      priceFlag: order.priceFlag,
      trade: order.trade,
      odPrice: Number(order.price),
      orgQty: lots ? qty : qty / 1000,
      matQty: 0,
      celQty: 0,
      orgQtyShare: lots ? qty * 1000 : qty,
      matQtyShare: 0,
      celQtyShare: 0,
      celable: "1",
      errCode: "",
      errMsg: "",
      avgPrice: 0,
      bsFlag: order.bsFlag,
      userDef: memo,
    });
    return { retCode: "0", retMsg: "", workDate: "20261221", ordType: "2", ordNo, ordDate: "20261221", ordTime: "090000000" };
  }
  async modifyPrice(order: OrderRef, change: { price: number } | { priceFlag: string }): Promise<ReplaceOrderResponse> {
    this.calls.push("modifyPrice");
    const o = this.find(order.ordNo);
    if ("price" in change) o.odPrice = change.price;
    return { retCode: "0", retMsg: "", ordDate: "20261221", ordTime: "090100000" };
  }
  async cancelQuantity(order: OrderRef, quantity: number): Promise<ReplaceOrderResponse> {
    this.calls.push("cancelQuantity");
    const o = this.find(order.ordNo);
    const lots = o.apCode === "1" || o.apCode === "2";
    const open = o.orgQtyShare - o.matQtyShare - o.celQtyShare;
    const cancel = quantity === 0 ? open : lots ? quantity * 1000 : quantity;
    o.celQtyShare += Math.min(cancel, open);
    // …Qty is lots in every session, fractions for odd lots
    o.celQty = o.celQtyShare / 1000;
    if (o.celQtyShare >= o.orgQtyShare) o.celable = "0";
    return { retCode: "0", retMsg: "", ordDate: "20261221", ordTime: "090200000" };
  }
  async streamUrl(): Promise<string> {
    return "wss://example.invalid/ws";
  }

  private find(ordNo: string): OrderResult {
    const o = this.placed.find((p) => p.ordNo === ordNo);
    if (!o) throw new EsunError(`No order ${ordNo}`);
    return o;
  }
}
