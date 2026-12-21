/**
 * The vault Durable Object's storage. Methods await nothing but storage, so
 * input gates make each one atomic: no request can slip in between a check
 * and its write.
 */

/** The subset of DurableObjectStorage the vault uses, so tests can pass a Map. */
export interface VaultStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T>(options: { prefix: string; start?: string; limit?: number; reverse?: boolean }): Promise<Map<string, T>>;
}

export interface CredentialInfo {
  /** E.SUN account, shown masked on the setup page */
  account: string;
  /** "simulation" or "production", from the key file's [Core] Environment */
  environment: "simulation" | "production";
  /** The key file's [Core] Entry */
  entry: string;
  savedAt: number;
  /** Certificate expiry (from its file name, YYYYMMDD), when known */
  certExpires?: string;
}

export interface OrderSettings {
  /** Orders are refused until the owner turns them on in setup */
  orders: "off" | "on";
  /** Total value of orders a Taipei day, in TWD */
  dailyLimitTwd: number;
  /** Largest single order, in TWD */
  perOrderLimitTwd: number;
  /** Orders, changes and cancels together */
  actionsPerHour: number;
  /**
   * How a person confirms each order: "page" on this server's approval page
   * with the PIN (every app; the default), or "chat" when the app can ask in
   * the conversation (MCP 2026-07-28 apps; others still get the page). An
   * agent that runs unattended could answer in the chat itself, so "chat" is
   * the owner's explicit choice.
   */
  confirm: "page" | "chat";
}

export const DEFAULT_SETTINGS: OrderSettings = {
  orders: "off",
  dailyLimitTwd: 100_000,
  perOrderLimitTwd: 50_000,
  actionsPerHour: 10,
  confirm: "page",
};

export type Limited = { ok: true } | { ok: false; retryAfterMs: number };

export type Reservation =
  | { ok: true; id: string; day: string; amountTwd: number; usedTwd: number }
  | { ok: false; reason: "orders_off" | "per_order" | "daily" | "hourly"; message: string };

export interface StoredEvent {
  seq: number;
  eventId: string;
  name: string;
  /** Sealed payload */
  sealed: string;
  at: number;
}

const PIN = { perClient: { limit: 5, windowMs: 15 * 60_000 }, all: { limit: 20, windowMs: 86_400_000 } };
const KEEP_EVENTS = 1000;

/** The date in Taipei (UTC+8, no daylight saving), YYYY-MM-DD. */
export function taipeiDay(now: number): string {
  return new Date(now + 8 * 3_600_000).toISOString().slice(0, 10);
}

export class Vault {
  constructor(
    private storage: VaultStorage,
    private now: () => number = Date.now,
  ) {}

  // ---- E.SUN key, certificate and passwords (one sealed record) ----

  async credentials(): Promise<{ sealed: string; info: CredentialInfo; version: number } | null> {
    return (await this.storage.get("credentials")) ?? null;
  }

  async saveCredentials(sealed: string, info: Omit<CredentialInfo, "savedAt">): Promise<number> {
    const prev = await this.credentials();
    const version = (prev?.version ?? 0) + 1;
    await this.storage.put("credentials", { sealed, info: { ...info, savedAt: this.now() }, version });
    return version;
  }

  async clearCredentials(): Promise<void> {
    await this.storage.delete("credentials");
    for (const key of (await this.storage.list({ prefix: "cache:" })).keys()) await this.storage.delete(key);
  }

  async settings(): Promise<OrderSettings> {
    return { ...DEFAULT_SETTINGS, ...(await this.storage.get<Partial<OrderSettings>>("settings")) };
  }

  async saveSettings(s: OrderSettings): Promise<void> {
    await this.storage.put("settings", s);
  }

  // ---- Sliding-window rate limits ----

