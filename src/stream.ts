/**
 * E.SUN's order/fill WebSocket, held open only on Taipei weekdays from 08:30
 * to 15:05, and then only while an order was sent in the last 15 minutes or
 * today's orders have shares open in a session that is trading. Otherwise it
 * closes the socket and sleeps until an alarm (a later session's open orders,
 * or the next open after an order sent out of hours, and each open after that
 * while it still waits) or until woken: an object holding an outbound socket
 * can't hibernate, so it's billed for every second it stays connected.
 *
 * Frames don't mint events: each burst triggers a read of today's orders,
 * and the same comparison the pollers run records what changed, so a change
 * gets one id whichever side sees it first.
 */
import { DurableObject } from "cloudflare:workers";
import { accountFor, demoMode } from "./backend.js";
import { streamOf, vaultOf, type Env } from "./env.js";
import { NotConfiguredError } from "./esun/client.js";
import { wsMessage } from "./esun/convert.js";
import { hasError, openShares, PRE_ORDER } from "./esun/rules.js";
import type { OrderResult } from "./esun/types.js";
import { recordOrderChanges } from "./events.js";
import { SessionClient } from "./session.js";
import { taipeiDay } from "./vault.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const TAIPEI_OFFSET = 8 * HOUR;

const OPEN_MINUTE_TAIPEI = 8 * 60 + 30;
/** After each close, for the closing call's reports */
const LAST_REPORTS = 5;
const CLOSE_MINUTE_TAIPEI = 15 * 60 + LAST_REPORTS;
/**
 * When each session's orders can still change, by apCode, with some minutes
 * after each close: regular 08:30–13:30, after-hours fixed price 14:00–14:30,
 * after-hours odd lots 13:40–14:30, emerging board 09:00–15:00, intraday odd
 * lots 09:00–13:30.
 */
const SESSION_MINUTES: Record<string, [number, number]> = {
  "1": [OPEN_MINUTE_TAIPEI, 13 * 60 + 30 + LAST_REPORTS],
  "2": [14 * 60, 14 * 60 + 30 + LAST_REPORTS],
  "3": [13 * 60 + 40, 14 * 60 + 30 + LAST_REPORTS],
  "4": [9 * 60, CLOSE_MINUTE_TAIPEI],
  "5": [9 * 60, 13 * 60 + 30 + LAST_REPORTS],
};

const GRACE_MS = 15 * MIN;
const TICK_MS = MIN;
const CHECK_MS = 5 * MIN;
/** After the close, how long to keep trying for one last look at the orders */
const FINAL_CHECK_MS = 15 * MIN;
/** E.SUN's keep-alive is unknown: a socket this quiet may be dead without a close */
const SILENCE_MS = 10 * MIN;
const CONNECT_TIMEOUT_MS = 15_000;
const MAX_RECONNECTS_PER_HOUR = 20;
const MAX_CONNECTED_MS_PER_DAY = 7 * HOUR;
const BACKOFF_BASE_MS = 2_000;
export const BACKOFF_MAX_MS = 5 * MIN;
/** A connection that lasted this long resets the backoff */
const STABLE_MS = MIN;
/** Logins are scarce (E.SUN allows 300 a day): one forced login per half hour at most */
const RELOGIN_EVERY_MS = 30 * MIN;
const REFRESH_DELAY_MS = 1_000;
/** E.SUN's order list may lag the push: look again this much later, then give up until the next sweep */
const FOLLOW_UPS_MS = [3_000, 10_000];
/** Of the account's 10 order reads a minute, leaves most for tools */
const REFRESHES = { limit: 4, windowMs: MIN };
const WATCH_WAKE_MS = MIN;

function midnight(now: number): number {
  return now - ((now + TAIPEI_OFFSET) % DAY);
}

function weekday(now: number): boolean {
  const d = new Date(now + TAIPEI_OFFSET).getUTCDay();
  return d >= 1 && d <= 5;
}

function span(now: number, [from, to]: [number, number]): [number, number] {
  const m = midnight(now);
  return [m + from * MIN, m + to * MIN];
}

/** Whether the stream may be open now. Holidays aren't known here: no order is open on one. */
export function inWindow(now: number): boolean {
  const [from, to] = span(now, [OPEN_MINUTE_TAIPEI, CLOSE_MINUTE_TAIPEI]);
  return weekday(now) && now >= from && now < to;
}

