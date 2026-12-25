/**
 * The vault Durable Object's storage. Methods await nothing but storage, so
 * input gates make each one atomic: no request can slip in between a check
 * and its write.
 */
import { moneyIn, type Money } from "./esun/client.js";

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

/** What a login at E.SUN is for: "owner" is a press or a yes of theirs, "cancel" an assistant reading the orders to prepare one */
export type LoginBy = "usual" | "cancel" | "owner";

export type LoginAttempt = { ok: true } | { ok: false; retryAfterMs: number; /** Because the last one didn't work */ paused: boolean };

export type PinAttempt = { ok: true; at: number } | { ok: false; retryAfterMs: number };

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

/** Sealed one by one, so steps sent at the same moment can't undo each other */
export interface SetupParts {
  key?: string;
  password?: string;
  certificate?: string;
}

interface SetupSteps {
  id: string;
  until: number;
  parts: SetupParts;
}

const PIN = { perClient: { limit: 5, windowMs: 15 * 60_000 }, all: { limit: 20, windowMs: 86_400_000 } };
const DAY_MS = 86_400_000;
/** Below E.SUN's own limits, leaving room for the owner's other tools */
const LOGINS = {
  perMinute: 8,
  perDay: 200,
  /** Of those, only for the owner and for cancelling an order */
  keptPerDay: 40,
  /** An assistant may ask for a cancel again and again */
  cancelsApartMs: 60_000,
  /** After a login that didn't work and that E.SUN didn't refuse, doubled each time: an outage takes about 150 a day */
  pauseMs: 30_000,
  longestPauseMs: 10 * 60_000,
};
const PAUSE = "login-pause";
const KEEP_EVENTS = 1000;
const ORDER_SNAPSHOT = "order-snapshot";
const SETUP = "setup-steps";
/** The ids of finished steps, and until when a page of theirs may still be open */
const USED = "setup-used";
/** How connections that waited for the setup ended, and until when that's kept */
const ENDED = "connections-ended";

export type Ending = "connect" | "cancel";

/** The date in Taipei (UTC+8, no daylight saving), YYYY-MM-DD. */
export function taipeiDay(now: number): string {
  return new Date(now + 8 * 3_600_000).toISOString().slice(0, 10);
}

