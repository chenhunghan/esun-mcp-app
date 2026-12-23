// A check of today's orders is under way while the owner replaces the E.SUN
// key. Both accounts have an order numbered A0001. Real vault and diff; each
// await on E.SUN or the vault is its own step.
import { diffOrders, mergeOrders, type OrderRow } from "../src/order-diff.js";
import { Vault } from "../src/vault.js";
import { memoryStorage } from "./storage.js";

const DAY = "2026-12-22";
const store = new Map<string, unknown>();
const vault = new Vault(memoryStorage(store), () => 0);

let account: "old" | "new" = "old";
let phase: "idle" | "hasVersion" | "read" | "looked" = "idle";
let version = 0;
let readFrom: "old" | "new" = "old";
let looked: { sealed: string | null; version: number } = { sealed: null, version: 0 };
let checks = 0;

const row = (of: "old" | "new"): OrderRow => ({
  orderNo: "A0001",
  date: DAY,
  time: "09:00:00",
  symbol: of === "old" ? "2884" : "0050",
  side: "buy",
  session: "regular",
  trade: "cash",
  priceType: "limit",
  timeInForce: "ROD",
  price: 30,
  averageFillPrice: 30,
  orderedShares: 1000,
  filledShares: 0,
  cancelledShares: 0,
  openShares: 1000,
  countsShares: false,
  cancellable: true,
});

export const readKeyVersion = async () => {
  if (phase !== "idle" || checks >= 3) return;
  version = (await vault.credentials())?.version ?? 0;
  phase = "hasVersion";
};

export const readOrders = () => {
  if (phase !== "hasVersion") return;
  readFrom = account;
  phase = "read";
};

export const lookAtSnapshot = async () => {
  if (phase !== "read") return;
  looked = await vault.orderSnapshot();
  phase = "looked";
};

export const commit = async () => {
  if (phase !== "looked") return;
  const before = looked.sealed ? (JSON.parse(looked.sealed) as { rows: OrderRow[] }).rows : [];
  const now = [row(readFrom)];
  const events = diffOrders(before, now).map(({ id, event }) => ({ eventId: `${readFrom}:${id}`, name: "e", sealed: JSON.stringify(event), at: 0 }));
  await vault.commitOrderChanges(looked.version, events, JSON.stringify({ rows: mergeOrders(before, now) }), 86_400_000, version);
  phase = "idle";
  checks += 1;
};

export const ownerReplacesKey = async () => {
  if (account === "new") return;
  await vault.saveCredentials("new key", { account: "2", environment: "production", entry: "https://x" });
  account = "new";
};

export const copyHoldsOnlyThisAccountsOrders = () => {
  const c = store.get("cache:order-snapshot") as { sealed: string } | undefined;
  return account === "old" || !c || (JSON.parse(c.sealed) as { rows: OrderRow[] }).rows.every((r) => r.symbol === "0050");
};