/** Whether an order of this session still trades today when it's sent now, or waits for a later day. Holidays aren't known here either. */
export function tradesToday(apCode: string, now: number): boolean {
  const hours = SESSION_MINUTES[apCode];
  return hours !== undefined && weekday(now) && now < span(now, hours)[1] - LAST_REPORTS * MIN;
}

/** Whether an order of this session sent now goes into the session that's open. */
export function tradesNow(apCode: string, now: number): boolean {
  const hours = SESSION_MINUTES[apCode];
  return hours !== undefined && now >= span(now, hours)[0] && tradesToday(apCode, now);
}

/** The first window opening at or after `now`. */
export function nextOpen(now: number): number {
  for (let d = 0; d < 8; d++) {
    const t = now + d * DAY;
    const [from] = span(t, [OPEN_MINUTE_TAIPEI, CLOSE_MINUTE_TAIPEI]);
    if (weekday(t) && from >= now) return from;
  }
  return now + DAY;
}

/** Today's spans in which an order with shares still open can change, ending after `now`. */
export function liveSpans(orders: OrderResult[], now: number): [number, number][] {
  return orders
    .filter((o) => openShares(o) > 0 && !hasError(o))
    .map((o) => span(now, SESSION_MINUTES[o.apCode] ?? [OPEN_MINUTE_TAIPEI, CLOSE_MINUTE_TAIPEI]))
    .filter(([, to]) => to > now);
}

const waits = (o: OrderResult) => o.ordStatus === PRE_ORDER && openShares(o) > 0 && !hasError(o);

export function backoffMs(failures: number): number {
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1));
  return Math.round(base * (0.8 + 0.2 * Math.random()));
}

interface State {
  graceUntil: number;
  /** An order was sent out of hours: check today's orders at the next open */
  armed: boolean;
  /** An order was still a pre-order when they were last read: it trades on a later day, as after a holiday */
  waiting: boolean;
  failures: number;
  retryAt: number;
  reconnects: number[];
  reloginAt: number;
  spans: [number, number][];
  checkedAt: number;
  /** Set while orders are watched: they get one last look after the close, tried until then at most */
  finalCheckBy: number;
  day: string;
  connectedMs: number;
  badFrames: number;
}

const INITIAL: State = {
  graceUntil: 0,
  armed: false,
  waiting: false,
  failures: 0,
  retryAt: 0,
  reconnects: [],
  reloginAt: 0,
  spans: [],
  checkedAt: 0,
  finalCheckBy: 0,
  day: "",
  connectedMs: 0,
  badFrames: 0,
};

export type WakeReason = "order" | "watch";

/** An open socket, or the HTTP status E.SUN refused it with */
export interface StreamConnection {
  status: number;
  webSocket: WebSocket | null;
}

export class EsunStream extends DurableObject<Env> {
  private ws: WebSocket | null = null;
  private openedAt = 0;
  private lastFrameAt = 0;
  private accountedAt = 0;
  private badFrames = 0;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  /** Orders a frame named, and how many follow-up reads each has had */
  private pending = new Map<string, number>();
  private queue: Promise<unknown> = Promise.resolve();

  /** Starts the stream if it has something to watch; "order" right after an order, change or cancel was sent. */
  async wake(reason: WakeReason = "watch"): Promise<void> {
    if (reason === "watch" && this.ws) return;
    await this.run((s, now) => {
      if (reason !== "order") return;
      s.graceUntil = now + GRACE_MS;
      s.armed = true;
      s.checkedAt = 0;
    });
  }

  async alarm(): Promise<void> {
    await this.run();
  }

  async status(): Promise<{ connected: boolean; connectedMsToday: number; badFramesToday: number; reconnectsLastHour: number; retryAt: number }> {
    const s = await this.load();
    const now = Date.now();
    return {
      connected: this.ws !== null,
      connectedMsToday: s.connectedMs + (this.accountedAt ? now - this.accountedAt : 0),
      badFramesToday: s.badFrames + this.badFrames,
      reconnectsLastHour: s.reconnects.filter((t) => now - t < HOUR).length,
      retryAt: s.retryAt,
    };
  }

