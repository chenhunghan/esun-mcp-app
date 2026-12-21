// Two reads of today's orders race two orders being sent. A read that misses
// the cache asks E.SUN and stores the answer; after each order the account's
// cached answers are dropped. Each await on E.SUN or the vault is its own step.
import { Vault } from "../src/vault.js";
import { memoryStorage } from "./storage.js";

type Reader = "a" | "b";
type ReadPhase = "idle" | "missed" | "fetched";

const KEEP_MS = 86_400_000;
const ROUNDS = 2;
const ORDERS = 2;

const store = new Map<string, unknown>();
const vault = new Vault(memoryStorage(store), () => 0);

// E.SUN's list of today's orders, as the number of orders in it
let esunVersion = 0;
let read: Record<Reader, ReadPhase> = { a: "idle", b: "idle" };
let generation: Record<Reader, number> = { a: 0, b: 0 };
let fetched: Record<Reader, number> = { a: 0, b: 0 };
let rounds: Record<Reader, number> = { a: 0, b: 0 };
let order: "idle" | "sent" = "idle";
// E.SUN's version when the cache was last dropped
let droppedAt = 0;

export const lookup = async (r: Reader) => {
  if (read[r] !== "idle" || rounds[r] >= ROUNDS) return;
  const found = await vault.cacheLookup("orders");
  if (found.sealed !== null) {
    rounds = { ...rounds, [r]: rounds[r] + 1 };
    return;
  }
  generation = { ...generation, [r]: found.generation };
  read = { ...read, [r]: "missed" };
};

export const fetch = (r: Reader) => {
  if (read[r] !== "missed") return;
  fetched = { ...fetched, [r]: esunVersion };
  read = { ...read, [r]: "fetched" };
};

export const keep = async (r: Reader) => {
  if (read[r] !== "fetched") return;
  await vault.cachePut("orders", String(fetched[r]), KEEP_MS, generation[r]);
  rounds = { ...rounds, [r]: rounds[r] + 1 };
  read = { ...read, [r]: "idle" };
};

export const sendOrder = () => {
  if (order !== "idle" || esunVersion >= ORDERS) return;
  esunVersion += 1;
  order = "sent";
};

export const accountChanged = async () => {
  if (order !== "sent") return;
  await vault.cacheDrop("orders");
  droppedAt = esunVersion;
  order = "idle";
};

const cachedVersion = () => {
  const entry = store.get("cache:orders") as { sealed: string } | undefined;
  return entry ? Number(entry.sealed) : null;
};

export const noAnswerFromBeforeTheDrop = () => {
  const v = cachedVersion();
  return v === null || v >= droppedAt;
};
