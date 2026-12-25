/**
 * The account as tools see it: E.SUN's calls behind its published rate limits
 * (docs/trading/reference/rate_limit) and a sealed cache in the vault. When
 * a limit is reached the last answer is served with its time, instead of an
 * error; a write drops what it changes.
 */
import { Sealer } from "./crypto.js";
import { encryptionKey, vaultOf, type Env, type VaultStub } from "./env.js";
import type { EsunClient, Read } from "./esun/client.js";
import type { Market, TransactionRange } from "./esun/types.js";
import { taipeiDay, type LoginBy } from "./vault.js";

interface Policy {
  /** Serve the cached answer without asking E.SUN while it's younger than this, and from the same day in Taiwan */
  freshMs: number;
  /** E.SUN's limit, kept a little under */
  limit: number;
  windowMs: number;
}

const MIN = 60_000;

/** E.SUN: 12/min for inventories, orders, transactions; 3/min settlements; 1 per 3 min balance. */
export const POLICIES = {
  inventories: { freshMs: 30_000, limit: 10, windowMs: MIN },
  orders: { freshMs: 5_000, limit: 10, windowMs: MIN },
  transactions: { freshMs: 60_000, limit: 10, windowMs: MIN },
  settlements: { freshMs: 10 * MIN, limit: 2, windowMs: MIN },
  balance: { freshMs: 3 * MIN, limit: 1, windowMs: 3 * MIN + 5_000 },
  tradeStatus: { freshMs: 10 * MIN, limit: 6, windowMs: MIN },
  marketStatus: { freshMs: 60 * MIN, limit: 6, windowMs: MIN },
  volumePerUnit: { freshMs: 24 * 60 * MIN, limit: 30, windowMs: MIN },
} satisfies Record<string, Policy>;

/** Cached answers are kept this long for when a limit is reached. */
const KEEP_MS = 24 * 60 * MIN;

export interface Answer<T> extends Read<T> {
  /** When E.SUN gave this answer (epoch ms) */
  asOf: number;
  /** True when it came from the cache because E.SUN's limit was reached */
  stale: boolean;
}

export class RateLimitedError extends Error {
  constructor(
    what: string,
    readonly retryAfterMs: number,
  ) {
    super(`E.SUN allows ${what} only so often; try again in ${Math.ceil(retryAfterMs / 1000)} seconds.`);
    this.name = "RateLimitedError";
  }
}

export class Account {
  private vault: VaultStub;
  private sealer: Sealer;

  constructor(
    env: Env,
    readonly client: EsunClient,
    private now: () => number = Date.now,
  ) {
    this.vault = vaultOf(env);
    this.sealer = new Sealer(() => encryptionKey(env));
  }

  private async cached<T>(kind: keyof typeof POLICIES, key: string, fetch: () => Promise<Read<T>>, force = false): Promise<Answer<T>> {
    const policy: Policy = POLICIES[kind];
    const name = `cache:${key}`;
    const { sealed, generation } = await this.vault.cacheLookup(key);
    let hit: (Read<T> & { at: number }) | null = null;
    if (sealed) {
      try {
        const kept = await this.sealer.open<Read<T> & { at: number }>(name, sealed);
        // An earlier version's doesn't say whose money it's about
        if (kept.money) hit = kept;
      } catch {
        hit = null;
      }
    }
    const now = this.now();
    if (hit && !force && now - hit.at < policy.freshMs && taipeiDay(hit.at) === taipeiDay(now)) return { money: hit.money, data: hit.data, asOf: hit.at, stale: false };
    const room = await this.vault.rateLimit(`esun:${kind}`, policy.limit, policy.windowMs);
    if (!room.ok) {
      if (hit) return { money: hit.money, data: hit.data, asOf: hit.at, stale: true };
      throw new RateLimitedError(kind, room.retryAfterMs);
    }
    const { money, data } = await fetch();
    await this.vault.cachePut(key, await this.sealer.seal(name, { money, data, at: now }), KEEP_MS, generation);
    return { money, data, asOf: now, stale: false };
  }

  inventories(force = false) {
    return this.cached("inventories", "inventories", () => this.client.inventories(), force);
  }
  /** `by`: what a login would be for, if it takes one */
  orders(force = false, by?: LoginBy) {
    return this.cached("orders", "orders", () => this.client.orders(by), force);
  }
  orderHistory(start: string, end: string, market: Market = "0") {
    return this.cached("orders", `order-history:${start}:${end}:${market}`, () => this.client.orderHistory(start, end, market));
  }
  transactions(range: TransactionRange) {
    return this.cached("transactions", `transactions:${range}`, () => this.client.transactions(range));
  }
  transactionsByDate(start: string, end: string) {
    return this.cached("transactions", `transactions:${start}:${end}`, () => this.client.transactionsByDate(start, end));
  }
  settlements() {
    return this.cached("settlements", "settlements", () => this.client.settlements());
  }
  balance() {
    return this.cached("balance", "balance", () => this.client.balance());
  }
  tradeStatus() {
    return this.cached("tradeStatus", "trade-status", () => this.client.tradeStatus());
  }
  marketStatus() {
    return this.cached("marketStatus", "market-status", () => this.client.marketStatus());
  }
  async volumePerUnit(symbol: string): Promise<number> {
    return (await this.cached("volumePerUnit", `unit:${symbol}`, () => this.client.volumePerUnit(symbol))).data;
  }

  /** After an order, change or cancel: the next reads ask E.SUN again. */
  async changed(): Promise<void> {
    for (const prefix of ["orders", "order-history", "inventories", "balance", "transactions"]) await this.vault.cacheDrop(prefix);
  }
}