  private async load(): Promise<State> {
    return { ...INITIAL, ...(await this.ctx.storage.get<State>("state")) };
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Applies `change`, decides whether to be connected now, and sets the next alarm. */
  private run(change?: (s: State, now: number) => void): Promise<void> {
    return this.serial(async () => {
      const now = Date.now();
      // Woken in demo mode: what the real account waits for stays as it is until that's off
      if (demoMode(this.env)) return this.ctx.storage.setAlarm(now + CHECK_MS);
      const s = await this.load();
      let next: number | null;
      try {
        this.tally(s, now);
        change?.(s, now);
        next = await this.decide(s, now);
      } catch {
        next = inWindow(now) ? now + TICK_MS : null;
      }
      await this.ctx.storage.put("state", s);
      if (next === null) await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(next);
    });
  }

  private tally(s: State, now: number): void {
    const day = taipeiDay(now);
    if (s.day !== day) Object.assign(s, { day, connectedMs: 0, badFrames: 0 });
    if (this.accountedAt) s.connectedMs += Math.max(0, now - this.accountedAt);
    this.accountedAt = this.ws ? now : 0;
    s.badFrames += this.badFrames;
    this.badFrames = 0;
  }

  /** The next alarm, or null to sleep until woken. */
  private async decide(s: State, now: number): Promise<number | null> {
    if (!inWindow(now) || s.connectedMs >= MAX_CONNECTED_MS_PER_DAY) {
      this.disconnect();
      if (s.finalCheckBy) {
        const checked = await this.check(s, now);
        if (!checked && now < s.finalCheckBy) return now + TICK_MS;
      }
      Object.assign(s, { spans: [], checkedAt: 0, finalCheckBy: 0, failures: 0, retryAt: 0 });
      return s.armed || s.waiting ? nextOpen(now + 1) : null;
    }
    s.finalCheckBy = now + FINAL_CHECK_MS;
    const inGrace = now < s.graceUntil;
    // While no socket would tell of a change, reading the orders is the only way to see one
    const unwatched = !this.ws && now < s.retryAt;
    const sessionEnded = s.spans.some(([, to]) => s.checkedAt < to && to <= now);
    const due = now - s.checkedAt >= CHECK_MS || sessionEnded;
    const checked = !due || (inGrace && !unwatched) || (await this.check(s, now));
    if (!inGrace) {
      if (!s.spans.some(([from, to]) => from <= now && now < to)) {
        this.disconnect();
        const later = s.spans.map(([from]) => from).filter((from) => from > now);
        if (!checked && (s.armed || s.waiting || s.spans.length)) return now + TICK_MS;
        if (later.length) return Math.min(...later);
        Object.assign(s, { armed: s.waiting, finalCheckBy: 0 });
        return s.waiting ? nextOpen(now + 1) : null;
      }
    }
    if (this.ws && now - this.lastFrameAt >= SILENCE_MS) this.disconnect();
    if (!this.ws) {
      if (now >= s.retryAt) await this.open(s, now);
      if (!this.ws) return Math.min(s.retryAt, Math.max(now + TICK_MS, s.checkedAt + CHECK_MS));
    }
    return now + TICK_MS;
  }

  /** Records what changed and which open orders can still change today; false when E.SUN couldn't be read. */
  private async check(s: State, now: number): Promise<boolean> {
    try {
      const { orders, stale } = await recordOrderChanges(this.env, accountFor(this.env), true);
      // An older answer can't end a session that just closed: its last fills may be missing
      if (!stale || !s.spans.length) s.spans = liveSpans(orders, now);
      if (!stale) s.waiting = orders.some(waits);
      s.checkedAt = stale ? now - CHECK_MS + TICK_MS : now;
      return !stale;
    } catch (err) {
      if (err instanceof NotConfiguredError) {
        Object.assign(s, { spans: [], checkedAt: now, armed: false, waiting: false });
        return true;
      }
      s.checkedAt = now - CHECK_MS + TICK_MS;
      return false;
    }
  }

  private async open(s: State, now: number): Promise<void> {
    s.reconnects = s.reconnects.filter((t) => now - t < HOUR);
    if (s.reconnects.length >= MAX_RECONNECTS_PER_HOUR) {
      s.retryAt = s.reconnects[0]! + HOUR;
      return;
    }
    s.reconnects.push(now);
    const session = new SessionClient(this.env);
    let res: StreamConnection;
    try {
      res = await this.openSocket(await session.streamUrl(), CONNECT_TIMEOUT_MS);
    } catch (err) {
      if (err instanceof NotConfiguredError) Object.assign(s, { graceUntil: 0, armed: false, waiting: false, spans: [], checkedAt: now });
      this.failed(s, now);
      return;
    }
    const ws = res.webSocket;
    if (!ws) {
      if ((res.status === 401 || res.status === 403) && now - s.reloginAt >= RELOGIN_EVERY_MS) {
        s.reloginAt = now;
        await session.streamUrl(true).catch(() => null);
      }
      this.failed(s, now);
      return;
    }
    ws.accept();
    this.ws = ws;
    this.openedAt = this.lastFrameAt = this.accountedAt = now;
    ws.addEventListener("message", (e) => this.onFrame(ws, e.data));
    ws.addEventListener("close", () => this.onClosed(ws));
    ws.addEventListener("error", () => this.onClosed(ws));
    s.retryAt = 0;
    // Whatever happened while no socket was open
    this.scheduleRefresh(REFRESH_DELAY_MS);
  }

  /** Opens E.SUN's WebSocket the way Cloudflare does it; Node needs another one. */
  protected async openSocket(url: string, timeoutMs: number): Promise<StreamConnection> {
    // fetch upgrades only http(s) URLs
    const res = await withTimeout(fetch(url.replace(/^ws/i, "http"), { headers: { Upgrade: "websocket" } }), timeoutMs);
    if (!res.webSocket) await res.body?.cancel().catch(() => undefined);
    return res;
  }

  private failed(s: State, now: number): void {
    s.failures += 1;
    s.retryAt = now + backoffMs(s.failures);
  }

  private disconnect(): void {
    const ws = this.ws;
    if (!ws) return;
    this.ws = null;
    this.accountedAt = 0;
    try {
      ws.close(1000);
    } catch {
      // Already closing
    }
  }

  private onClosed(ws: WebSocket): void {
    if (this.ws !== ws) return;
    this.ws = null;
    const lived = Date.now() - this.openedAt;
    void this.run((s, now) => {
      s.failures = lived >= STABLE_MS ? 1 : s.failures + 1;
      s.retryAt = now + backoffMs(s.failures);
    }).catch(() => undefined);
  }

  private onFrame(ws: WebSocket, data: unknown): void {
    if (this.ws !== ws) return;
    try {
      this.lastFrameAt = Date.now();
      const msg = wsMessage(typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer));
      const orderNo = msg.ordNo || (msg.kind === "ACK" ? msg.preOrdNo : "");
      if (orderNo) this.pending.set(orderNo, 0);
      void accountFor(this.env)
        .changed()
        .catch(() => undefined);
      this.scheduleRefresh(REFRESH_DELAY_MS);
    } catch {
      this.badFrames += 1;
    }
  }

