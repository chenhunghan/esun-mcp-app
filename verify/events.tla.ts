// The order stream's refresh and a client's poll record order changes at the
// same time. Each await on E.SUN or the vault is its own step; sealing is left
// out. One buy order of 1000 shares fills 500 at a time.
import { diffOrders, mergeOrders, type OrderRow } from "../src/order-diff.js";
import { Vault } from "../src/vault.js";
import { memoryStorage } from "./storage.js";

type Caller = "stream" | "poll";
type Phase = "idle" | "read" | "looked" | "done";

const DAY = "2026-12-21";
const TRIES = 3;
const ROUNDS = 2;

const store = new Map<string, unknown>();
const vault = new Vault(memoryStorage(store), () => 0);

let esunFilled = 0;
let phase: Record<Caller, Phase> = { stream: "idle", poll: "idle" };
let seen: Record<Caller, number> = { stream: 0, poll: 0 };
let looked: Record<Caller, { sealed: string | null; version: number }> = { stream: { sealed: null, version: 0 }, poll: { sealed: null, version: 0 } };
let tries: Record<Caller, number> = { stream: 0, poll: 0 };
let rounds: Record<Caller, number> = { stream: 0, poll: 0 };

const row = (filled: number): OrderRow => ({
  orderNo: "o1",
  date: DAY,
  time: "09:00:00",
  symbol: "2330",
  side: "buy",
  session: "regular",
  trade: "cash",
  priceType: "limit",
  timeInForce: "ROD",
  price: 50,
  averageFillPrice: 50,
  orderedShares: 1000,
  filledShares: filled,
  cancelledShares: 0,
  openShares: 1000 - filled,
  countsShares: true,
  cancellable: filled < 1000,
});

export const fill = () => {
  if (esunFilled >= 1000) return;
  esunFilled += 500;
};

export const readOrders = (c: Caller) => {
  if (phase[c] !== "idle" || rounds[c] >= ROUNDS) return;
  seen = { ...seen, [c]: esunFilled };
  tries = { ...tries, [c]: 0 };
  phase = { ...phase, [c]: "read" };
};

export const lookAtSnapshot = async (c: Caller) => {
  if (phase[c] !== "read") return;
  const snapshot = await vault.orderSnapshot();
  looked = { ...looked, [c]: snapshot };
  phase = { ...phase, [c]: "looked" };
};

export const commit = async (c: Caller) => {
  if (phase[c] !== "looked") return;
  const { sealed, version } = looked[c];
  const prevRows = sealed ? (JSON.parse(sealed) as { rows: OrderRow[] }).rows : [];
  const now = [row(seen[c])];
  const events = diffOrders(prevRows, now).map(({ id, event }) => ({ eventId: id, name: "esun.order_updated", sealed: JSON.stringify(event), at: 0 }));
  const copy = JSON.stringify({ day: DAY, rows: mergeOrders(prevRows, now) });
  const ok = await vault.commitOrderChanges(version, events, copy, 86_400_000);
  const tried = tries[c] + 1;
  tries = { ...tries, [c]: tried };
  if (!ok && tried < TRIES) {
    phase = { ...phase, [c]: "read" };
    return;
  }
  rounds = { ...rounds, [c]: rounds[c] + 1 };
  phase = { ...phase, [c]: "idle" };
};

const recordedShares = () =>
  [...store.entries()]
    .filter(([key]) => key.startsWith("event:"))
    .map(([, e]) => JSON.parse((e as { sealed: string }).sealed) as { kind: string; shares?: number })
    .filter((e) => e.kind === "filled")
    .reduce((sum, e) => sum + (e.shares ?? 0), 0);

const snapshotShares = () => {
  const cached = store.get("cache:order-snapshot") as { sealed: string } | undefined;
  return cached ? (JSON.parse(cached.sealed) as { rows: OrderRow[] }).rows.reduce((sum, r) => sum + r.filledShares, 0) : 0;
};

export const fillEventsAddUp = () => recordedShares() <= esunFilled;

// Each recorded fill is in the copy and each fill in the copy was recorded, so
// the next check neither repeats nor drops one
export const eventsMatchSnapshot = () => recordedShares() === snapshotShares();
