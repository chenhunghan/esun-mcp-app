import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, taipeiDay, Vault } from "../src/vault.js";
import { MemoryStorage } from "./support/memory-storage.js";

let now = Date.UTC(2026, 11, 21, 1, 0); // 09:00 in Taipei
let storage: MemoryStorage;
let vault: Vault;

beforeEach(() => {
  now = Date.UTC(2026, 11, 21, 1, 0);
  storage = new MemoryStorage();
  vault = new Vault(storage, () => now);
});

const on = { ...DEFAULT_SETTINGS, orders: "on" as const };

describe("order budget", () => {
  it("refuses every order until the owner turns orders on", async () => {
    expect(await vault.reserveOrder(1000)).toMatchObject({ ok: false, reason: "orders_off" });
  });

  it("books orders against the Taipei day and refuses the one that goes over", async () => {
    await vault.saveSettings({ ...on, dailyLimitTwd: 100_000, perOrderLimitTwd: 60_000 });
    expect(await vault.reserveOrder(50_000)).toMatchObject({ ok: true, usedTwd: 50_000 });
    expect(await vault.reserveOrder(50_000)).toMatchObject({ ok: true, usedTwd: 100_000 });
    expect(await vault.reserveOrder(1)).toMatchObject({ ok: false, reason: "daily" });
    // 16:00 UTC is midnight in Taipei: a new day, a new budget
    now = Date.UTC(2026, 11, 21, 16, 0);
    expect(await vault.reserveOrder(50_000)).toMatchObject({ ok: true, usedTwd: 50_000, day: "2026-12-22" });
  });

  it("refuses an order above the per-order limit without booking it", async () => {
    await vault.saveSettings({ ...on, perOrderLimitTwd: 10_000 });
    expect(await vault.reserveOrder(10_001)).toMatchObject({ ok: false, reason: "per_order" });
    expect((await vault.budget()).usedTwd).toBe(0);
  });

  it("gives back an order E.SUN never received", async () => {
    await vault.saveSettings(on);
    const r = await vault.reserveOrder(30_000);
    if (!r.ok) throw new Error("expected ok");
    await vault.releaseOrder(r.day, r.amountTwd);
    expect((await vault.budget()).usedTwd).toBe(0);
  });

  it("limits orders, changes and cancels an hour", async () => {
    await vault.saveSettings({ ...on, actionsPerHour: 2 });
    expect((await vault.reserveOrder(0)).ok).toBe(true);
    expect((await vault.reserveOrder(0)).ok).toBe(true);
    expect(await vault.reserveOrder(0)).toMatchObject({ ok: false, reason: "hourly" });
    now += 3_600_001;
    expect((await vault.reserveOrder(0)).ok).toBe(true);
  });

});

describe("confirmations", () => {
  it("hands a ticket out once", async () => {
    await vault.createTicket("t1", "sealed", 60_000);
    expect(await vault.takeTicket("t1")).toBe("sealed");
    expect(await vault.takeTicket("t1")).toBeNull();
  });

  it("lets a ticket expire", async () => {
    await vault.createTicket("t1", "sealed", 60_000);
    now += 60_001;
    expect(await vault.takeTicket("t1")).toBeNull();
    expect(await vault.peekTicket("t1")).toBeNull();
  });
});

describe("PIN attempts", () => {
  it("locks one client out after five wrong PINs, and a new PIN lifts it", async () => {
    for (let i = 0; i < 5; i++) await vault.pinFailed("1.2.3.4");
    expect((await vault.pinAllowed("1.2.3.4", "tag-a")).ok).toBe(true); // first sight of tag-a clears
    for (let i = 0; i < 5; i++) await vault.pinFailed("1.2.3.4");
    expect((await vault.pinAllowed("1.2.3.4", "tag-a")).ok).toBe(false);
    expect((await vault.pinAllowed("5.6.7.8", "tag-a")).ok).toBe(true);
    expect((await vault.pinAllowed("1.2.3.4", "tag-b")).ok).toBe(true);
  });

  it("locks everyone out after twenty wrong PINs a day", async () => {
    await vault.pinAllowed("x", "tag");
    for (let i = 0; i < 20; i++) await vault.pinFailed(`client-${i}`);
    expect((await vault.pinAllowed("someone-new", "tag")).ok).toBe(false);
  });
});

describe("events", () => {
  it("keeps each event once, in order", async () => {
    expect(await vault.appendEvent({ eventId: "a", name: "order.filled", sealed: "1", at: now })).toBe(1);
    expect(await vault.appendEvent({ eventId: "a", name: "order.filled", sealed: "1", at: now })).toBeNull();
    expect(await vault.appendEvent({ eventId: "b", name: "order.accepted", sealed: "2", at: now })).toBe(2);
    expect((await vault.events(0)).map((e) => e.eventId)).toEqual(["a", "b"]);
    expect((await vault.events(1)).map((e) => e.eventId)).toEqual(["b"]);
  });

  it("keeps the last thousand", async () => {
    for (let i = 0; i < 1005; i++) await vault.appendEvent({ eventId: `e${i}`, name: "x", sealed: "", at: now });
    const kept = await vault.events(0, 2000);
    expect(kept).toHaveLength(1000);
    expect(kept[0]!.eventId).toBe("e5");
  });
});

describe("cache", () => {
  it("expires and is dropped with the credentials", async () => {
    await vault.cachePut("inventories", "s", 1000);
    expect(await vault.cacheGet("inventories")).toBe("s");
    now += 1001;
    expect(await vault.cacheGet("inventories")).toBeNull();
    await vault.cachePut("balance", "s", 1000);
    await vault.saveCredentials("c", { account: "1", environment: "simulation", entry: "x" });
    await vault.clearCredentials();
    expect(await vault.cacheGet("balance")).toBeNull();
    expect(await vault.credentials()).toBeNull();
  });
});

it("taipeiDay is UTC+8", () => {
  expect(taipeiDay(Date.UTC(2026, 11, 21, 15, 59))).toBe("2026-12-21");
  expect(taipeiDay(Date.UTC(2026, 11, 21, 16, 0))).toBe("2026-12-22");
});