  private scheduleRefresh(delayMs: number): void {
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      this.refresh().catch(() => undefined);
    }, delayMs);
  }

  private async refresh(): Promise<void> {
    if (!this.ws) {
      this.pending.clear();
      return;
    }
    const room = await vaultOf(this.env).rateLimit("stream-refresh", REFRESHES.limit, REFRESHES.windowMs);
    if (!room.ok) {
      this.scheduleRefresh(room.retryAfterMs);
      return;
    }
    const waiting = [...this.pending.keys()];
    let seen = new Set<string>();
    try {
      seen = new Set((await recordOrderChanges(this.env, accountFor(this.env), true)).changes.map((c) => c.event.orderNo));
    } catch {
      // Looked at again below, within the follow-ups
    }
    for (const orderNo of waiting) {
      const tries = this.pending.get(orderNo) ?? 0;
      if (seen.has(orderNo) || tries >= FOLLOW_UPS_MS.length) this.pending.delete(orderNo);
      else this.pending.set(orderNo, tries + 1);
    }
    if (this.pending.size) this.scheduleRefresh(FOLLOW_UPS_MS[Math.min(...this.pending.values()) - 1] ?? FOLLOW_UPS_MS.at(-1)!);
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

let lastWatchWake = 0;

/**
 * Starts the order stream when it has something to watch. "order" after an
 * order, change or cancel was sent; "watch" from clients polling for events,
 * sent at most once a minute per isolate and only in trading hours.
 */
export async function wakeStream(env: Env, reason: WakeReason = "order"): Promise<void> {
  if (demoMode(env)) return;
  const now = Date.now();
  if (reason === "watch") {
    if (!inWindow(now) || now - lastWatchWake < WATCH_WAKE_MS) return;
    lastWatchWake = now;
  }
  await streamOf(env).wake(reason);
}
