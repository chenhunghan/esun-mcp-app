// Two buy orders of 1,000 shares in one listed stock whose limit band is
// 45.00-55.00. Orders are placed, fill 500 shares at a time at their limit
// price, and have their price changed, in any order. Each step is atomic: the
// question is what gets booked, not a race.
import { notional, priceChangeBooking } from "../src/esun/rules.js";
import { DEFAULT_SETTINGS, Vault } from "../src/vault.js";
import { memoryStorage } from "./storage.js";

// The reservation id is returned, never stored, and the checker can't run the host's crypto
Object.defineProperty(globalThis, "crypto", { value: { randomUUID: () => "reservation" }, configurable: true });

type OrderNo = "o1" | "o2";
type Price = 45 | 50 | 55;
type Order = { price: Price; filled: number; filledTwd: number };

const SHARES = 1000;
const FILL = 500;

const store = new Map<string, unknown>();
const vault = new Vault(memoryStorage(store), () => 0);

let ordersOn = false;
let book: Record<OrderNo, Order | null> = { o1: null, o2: null };

// The order as E.SUN lists it
const listed = (o: Order) => ({ orgQtyShare: SHARES, matQtyShare: o.filled, celQtyShare: 0, odPrice: o.price, avgPrice: o.filled ? o.filledTwd / o.filled : 0 });

export const ownerTurnsOrdersOn = async () => {
  if (ordersOn) return;
  ordersOn = true;
  await vault.saveSettings({ ...DEFAULT_SETTINGS, orders: "on" });
};

export const placeBuy = async (o: OrderNo, price: Price) => {
  if (!ordersOn || book[o] !== null) return;
  const r = await vault.reserveOrder(notional({ shares: SHARES, price }));
  if (!r.ok) return;
  book = { ...book, [o]: { price, filled: 0, filledTwd: 0 } };
};

export const fill = (o: OrderNo) => {
  const order = book[o];
  if (order === null || order.filled >= SHARES) return;
  book = { ...book, [o]: { ...order, filled: order.filled + FILL, filledTwd: order.filledTwd + notional({ shares: FILL, price: order.price }) } };
};

export const changePrice = async (o: OrderNo, price: Price) => {
  const order = book[o];
  if (order === null || order.price === price || order.filled >= SHARES) return;
  const { amountTwd, orderValueTwd } = priceChangeBooking(listed(order), price);
  const r = await vault.reserveOrder(amountTwd, orderValueTwd);
  if (!r.ok) return;
  book = { ...book, [o]: { ...order, price } };
};

const value = (o: OrderNo) => {
  const order = book[o];
  return order === null ? 0 : order.filledTwd + notional({ shares: SHARES - order.filled, price: order.price });
};

const bookedTwd = () => (store.get("budget:1970-01-01") as number | undefined) ?? 0;

export const perOrderLimitHolds = () => value("o1") <= DEFAULT_SETTINGS.perOrderLimitTwd && value("o2") <= DEFAULT_SETTINGS.perOrderLimitTwd;

export const dailyLimitHolds = () => value("o1") + value("o2") <= DEFAULT_SETTINGS.dailyLimitTwd;

// What the orders could cost never exceeds what's booked for them
export const bookingCoversOrders = () => value("o1") + value("o2") <= bookedTwd();
