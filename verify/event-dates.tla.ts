// Today's orders are checked over two trading days. An order of the first
// evening trades on the second day under its original date, until E.SUN stops
// listing it, and a new order gets the same number. The vault and the order
// diff are the real ones.
import { diffOrders, mergeOrders, type OrderRow } from "../src/order-diff.js";
import { Vault } from "../src/vault.js";
import { memoryStorage } from "./storage.js";

type Day = "2026-12-21" | "2026-12-22";
const DAYS: Day[] = ["2026-12-21", "2026-12-22"];

const store = new Map<string, unknown>();
const vault = new Vault(memoryStorage(store), () => 0);

let filled: Record<Day, number> = { "2026-12-21": 0, "2026-12-22": 0 };
let listed: Record<Day, boolean> = { "2026-12-21": true, "2026-12-22": false };
// Orders a check has seen
let seen: Day[] = [];
let checks = 0;

const row = (date: Day): OrderRow => ({
  orderNo: "A0001",
  date,
  time: "09:00:00",
  symbol: "2884",
  side: "buy",
  session: "regular",
  trade: "cash",
  priceType: "limit",
  timeInForce: "ROD",
  price: 30,
  averageFillPrice: 30,
  orderedShares: 2000,
  filledShares: filled[date],
  cancelledShares: 0,
  openShares: 2000 - filled[date],
  countsShares: false,
  cancellable: filled[date] < 2000,
});

export const fill = (day: Day) => {
  if (!listed[day] || filled[day] >= 2000) return;
  filled = { ...filled, [day]: filled[day] + 1000 };
};

export const orderOnSecondDay = () => {
  if (listed["2026-12-22"]) return;
  listed = { ...listed, "2026-12-22": true };
};

export const esunStopsListingTheFirst = () => {
  if (!listed["2026-12-22"] || !listed["2026-12-21"]) return;
  listed = { ...listed, "2026-12-21": false };
};

export const check = async () => {
  if (checks >= 3) return;
  checks += 1;
  // Newest first, as E.SUN lists them
  const now = DAYS.filter((d) => listed[d])
    .reverse()
    .map(row);
  const snapshot = await vault.orderSnapshot();
  const before = snapshot.sealed ? (JSON.parse(snapshot.sealed) as { rows: OrderRow[] }).rows : [];
  const events = diffOrders(before, now).map(({ id, event }) => ({ eventId: id, name: "e", sealed: JSON.stringify({ id, ...event }), at: 0 }));
  await vault.commitOrderChanges(snapshot.version, events, JSON.stringify({ rows: mergeOrders(before, now) }), 86_400_000, 0);
  seen = DAYS.filter((d) => seen.includes(d) || listed[d]);
};

const recorded = (day: Day) =>
  [...store.entries()]
    .filter(([k]) => k.startsWith("event:"))
    .map(([, e]) => JSON.parse((e as { sealed: string }).sealed) as { id: string; kind: string; shares?: number })
    .filter((e) => e.id.includes(day));

export const everyOrderSeenHasItsAcceptedEvent = () => seen.every((d) => recorded(d).some((e) => e.kind === "accepted"));

export const fillEventsAddUp = () =>
  DAYS.every(
    (d) =>
      recorded(d)
        .filter((e) => e.kind === "filled")
        .reduce((n, e) => n + (e.shares ?? 0), 0) <= filled[d],
  );
