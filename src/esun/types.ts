/**
 * E.SUN's own shapes, as the official SDK (esun-trade 2.2.0) returns them:
 * the native core's renamed and converted fields, with the JS wrapper's
 * memo → userDef. Values are strings unless typed otherwise, and codes in
 * answers are whatever string E.SUN sent; the code unions below are for
 * what we send.
 */

/** "B" buy, "S" sell */
export type Side = "B" | "S";

/** Session/board: 1 regular (lots), 2 after-hours fixed price (lots), 3 after-hours odd lot (shares), 4 emerging board (shares), 5 intraday odd lot (shares) */
export type ApCode = "1" | "2" | "3" | "4" | "5";

/** 0 cash, 3 margin purchase, 4 short sale, A day-trade sell */
export type TradeType = "0" | "3" | "4" | "A";

/** 0 limit, 1 flat (previous close), 2 limit down, 3 limit up, 4 market */
export type PriceFlag = "0" | "1" | "2" | "3" | "4";

/** R rest of day, I immediate or cancel, F fill or kill */
export type BsFlag = "R" | "I" | "F";

/** 0 all, 1 TWSE, 2 TPEx, 3 emerging */
export type Market = "0" | "1" | "2" | "3";

/** What the core's `order()` takes. Quantity is lots for apCode 1/2, shares otherwise. */
export interface OrderObject {
  stockNo: string;
  buySell: Side;
  price: string;
  quantity: string;
  apCode: ApCode;
  priceFlag: PriceFlag;
  bsFlag: BsFlag;
  trade: TradeType;
}

export interface PlaceOrderResponse {
  retCode: string;
  retMsg: string;
  workDate: string;
  ordType: string;
  ordNo: string;
  ordDate: string;
  ordTime: string;
}

export interface ReplaceOrderResponse {
  retCode: string;
  retMsg: string;
  ordDate: string;
  ordTime: string;
}

/**
 * One of today's orders (getOrderResults). E.SUN counts apCode 3/4/5 in shares
 * and every other apCode in lots; here `…Qty` is always lots (fractions for
 * odd lots) and `…QtyShare` always whole shares.
 */
export interface OrderResult {
  workDate: string;
  ordDate: string;
  ordTime: string;
  ordStatus: string;
  ordNo: string;
  preOrdNo: string;
  stockNo: string;
  /** Side */
  buySell: string;
  /** ApCode */
  apCode: string;
  /** PriceFlag */
  priceFlag: string;
  /** TradeType */
  trade: string;
  odPrice: number;
  orgQty: number;
  matQty: number;
  celQty: number;
  orgQtyShare: number;
  matQtyShare: number;
  celQtyShare: number;
  /** "1" while the order can still be changed or cancelled */
  celable: string;
  errCode: string;
  errMsg: string;
  avgPrice: number;
  /** BsFlag */
  bsFlag: string;
  /** The memo given when the order was placed */
  userDef: string;
}

/**
 * A past order (getOrderResultHistory). E.SUN sends no apCode: it is "1" for
 * board lots, otherwise "3" (placed 13:40 to 14:30) or "5"; priceFlag is
 * always "0".
 */
export interface OrderHistoryEntry {
  ackDate: string;
  ordDate: string;
  ordTime: string;
  apCode: string;
  priceFlag: string;
  ordNo: string;
  stockNo: string;
  buySell: string;
  trade: string;
  odPrice: number;
  orgQty: number;
  matQty: number;
  celQty: number;
  orgQtyShare: number;
  matQtyShare: number;
  celQtyShare: number;
  celable: string;
  avgPrice: number;
  bsFlag: string;
  userDef: string;
}

/**
 * The fields that identify an existing order when changing or cancelling it,
 * as the modify plaintexts carry them. `orgQty` is a whole number: lots for
 * apCode 1/2, shares otherwise.
 */
export interface OrderRef {
  workDate: string;
  ordStatus: string;
  apCode: string;
  trade: string;
  buySell: string;
  stockNo: string;
  orgQty: string;
  priceFlag: string;
  odPrice: string;
  bsFlag: string;
  ordNo: string;
}