  async rateLimit(bucket: string, limit: number, windowMs: number): Promise<Limited> {
    const key = `rate:${bucket}`;
    const now = this.now();
    const hits = ((await this.storage.get<number[]>(key)) ?? []).filter((t) => now - t < windowMs);
    if (hits.length >= limit) return { ok: false, retryAfterMs: windowMs - (now - hits[0]!) };
    hits.push(now);
    await this.storage.put(key, hits);
    return { ok: true };
  }

  /** Whether the bucket has room, without using it. */
  private async peek(bucket: string, limit: number, windowMs: number): Promise<Limited> {
    const now = this.now();
    const hits = ((await this.storage.get<number[]>(`rate:${bucket}`)) ?? []).filter((t) => now - t < windowMs);
    return hits.length >= limit ? { ok: false, retryAfterMs: windowMs - (now - hits[0]!) } : { ok: true };
  }

  /**
   * Whether this client may try the PIN now. `pinTag` names the current
   * OWNER_PIN (an HMAC, never the PIN): setting a new PIN clears the lockout.
   */
  async pinAllowed(client: string, pinTag: string): Promise<Limited> {
    if ((await this.storage.get<string>("pin-tag")) !== pinTag) {
      for (const key of (await this.storage.list({ prefix: "rate:pin" })).keys()) await this.storage.delete(key);
      await this.storage.put("pin-tag", pinTag);
    }
    const all = await this.peek("pin", PIN.all.limit, PIN.all.windowMs);
    if (!all.ok) return all;
    return this.peek(`pin:${client}`, PIN.perClient.limit, PIN.perClient.windowMs);
  }

  async pinFailed(client: string): Promise<void> {
    await this.rateLimit(`pin:${client}`, Number.MAX_SAFE_INTEGER, PIN.perClient.windowMs);
    await this.rateLimit("pin", Number.MAX_SAFE_INTEGER, PIN.all.windowMs);
  }

  // ---- Sealed cache of E.SUN answers (E.SUN's own rate limits are tight) ----

  async cacheGet(key: string): Promise<string | null> {
    const hit = await this.storage.get<{ sealed: string; until: number }>(`cache:${key}`);
    return hit && hit.until > this.now() ? hit.sealed : null;
  }

  async cachePut(key: string, sealed: string, ttlMs: number): Promise<void> {
    await this.storage.put(`cache:${key}`, { sealed, until: this.now() + ttlMs });
  }

  async cacheDrop(prefix = ""): Promise<void> {
    for (const key of (await this.storage.list({ prefix: `cache:${prefix}` })).keys()) await this.storage.delete(key);
  }

  // ---- Order budget ----

  /**
   * Checks the owner's limits and books the order's value against today's
   * budget in one step. Call `releaseOrder` if E.SUN never received it.
   * Changes and cancels pass amountTwd 0: they count against the hourly limit only.
   */
  async reserveOrder(amountTwd: number): Promise<Reservation> {
    const s = await this.settings();
    if (s.orders !== "on") {
      return { ok: false, reason: "orders_off", message: "Orders are turned off for this server. The owner can turn them on on the setup page." };
    }
    if (amountTwd > s.perOrderLimitTwd) {
      return { ok: false, reason: "per_order", message: `This order is about ${amountTwd.toLocaleString("en-US")} TWD; the limit for one order is ${s.perOrderLimitTwd.toLocaleString("en-US")} TWD.` };
    }
    const day = taipeiDay(this.now());
    const used = (await this.storage.get<number>(`budget:${day}`)) ?? 0;
    if (used + amountTwd > s.dailyLimitTwd) {
      return {
        ok: false,
        reason: "daily",
        message: `Today's order limit is ${s.dailyLimitTwd.toLocaleString("en-US")} TWD and ${used.toLocaleString("en-US")} TWD is used; this order would go over it.`,
      };
    }
    const hourly = await this.rateLimit("orders", s.actionsPerHour, 3_600_000);
    if (!hourly.ok) {
      return { ok: false, reason: "hourly", message: `At most ${s.actionsPerHour} orders, changes and cancels an hour. Try again in ${Math.ceil(hourly.retryAfterMs / 60_000)} minutes.` };
    }
    await this.storage.put(`budget:${day}`, used + amountTwd);
    return { ok: true, id: crypto.randomUUID(), day, amountTwd, usedTwd: used + amountTwd };
  }