/** Each kind of money has its own budget a day: practice doesn't use up what the owner allows for real orders. */
const budgetKey = (day: string, money: Money) => `budget:${money === "real" ? "" : `${money}:`}${day}`;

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
    const before = await this.credentials();
    // Counted apart from the key, which a removal deletes: a login with a removed key can't pass for the next one's
    const version = ((await this.storage.get<number>("credentials-version")) ?? before?.version ?? 0) + 1;
    await this.storage.put("credentials-version", version);
    await this.storage.put("credentials", { sealed, info: { ...info, savedAt: this.now() }, version });
    // Orders allowed for practice or for another account aren't allowed with this one's real money
    if (info.environment === "production" && (before?.info.environment !== "production" || before.info.account !== info.account)) await this.storage.put("settings", DEFAULT_SETTINGS);
    await this.dropForOldKey();
    // The same account's copy stays: without it, shares already recorded as filled would be recorded again
    const account = `${info.environment}:${info.account}`;
    if ((await this.storage.get<string>("order-snapshot-account")) !== account) {
      await this.storage.delete(`cache:${ORDER_SNAPSHOT}`);
      await this.storage.put("order-snapshot-account", account);
    }
    return version;
  }

  /** With a `version`, only that login: nothing is deleted when it's gone already, nor when another was saved since, which is false. */
  async clearCredentials(version?: number): Promise<boolean> {
    const saved = await this.credentials();
    if (version !== undefined && version !== saved?.version) return !saved;
    await this.storage.delete("credentials");
    await this.dropForOldKey();
    return true;
  }

  /**
   * What was asked for or prepared with the old key may be for another account
   * or environment: its answers go, and so do the orders nobody confirmed yet.
   * The setup steps go too: their last one would put an older login back.
   */
  private async dropForOldKey(): Promise<void> {
    await this.storage.delete(SETUP);
    const copy = await this.storage.get(`cache:${ORDER_SNAPSHOT}`);
    await this.cacheDrop();
    if (copy) await this.storage.put(`cache:${ORDER_SNAPSHOT}`, copy);
    for (const [key, t] of await this.storage.list<{ state: string }>({ prefix: "ticket:" })) {
      if (t.state === "pending") await this.storage.delete(key);
    }
  }

  async settings(): Promise<OrderSettings> {
    return { ...DEFAULT_SETTINGS, ...(await this.storage.get<Partial<OrderSettings>>("settings")) };
  }

  /**
   * Changes only what's given: another change, or a login that puts them all
   * back, may have come first. More for one order than for the day would mean
   * nothing, so less for the day lowers both. With the `version` of the login
   * it was meant for (0 for none), null and no change when that has changed.
   */
  async saveSettings(change: Partial<OrderSettings>, version?: number): Promise<OrderSettings | null> {
    if (version !== undefined && version !== ((await this.credentials())?.version ?? 0)) return null;
    const next = { ...(await this.settings()), ...change };
    next.perOrderLimitTwd = Math.min(next.perOrderLimitTwd, next.dailyLimitTwd);
    await this.storage.put("settings", next);
    return next;
  }

  // ---- The owner's files and password between the setup steps ----

  /**
   * Keeps one sealed part until the last step. The key file starts over with
   * its own id; the others are taken only for that id, so two windows can't
   * mix one key with another's password. Returns when it's deleted by itself,
   * or null if it wasn't kept.
   */
  async keepSetupPart(id: string, part: keyof SetupParts, sealed: string, ttlMs: number): Promise<number | null> {
    const until = this.now() + ttlMs;
    const before = await this.setupParts(id);
    const parts = part === "key" && before !== "used" ? {} : before;
    if (!parts || parts === "used") return null;
    await this.storage.put(SETUP, { id, until, parts: { ...parts, [part]: sealed } });
    return until;
  }

  /** What the steps with this id have so far; "used" once the last one is through, null when it's gone. */
  async setupParts(id: string): Promise<SetupParts | "used" | null> {
    const s = await this.storage.get<SetupSteps>(SETUP);
    if (s?.id === id && s.until > this.now()) return s.parts;
    return Object.hasOwn(await this.usedSteps(), id) ? "used" : null;
  }

  private async usedSteps(): Promise<Record<string, number>> {
    const used = (await this.storage.get<Record<string, number>>(USED)) ?? {};
    return Object.fromEntries(Object.entries(used).filter(([, until]) => until > this.now()));
  }

  /**
   * The last step, all at once: saves the key made of these parts and deletes
   * them. Null when they're used or gone, so a double press saves and logs in
   * once, and when one of them was replaced meanwhile. The id stays a while, to
   * tell a second press from a lost one and never to start over with it.
   */
  async finishSetup(id: string, parts: SetupParts, sealed: string, info: Omit<CredentialInfo, "savedAt">): Promise<number | null> {
    const s = await this.storage.get<SetupSteps>(SETUP);
    if (s?.id !== id || s.until <= this.now() || JSON.stringify(s.parts) !== JSON.stringify(parts)) return null;
    await this.storage.put(USED, { ...(await this.usedSteps()), [id]: s.until });
    return this.saveCredentials(sealed, info);
  }

  /** The login with something retyped. Null when it was replaced or removed since `version`, so a double press saves it once. */
  async replaceCredentials(version: number, sealed: string, info: Omit<CredentialInfo, "savedAt">): Promise<number | null> {
    return (await this.credentials())?.version === version ? this.saveCredentials(sealed, info) : null;
  }

  /**
   * Ends a connection that waited for the setup, and returns how: whichever
   * came first counts. So a login that's still running can't let an app in
   * after the owner was told that nothing was connected.
   */
  async endConnection(id: string, how: Ending, ttlMs: number): Promise<Ending> {
    const kept = (await this.storage.get<Record<string, { how: Ending; until: number }>>(ENDED)) ?? {};
    const ended = Object.fromEntries(Object.entries(kept).filter(([, e]) => e.until > this.now()));
    const before = ended[id];
    if (before) return before.how;
    await this.storage.put(ENDED, { ...ended, [id]: { how, until: this.now() + ttlMs } });
    return how;
  }

  /** Deletes what the steps have so far, or with `expired` only what's past its time: when to look again, if anything is left. */
  async dropSetup(expired = false): Promise<number | null> {
    const s = await this.storage.get<SetupSteps>(SETUP);
    if (expired && s && s.until > this.now()) return s.until;
    await this.storage.delete(SETUP);
    return null;
  }

  // ---- Sliding-window rate limits ----

  async rateLimit(bucket: string, limit: number, windowMs: number): Promise<Limited> {
    const room = await this.peek(bucket, limit, windowMs);
    if (room.ok) await this.hit(bucket, this.now(), windowMs);
    return room;
  }

  private async hit(bucket: string, at: number, windowMs: number): Promise<void> {
    const key = `rate:${bucket}`;
    const hits = ((await this.storage.get<number[]>(key)) ?? []).filter((t) => at - t < windowMs);
    hits.push(at);
    await this.storage.put(key, hits);
  }

  /** Whether the bucket has room, without using it. */
  private async peek(bucket: string, limit: number, windowMs: number): Promise<Limited> {
    const now = this.now();
    const hits = ((await this.storage.get<number[]>(`rate:${bucket}`)) ?? []).filter((t) => now - t < windowMs);
    // Not simply the oldest: there are more than the limit once the owner lowered it
    return hits.length >= limit ? { ok: false, retryAfterMs: windowMs - (now - hits[hits.length - limit]!) } : { ok: true };
  }

  /**
   * Whether the server may log in at E.SUN now. Counted before it's sent, and
   * only when every limit has room. The usual ones pause after a login that
   * didn't work, so that an outage can't use up what cancelling an order needs.
   */
  async loginAttempt(by: LoginBy): Promise<LoginAttempt> {
    const at = this.now();
    const wait = async (bucket: string, limit: number, windowMs: number) => {
      const room = await this.peek(bucket, limit, windowMs);
      return room.ok ? 0 : room.retryAfterMs;
    };
    const pause = await this.storage.get<{ until: number; ms: number }>(PAUSE);
    const always = Math.max(await wait("esun-login", LOGINS.perMinute, 60_000), await wait("esun-login-day", LOGINS.perDay, DAY_MS));
    const paused = Math.max(0, (pause?.until ?? 0) - at);
    const usual = Math.max(paused, await wait("esun-login-usual", LOGINS.perDay - LOGINS.keptPerDay, DAY_MS));
    let kept = Number.POSITIVE_INFINITY;
    if (by !== "usual") kept = Math.max(await wait("esun-login-kept", LOGINS.keptPerDay, DAY_MS), by === "cancel" ? await wait("esun-login-kept", 1, LOGINS.cancelsApartMs) : 0);
    const retryAfterMs = Math.max(always, Math.min(usual, kept));
    if (retryAfterMs > 0) return { ok: false, retryAfterMs, paused: retryAfterMs === paused };
    await this.hit("esun-login", at, 60_000);
    await this.hit("esun-login-day", at, DAY_MS);
    await this.hit(`esun-login-${usual ? "kept" : "usual"}`, at, DAY_MS);
    if (!usual) {
      const ms = Math.min(pause ? pause.ms * 2 : LOGINS.pauseMs, LOGINS.longestPauseMs);
      await this.storage.put(PAUSE, { until: at + ms, ms });
    }
    return { ok: true };
  }

  /** A login worked or E.SUN refused it, so there's nothing to wait for. */
  async loginAnswered(): Promise<void> {
    await this.storage.delete(PAUSE);
  }

  /**
   * Counts a try of the PIN before it's compared, so tries sent together can't
   * all slip under the lockout; `pinCorrect` takes a right one back. `pinTag`
   * names the current OWNER_PIN (an HMAC, never the PIN): setting a new PIN
   * clears the lockout.
   */
  async pinAttempt(client: string, pinTag: string): Promise<PinAttempt> {
    if ((await this.storage.get<string>("pin-tag")) !== pinTag) {
      for (const key of (await this.storage.list({ prefix: "rate:pin" })).keys()) await this.storage.delete(key);
      await this.storage.put("pin-tag", pinTag);
    }
    const buckets = [
      { bucket: "pin", ...PIN.all },
      { bucket: `pin:${client}`, ...PIN.perClient },
    ];
    for (const { bucket, limit, windowMs } of buckets) {
      const room = await this.peek(bucket, limit, windowMs);
      if (!room.ok) return room;
    }
    const at = this.now();
    for (const { bucket, windowMs } of buckets) await this.hit(bucket, at, windowMs);
    return { ok: true, at };
  }

  async pinCorrect(client: string, at: number): Promise<void> {
    for (const bucket of ["pin", `pin:${client}`]) {
      const hits = (await this.storage.get<number[]>(`rate:${bucket}`)) ?? [];
      const i = hits.indexOf(at);
      if (i === -1) continue;
      hits.splice(i, 1);
      await this.storage.put(`rate:${bucket}`, hits);
    }
  }

  // ---- Sealed cache of E.SUN answers (E.SUN's own rate limits are tight) ----

  async cacheGet(key: string): Promise<string | null> {
    const hit = await this.storage.get<{ sealed: string; until: number }>(`cache:${key}`);
    return hit && hit.until > this.now() ? hit.sealed : null;
  }

  /** The cached answer, and the cache's generation: every drop starts a new one. */
  async cacheLookup(key: string): Promise<{ sealed: string | null; generation: number }> {
    return { sealed: await this.cacheGet(key), generation: await this.cacheGeneration() };
  }

  /** With `generation` from cacheLookup, an answer asked for before a drop isn't kept: it may predate an order. */
  async cachePut(key: string, sealed: string, ttlMs: number, generation?: number): Promise<void> {
    if (generation !== undefined && generation !== (await this.cacheGeneration())) return;
    await this.storage.put(`cache:${key}`, { sealed, until: this.now() + ttlMs });
  }

  async cacheDrop(prefix = ""): Promise<void> {
    await this.storage.put("cache-generation", (await this.cacheGeneration()) + 1);
    for (const key of (await this.storage.list({ prefix: `cache:${prefix}` })).keys()) await this.storage.delete(key);
  }

  private async cacheGeneration(): Promise<number> {
    return (await this.storage.get<number>("cache-generation")) ?? 0;
  }

  // ---- Order budget ----

  /**
   * Checks the owner's limits and books `amountTwd` against today's budget in
   * one step; `orderValueTwd` is what the per-order limit applies to. Call
   * `releaseOrder` if E.SUN never received it. `shrinks`: a cancel or a lower
   * price, which goes through also when the day's limit is below what's used.
   */
  async reserveOrder(amountTwd: number, orderValueTwd = amountTwd, shrinks = false, money: Money = "real"): Promise<Reservation> {
    const s = await this.settings();
    if (s.orders !== "on") {
      return { ok: false, reason: "orders_off", message: "Orders are turned off in the settings." };
    }
    if (orderValueTwd > s.perOrderLimitTwd) {
      return { ok: false, reason: "per_order", message: `This order is about ${orderValueTwd.toLocaleString("en-US")} TWD; the limit for one order is ${s.perOrderLimitTwd.toLocaleString("en-US")} TWD.` };
    }
    const day = taipeiDay(this.now());
    const used = (await this.storage.get<number>(budgetKey(day, money))) ?? 0;
    if (!shrinks && used + amountTwd > s.dailyLimitTwd) {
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
    await this.storage.put(budgetKey(day, money), used + amountTwd);
    return { ok: true, id: crypto.randomUUID(), day, amountTwd, usedTwd: used + amountTwd };
  }

  /** Gives an order's value back to its day's budget: only when E.SUN never received it. */
  async releaseOrder(day: string, amountTwd: number, money: Money = "real"): Promise<void> {
    const used = (await this.storage.get<number>(budgetKey(day, money))) ?? 0;
    await this.storage.put(budgetKey(day, money), Math.max(0, used - amountTwd));
  }

  /**
   * With the environment of the login the limits are for, in one step: with
   * another login they may be others. What's used is that login's money, or
   * `money`; without either only made-up orders can be prepared.
   */
  async budget(money?: Money): Promise<{ day: string; usedTwd: number; settings: OrderSettings; environment: CredentialInfo["environment"] | null }> {
    const day = taipeiDay(this.now());
    const environment = (await this.credentials())?.info.environment ?? null;
    return {
      day,
      usedTwd: (await this.storage.get<number>(budgetKey(day, money ?? (environment ? moneyIn(environment) : "demo")))) ?? 0,
      settings: await this.settings(),
      environment,
    };
  }

  // ---- One-time order confirmations ----

  async createTicket(id: string, sealed: string, ttlMs: number): Promise<void> {
    await this.storage.put(`ticket:${id}`, { sealed, until: this.now() + ttlMs, state: "pending" });
  }

  /** The ticket's sealed order, once: a second take (a double click, a replay) gets null. So does a yes in the chat once the owner wants the approval page. */
  async takeTicket(id: string, by: OrderSettings["confirm"] = "page"): Promise<string | null> {
    const t = await this.storage.get<{ sealed: string; until: number; state: string }>(`ticket:${id}`);
    if (!t || t.state !== "pending" || t.until <= this.now()) return null;
    if (by === "chat" && (await this.settings()).confirm !== "chat") return null;
    await this.storage.put(`ticket:${id}`, { ...t, state: "taken" });
    return t.sealed;
  }

  /** The ticket's order without using it (to show it on the approval page). */
  async peekTicket(id: string): Promise<{ sealed: string; state: string } | null> {
    const t = await this.storage.get<{ sealed: string; until: number; state: string }>(`ticket:${id}`);
    return t && t.until > this.now() ? { sealed: t.sealed, state: t.state } : null;
  }

  /** Ends a ticket the person said no to, in one step: false when it was confirmed first, expired or gone. */
  async declineTicket(id: string, result: string): Promise<boolean> {
    const t = await this.storage.get<{ sealed: string; until: number; state: string }>(`ticket:${id}`);
    if (!t || t.state !== "pending" || t.until <= this.now()) return false;
    await this.storage.put(`ticket:${id}`, { ...t, state: "done", result });
    return true;
  }

  async settleTicket(id: string, result: string): Promise<void> {
    const t = await this.storage.get<{ sealed: string; until: number; state: string }>(`ticket:${id}`);
    if (t) await this.storage.put(`ticket:${id}`, { ...t, state: "done", result });
  }

  /** State and expiry in one read: a ticket taken just before it expired is still being sent. With the order, which says whose money it's about. */
  async ticketResult(id: string): Promise<{ state: string; expired: boolean; sealed: string; result?: string } | null> {
    const t = await this.storage.get<{ sealed: string; state: string; until: number; result?: string }>(`ticket:${id}`);
    return t ? { state: t.state, expired: t.until <= this.now(), sealed: t.sealed, ...(t.result ? { result: t.result } : {}) } : null;
  }

  /** The tickets of the last day that a person said yes or no to, oldest first. */
  async answeredTickets(): Promise<{ id: string; sealed: string; result?: string }[]> {
    const tickets = await this.storage.list<{ sealed: string; until: number; state: string; result?: string }>({ prefix: "ticket:" });
    return [...tickets]
      .filter(([, t]) => t.state !== "pending" && t.until > this.now() - 86_400_000)
      .sort(([, a], [, b]) => a.until - b.until)
      .map(([key, t]) => ({ id: key.slice("ticket:".length), sealed: t.sealed, ...(t.result && { result: t.result }) }));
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

  /** The sealed copy of today's orders that changes were last found against, and its version. */
  async orderSnapshot(): Promise<{ sealed: string | null; version: number }> {
    // Also past its time: a pre-order may wait over a long holiday
    const kept = await this.storage.get<{ sealed: string }>(`cache:${ORDER_SNAPSHOT}`);
    return { sealed: kept?.sealed ?? null, version: (await this.storage.get<number>("order-snapshot-version")) ?? 0 };
  }

  /**
   * Records changes found against snapshot `version` with the copy they lead
   * to, unless another check recorded since: false means compare again with its
   * copy. Also false when the orders were read with another key than the saved
   * one, whose version is `key` (0 for none).
   */
  async commitOrderChanges(version: number, events: Omit<StoredEvent, "seq">[], sealed: string, ttlMs: number, key: number): Promise<boolean> {
    if (((await this.credentials())?.version ?? 0) !== key) return false;
    if (((await this.storage.get<number>("order-snapshot-version")) ?? 0) !== version) return false;
    for (const e of events) await this.appendEvent(e);
    await this.cachePut(ORDER_SNAPSHOT, sealed, ttlMs);
    await this.storage.put("order-snapshot-version", version + 1);
    return true;
  }

  async events(afterSeq: number, limit = 100): Promise<StoredEvent[]> {
    const start = `event:${String(afterSeq + 1).padStart(12, "0")}`;
    return [...(await this.storage.list<StoredEvent>({ prefix: "event:", start, limit })).values()];
  }

  async lastEventSeq(): Promise<number> {
    return (await this.storage.get<number>("event-seq")) ?? 0;
  }
}