export interface StockLot {
  buySell: string;
  costR: string;
  fee: string;
  makeA: string;
  makeAPer: string;
  ordNo: string;
  payN: string;
  price: string;
  priceEvn: string;
  qty: string;
  qtyC: string;
  qtyH: string;
  qtyR: string;
  tDate: string;
  tax: string;
  taxG: string;
  trade: string;
  tTime: string;
  valueMkt: string;
  valueNow: string;
  userDef: string;
}

export interface Holding {
  /** Empty unless E.SUN sends one */
  apCode: string;
  costQty: string;
  costSum: string;
  makeAPer: string;
  makeASum: string;
  priceAvg: string;
  priceEvn: string;
  priceMkt: string;
  priceNow: string;
  priceQtySum: string;
  qtyB: string;
  qtyBm: string;
  qtyC: string;
  qtyL: string;
  qtyS: string;
  qtySm: string;
  recVaSum: string;
  stkNa: string;
  stkNo: string;
  sType: string;
  trade: string;
  valueMkt: string;
  valueNow: string;
  stkDats: StockLot[];
}

export interface Fill {
  buySell: string;
  cDate: string;
  dbFee: string;
  fee: string;
  make: string;
  makePer: string;
  orderNo: string;
  payN: string;
  price: string;
  priceQty: string;
  qty: string;
  sType: string;
  stkNa: string;
  stkNo: string;
  tDate: string;
  /** Empty unless E.SUN sends one */
  tTime: string;
  tax: string;
  taxG: string;
  trade: string;
  userDef: string;
}

export interface FillSummary {
  buySell: string;
  cDate: string;
  cost: string;
  make: string;
  makePer: string;
  priceAvg: string;
  priceQty: string;
  qty: string;
  recv: string;
  stkNa: string;
  stkNo: string;
  sType: string;
  tDate: string;
  trade: string;
  matDats: Fill[];
}

export interface Balance {
  availableBalance: number;
  exchangeBalance: number;
  stockPreSaveAmount: number;
  isLatestData: boolean;
  /** Epoch seconds */
  updatedAt: number;
}

export interface Settlement {
  date: string;
  cDate: string;
  price: string;
}

export interface MarketStatus {
  isTradingDay: boolean;
  lastTradingDay: string;
  nextTradingDay: string;
}

export interface TradeStatus {
  /** Seen: "", "X", "Y", "N", "S" */
  dayTradeCode: string;
  /** Seen: "", "0", "1", "2", "9" */
  marginCode: string;
  shortCode: string;
  tradeLimit: number;
  marginLimit: number;
  shortLimit: number;
}

/** "0d" today, "3d", "1m", "3m" */
export type TransactionRange = "0d" | "3d" | "1m" | "3m";

/** An order acknowledgement from the order/fill WebSocket (convertWsObject). Every value is E.SUN's string. */
export interface AckMessage {
  kind: "ACK";
  workDate: string;
  retDate: string;
  retTime: string;
  ordStatus: string;
  /** Empty for a pre-order (ordStatus "1"), whose number is in preOrdNo */
  ordNo: string;
  preOrdNo: string;
  stockNo: string;
  apCode: string;
  buySell: string;
  trade: string;
  priceFlag: string;
  odPrice: string;
  orgQty: string;
  matQty: string;
  celQty: string;
  celType: string;
  errCode: string;
  errMsg: string;
  action: string;
  beforeQty: string;
  afterQty: string;
  bsFlag: string;
}

/** A fill from the order/fill WebSocket (convertWsObject). */
export interface MatMessage {
  kind: "MAT";
  ordNo: string;
  stockNo: string;
  apCode: string;
  buySell: string;
  trade: string;
  matTime: string;
  matPrice: string;
  matQty: string;
  payPrice: string;
  mktSeqNum: string;
}

export type StreamMessage = AckMessage | MatMessage;
