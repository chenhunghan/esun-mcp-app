// Open: a price change books nothing against the order limits, so raising a
// buy order's price can take it past them. Whether it should book the increase
// is the owner's call; until then this model fails.
//
// One listed stock with reference price 50.00, so its limit band is
// 45.00-55.00. Each place or change is one step: the question is what gets
// booked, not a race.
import { notional } from "../../src/esun/rules.js";
import { DEFAULT_SETTINGS, Vault } from "../../src/vault.js";
import { memoryStorage } from "../storage.js";

// The reservation id is returned, never stored, and the checker can't run the host's crypto
Object.defineProperty(globalThis, "crypto", { value: { randomUUID: () => "reservation" }, configurable: true });

type OrderNo = "o1" | "o2";
type Price = 45 | 50 | 55;
const SHARES = 1000;

const store = new Map<string, unknown>();
const vault = new Vault(memoryStorage(store), () => 0);

let ordersOn = false;
// Each buy order's limit price at E.SUN, or null before it's placed
let book: Record<OrderNo, Price | null> = { o1: null, o2: null };

export const ownerTurnsOrdersOn = async () => {
  if (ordersOn) return;
  ordersOn = true;
  await vault.saveSettings({ ...DEFAULT_SETTINGS, orders: "on" });
};

export const placeBuy = async (o: OrderNo, price: Price) => {
  if (!ordersOn || book[o] !== null) return;
  const r = await vault.reserveOrder(notional({ shares: SHARES, price }));
  if (!r.ok) return;
  book = { ...book, [o]: price };
};

// execute books 0 TWD for a change_price ticket
export const changePrice = async (o: OrderNo, price: Price) => {
  const current = book[o];
  if (current === null || current === price) return;
  const r = await vault.reserveOrder(0);
  if (!r.ok) return;
  book = { ...book, [o]: price };
};

const value = (o: OrderNo) => {
  const price = book[o];
  return price === null ? 0 : notional({ shares: SHARES, price });
};

export const perOrderLimitHolds = () => value("o1") <= DEFAULT_SETTINGS.perOrderLimitTwd && value("o2") <= DEFAULT_SETTINGS.perOrderLimitTwd;

export const dailyLimitHolds = () => value("o1") + value("o2") <= DEFAULT_SETTINGS.dailyLimitTwd;
