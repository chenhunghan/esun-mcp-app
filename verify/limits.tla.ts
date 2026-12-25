// The owner sets the day's limit below what's used while an order of one share
// or of 1,000 stands at E.SUN. Price changes are prepared at the price the
// order has then, two at a time, and confirmed later in any order. Each step
// is atomic: the question is what's let through, not a race. Which changes
// shrink an order is restated from execute(), which needs the Workers runtime.
import { notional, priceChangeBooking } from "../src/esun/rules.js";
import { DEFAULT_SETTINGS, Vault, type Reservation } from "../src/vault.js";
import { memoryStorage } from "./storage.js";

// The reservation id is returned, never stored, and the checker can't run the host's crypto
Object.defineProperty(globalThis, "crypto", { value: { randomUUID: () => "reservation" }, configurable: true });

type Price = "24.00" | "25.00" | "25.05";
type Slot = "a" | "b";
type Change = { from: Price; to: Price };

const EARLIER = 40_000;
const LOWERED = 30_000;

const store = new Map<string, unknown>();
const vault = new Vault(memoryStorage(store), () => 0);
const usedTwd = () => (store.get("budget:1970-01-01") as number | undefined) ?? 0;

let started = false;
let limitTwd: number = DEFAULT_SETTINGS.dailyLimitTwd;
let shares: 1 | 1000 | null = null;
let price: Price | null = null;
let change: Record<Slot, Change | null> = { a: null, b: null };
let shrinkingHeldBy: "nothing" | "orders_off" | "per_order" | "daily" | "hourly" = "nothing";
let grewOverTheLimit = false;

export const start = async () => {
  if (started) return;
  started = true;
  // One order earlier, and three more go through in the hour
  await vault.saveSettings({ ...DEFAULT_SETTINGS, orders: "on", actionsPerHour: 4 });
  await vault.reserveOrder(EARLIER);
};

export const ownerLowersTheDaysLimit = async () => {
  if (!started || limitTwd === LOWERED) return;
  limitTwd = LOWERED;
  await vault.saveSettings({ dailyLimitTwd: LOWERED });
};

const notes = (r: Reservation, shrinks: boolean) => {
  if (shrinks) shrinkingHeldBy = r.ok ? "nothing" : r.reason;
  else if (r.ok && usedTwd() > limitTwd) grewOverTheLimit = true;
};

export const place = async (n: 1 | 1000) => {
  if (!started || shares !== null) return;
  const r = await vault.reserveOrder(notional({ shares: n, price: 25 }));
  notes(r, false);
  if (!r.ok) return;
  shares = n;
  price = "25.00";
};

export const prepareChange = (s: Slot, to: Price) => {
  if (price === null || change[s] !== null || to === price || (s === "b" && change.a === null)) return;
  change = { ...change, [s]: { from: price, to } };
};

export const confirmChange = async (s: Slot) => {
  const c = change[s];
  if (c === null || shares === null) return;
  change = { ...change, [s]: null };
  const { amountTwd, orderValueTwd } = priceChangeBooking({ orgQtyShare: shares, matQtyShare: 0, celQtyShare: 0, odPrice: Number(c.from), avgPrice: 0 }, Number(c.to));
  const shrinks = Number(c.to) < Number(c.from);
  const r = await vault.reserveOrder(amountTwd, orderValueTwd, shrinks);
  notes(r, shrinks);
  if (r.ok) price = c.to;
};

export const cancel = async () => {
  if (price === null) return;
  const r = await vault.reserveOrder(0, undefined, true);
  notes(r, true);
  if (r.ok) price = null;
};

export const whatShrinksAnOrderWaitsForNoAmount = () => shrinkingHeldBy !== "daily" && shrinkingHeldBy !== "per_order";

export const nothingElseGoesOverTheDaysLimit = () => !grewOverTheLimit;

export const bookingCoversTheOrder = () => price === null || shares === null || EARLIER + notional({ shares, price: Number(price) }) <= usedTwd();
