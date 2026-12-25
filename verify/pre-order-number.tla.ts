// An order placed in the evening gets an order number the next day, and maybe
// that day's date. The evening's day had an order with the same number. The
// server is updated at any time: before that, its copy kept only one number of
// each order. An answer from before it traded may come late. The vault and the order diff are the real ones.
import { diffOrders, mergeOrders, type OrderRow } from "../src/order-diff.js";
import { Vault } from "../src/vault.js";
import { memoryStorage } from "./storage.js";

const EVENING = "2026-12-21";
const NEXT_DAY = "2026-12-22";

const store = new Map<string, unknown>();
const vault = new Vault(memoryStorage(store), () => 0);

let updated = false;
let trades = false;
let date = EVENING;
let filled = 0;
let daytimeListed = true;
let checks = 0;
let mayComeLate = false;
let announcedBefore = false;
// What the updated server recorded of the evening's order
let accepted = 0;
let counted = 0;
let filledWhenChecked = 0;

const row = (o: Partial<OrderRow>): OrderRow => ({
  orderNo: "A0001",
  date: EVENING,
  time: "09:30:00",
  symbol: "2884",
  side: "buy",
  session: "regular",
  trade: "cash",
  priceType: "limit",
  timeInForce: "ROD",
  price: 30,
  averageFillPrice: 30,
  orderedShares: 2000,
  filledShares: 0,
  cancelledShares: 0,
  openShares: 2000,
  countsShares: false,
  status: "2",
  cancellable: true,
  ...o,
});

const evenings = (): OrderRow => {
  const o = { time: "20:00:00", date, filledShares: filled, openShares: 2000 - filled };
  return trades ? row({ ...o, preOrderNo: "P0000123" }) : row({ ...o, orderNo: "P0000123", status: "1" });
};

const oneNumber = ({ preOrderNo: _number, ...o }: OrderRow): OrderRow => o;

export const update = () => {
  updated = true;
};

export const tradingStarts = (dateMoves: boolean) => {
  if (trades) return;
  trades = true;
  mayComeLate = updated;
  if (dateMoves) date = NEXT_DAY;
};

export const fill = () => {
  if (!trades || filled >= 2000) return;
  filled += 1000;
};

export const esunStopsListingTheDaytimeOrder = () => {
  if (!trades) return;
  daytimeListed = false;
};

export const lateAnswer = async () => {
  if (!mayComeLate) return;
  mayComeLate = false;
  const listed = [row({ orderNo: "P0000123", status: "1", time: "20:00:00" }), row({})];
  const snapshot = await vault.orderSnapshot();
  const before = snapshot.sealed ? (JSON.parse(snapshot.sealed) as { rows: OrderRow[] }).rows : [];
  const changes = diffOrders(before, listed);
  await vault.commitOrderChanges(snapshot.version, [], JSON.stringify({ rows: mergeOrders(before, listed) }), 86_400_000, 0);
  accepted += changes.filter((c) => c.event.orderNo === "P0000123" && c.event.kind === "accepted").length;
  looked = true;
};

export const check = async () => {
  if (checks >= 4) return;
  checks += 1;
  const listed = [evenings(), ...(daytimeListed ? [row({})] : [])];
  const now = updated ? listed : listed.map(oneNumber);
  const snapshot = await vault.orderSnapshot();
  const before = snapshot.sealed ? (JSON.parse(snapshot.sealed) as { rows: OrderRow[] }).rows : [];
  const changes = diffOrders(before, now);
  await vault.commitOrderChanges(snapshot.version, [], JSON.stringify({ rows: mergeOrders(before, now) }), 86_400_000, 0);
  if (!updated) {
    announcedBefore = true;
    filledWhenChecked = filled;
    return;
  }
  const own = changes.filter((c) => c.event.orderNo === "P0000123" || c.event.preOrderNo === "P0000123");
  accepted += own.filter((c) => c.event.kind === "accepted").length;
  counted += own.filter((c) => c.event.kind === "filled").reduce((n, c) => n + (c.event.shares ?? 0), 0);
  recordedAll = counted === filled - (announcedBefore ? filledWhenChecked : 0);
  looked = true;
};
let recordedAll = true;
let looked = false;

export const theUpdatedServerAnnouncesItOnceOrNotAgain = () => !looked || accepted === (announcedBefore ? 0 : 1);

export const everyFilledShareIsRecordedOnce = () => recordedAll;