  /** Gives an order's value back to its day's budget: only when E.SUN never received it. */
  async releaseOrder(day: string, amountTwd: number): Promise<void> {
    const used = (await this.storage.get<number>(`budget:${day}`)) ?? 0;
    await this.storage.put(`budget:${day}`, Math.max(0, used - amountTwd));
  }

  async budget(): Promise<{ day: string; usedTwd: number; settings: OrderSettings }> {
    const day = taipeiDay(this.now());
    return { day, usedTwd: (await this.storage.get<number>(`budget:${day}`)) ?? 0, settings: await this.settings() };
  }

  // ---- One-time order confirmations ----

  async createTicket(id: string, sealed: string, ttlMs: number): Promise<void> {
    await this.storage.put(`ticket:${id}`, { sealed, until: this.now() + ttlMs, state: "pending" });
  }

  /** The ticket's sealed order, once: a second take (a double click, a replay) gets null. */
  async takeTicket(id: string): Promise<string | null> {
    const t = await this.storage.get<{ sealed: string; until: number; state: string }>(`ticket:${id}`);
    if (!t || t.state !== "pending" || t.until <= this.now()) return null;
    await this.storage.put(`ticket:${id}`, { ...t, state: "taken" });
    return t.sealed;
  }

  /** The ticket's order without using it (to show it on the approval page). */
  async peekTicket(id: string): Promise<{ sealed: string; state: string } | null> {
    const t = await this.storage.get<{ sealed: string; until: number; state: string }>(`ticket:${id}`);
    return t && t.until > this.now() ? { sealed: t.sealed, state: t.state } : null;
  }

  async settleTicket(id: string, result: string): Promise<void> {
    const t = await this.storage.get<{ sealed: string; until: number; state: string }>(`ticket:${id}`);
    if (t) await this.storage.put(`ticket:${id}`, { ...t, state: "done", result });
  }

  async ticketResult(id: string): Promise<{ state: string; result?: string } | null> {
    const t = await this.storage.get<{ state: string; result?: string }>(`ticket:${id}`);
    return t ? { state: t.state, ...(t.result ? { result: t.result } : {}) } : null;
  }

  // ---- Order and fill events ----

  /** Adds an event once per eventId; returns its sequence number, or null for a duplicate. */
  async appendEvent(e: Omit<StoredEvent, "seq">): Promise<number | null> {
    if (await this.storage.get(`eventid:${e.eventId}`)) return null;
    const seq = ((await this.storage.get<number>("event-seq")) ?? 0) + 1;
    await this.storage.put("event-seq", seq);
    await this.storage.put(`event:${String(seq).padStart(12, "0")}`, { ...e, seq });
    await this.storage.put(`eventid:${e.eventId}`, seq);
    const old = seq - KEEP_EVENTS;
    if (old > 0) {
      const stale = await this.storage.get<StoredEvent>(`event:${String(old).padStart(12, "0")}`);
      if (stale) {
        await this.storage.delete(`event:${String(old).padStart(12, "0")}`);
        await this.storage.delete(`eventid:${stale.eventId}`);
      }
    }
    return seq;
  }

  async events(afterSeq: number, limit = 100): Promise<StoredEvent[]> {
    const start = `event:${String(afterSeq + 1).padStart(12, "0")}`;
    return [...(await this.storage.list<StoredEvent>({ prefix: "event:", start, limit })).values()];
  }

  async lastEventSeq(): Promise<number> {
    return (await this.storage.get<number>("event-seq")) ?? 0;
  }
}
