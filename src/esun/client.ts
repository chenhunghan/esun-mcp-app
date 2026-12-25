/**
 * What the tools need from E.SUN. Each method is one API call; rate limits and
 * caching are the caller's job, never the backend's.
 */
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
  PriceFlag,
  ReplaceOrderResponse,
  Settlement,
  TradeStatus,
  TransactionRange,
  Market,
} from "./types.js";
import type { LoginBy } from "../vault.js";

/** The key that signs orders, opened for one order with the certificate's password, and the version of the saved key it belongs to */
export interface OpenedKey {
  version: number;
  key: CryptoKey;
}

/** Whose money an account holds: "practice" is E.SUN's simulation, "demo" a made-up account */
export type Money = "real" | "practice" | "demo";

export const moneyIn = (environment: "simulation" | "production"): Money => (environment === "production" ? "real" : "practice");

/** What E.SUN answered, and whose money it's about: the account of the key it was asked with, which may be replaced by now */
export interface Read<T> {
  money: Money;
  data: T;
}

export interface EsunClient {
  inventories(): Promise<Read<Holding[]>>;
  /** `by`: what a login would be for, if it takes one */
  orders(by?: LoginBy): Promise<Read<OrderResult[]>>;
  /** Dates as YYYY-MM-DD */
  orderHistory(start: string, end: string, market?: Market): Promise<Read<OrderHistoryEntry[]>>;
  transactions(range: TransactionRange): Promise<Read<FillSummary[]>>;
  /** Dates as YYYY-MM-DD */
  transactionsByDate(start: string, end: string): Promise<Read<FillSummary[]>>;
  settlements(): Promise<Read<Settlement[]>>;
  balance(): Promise<Read<Balance>>;
  tradeStatus(): Promise<Read<TradeStatus>>;
  marketStatus(): Promise<Read<MarketStatus>>;
  /** Shares per lot for a symbol (1000 for nearly every stock) */
  volumePerUnit(symbol: string): Promise<Read<number>>;
  /**
   * `key` on this and the other writes: the version of the saved key the
   * person confirmed it for. Refused with KEY_CHANGED when that's not the key in use.
   * `opened` is needed where the signing key is kept locked (LockedKey).
   */
  placeOrder(order: OrderObject, memo: string, key: number, opened?: OpenedKey): Promise<PlaceOrderResponse>;
  /** A new limit price, or a price flag (limit up/down, flat, market) */
  modifyPrice(order: OrderRef, change: { price: number } | { priceFlag: Exclude<PriceFlag, "0"> }, key: number, opened?: OpenedKey): Promise<ReplaceOrderResponse>;
  /** Cancels this many lots (or shares, for odd lots); all remaining cancels the order */
  cancelQuantity(order: OrderRef, quantity: number, key: number, opened?: OpenedKey): Promise<ReplaceOrderResponse>;
  /** The order/fill stream's URL, valid for this login */
  /** fresh: log in again first, after E.SUN refused the last token */
  streamUrl(fresh?: boolean): Promise<string>;
}

/** This server's own code: the saved E.SUN key isn't the one an order was prepared for */
export const KEY_CHANGED = "KEY_CHANGED";

/** This server's own code: E.SUN refused the saved login, and nobody has asked to try it again */
export const LOGIN_REFUSED = "LOGIN_REFUSED";

/** This server's own code: the saved login was sealed with another server key */
export const LOGIN_UNREADABLE = "LOGIN_UNREADABLE";

/** As E.SUN writes its codes: a gateway's own are numbers, and this server's have one letter */
export const ESUN_CODE = /^[A-Z]{2,3}\d{4,5}$/;
/** The refusals of the system behind E.SUN's API, such as a session that's closed */
const TRADING_CODE = /^\d{6}$/;

/**
 * Whether this answer to an order, change or cancel means that E.SUN didn't
 * carry it out: it refused the token or the pace before it looked, or says no
 * with a code of its own. After any other answer the order may exist, also
 * after "Invalid Nonce" (AGA0004): each request has its own nonce, so one used
 * before means that this very request arrived before.
 */
export function surelyRefused(status: number, code = ""): boolean {
  if (code === "AGA0004" || status === 408 || status < 400 || status >= 500) return false;
  return status === 401 || status === 429 || ESUN_CODE.test(code) || TRADING_CODE.test(code);
}

/** An E.SUN call failed. `code` is E.SUN's own (A00001…, O00001…) when known. */
export class EsunError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    /** True when the request may have been carried out anyway (an order may exist) */
    readonly maybeSent = false,
    readonly status?: number,
    /** The answer was the status alone */
    readonly empty = false,
  ) {
    super(message);
    this.name = "EsunError";
  }
}

/** The account isn't set up yet: no key, certificate or passwords saved. */
export class NotConfiguredError extends Error {
  constructor() {
    super("No E.SUN key is set up yet. Open the setup page of this server to add it.");
    this.name = "NotConfiguredError";
  }
}
