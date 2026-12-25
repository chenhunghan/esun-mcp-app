import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, taipeiDay, Vault, type CredentialInfo, type LoginBy, type SetupParts } from "../src/vault.js";
import { EsunVault } from "../src/vault-do.js";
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

/** The last step with the parts there are now */
async function finish(id: string, sealed: string, info: Omit<CredentialInfo, "savedAt">) {
  const parts = await vault.setupParts(id);
  return vault.finishSetup(id, parts && parts !== "used" ? parts : {}, sealed, info);
}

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
    expect((await vault.budget("real")).usedTwd).toBe(0);
  });

  it("gives back an order E.SUN never received", async () => {
    await vault.saveSettings(on);
    const r = await vault.reserveOrder(30_000);
    if (!r.ok) throw new Error("expected ok");
    await vault.releaseOrder(r.day, r.amountTwd);
    expect((await vault.budget("real")).usedTwd).toBe(0);
  });

  it("holds what makes an order smaller to the switch and the hour, but to no amount", async () => {
    await vault.saveSettings({ ...on, actionsPerHour: 3 });
    expect((await vault.reserveOrder(50_000)).ok).toBe(true);
    await vault.saveSettings({ dailyLimitTwd: 10_000 });
    expect(await vault.reserveOrder(0)).toMatchObject({ ok: false, reason: "daily" });
    expect(await vault.reserveOrder(0, 0, true)).toMatchObject({ ok: true, usedTwd: 50_000 });
    await vault.saveSettings({ orders: "off" });
    expect(await vault.reserveOrder(0, 0, true)).toMatchObject({ ok: false, reason: "orders_off" });
    await vault.saveSettings({ orders: "on" });
    expect((await vault.reserveOrder(0, 0, true)).ok).toBe(true);
    expect(await vault.reserveOrder(0, 0, true)).toMatchObject({ ok: false, reason: "hourly" });
  });

  it("counts practice apart from real money, and what was booked before the update as real", async () => {
    const info = (environment: "simulation" | "production") => ({ account: "1", environment, entry: "x" });
    await vault.saveCredentials("practice", info("simulation"));
    await vault.saveSettings(on);
    await storage.put("budget:2026-12-21", 60_000);
    expect((await vault.budget()).usedTwd).toBe(0);
    expect(await vault.reserveOrder(50_000, 50_000, false, "practice")).toMatchObject({ ok: true, usedTwd: 50_000 });

    await vault.saveCredentials("real", info("production"));
    await vault.saveSettings(on);
    expect((await vault.budget()).usedTwd).toBe(60_000);
    expect(await vault.reserveOrder(50_000)).toMatchObject({ ok: false, reason: "daily" });
    expect(await vault.reserveOrder(40_000)).toMatchObject({ ok: true, usedTwd: 100_000 });
    // E.SUN refuses the practice order only now
    await vault.releaseOrder("2026-12-21", 50_000, "practice");
    expect((await vault.budget()).usedTwd).toBe(100_000);

    // Practising in between gives no new room for real money
    await vault.saveCredentials("practice", info("simulation"));
    expect((await vault.budget()).usedTwd).toBe(0);
    await vault.saveCredentials("real", info("production"));
    await vault.saveSettings(on);
    expect(await vault.reserveOrder(1)).toMatchObject({ ok: false, reason: "daily" });
  });

  it("limits orders, changes and cancels an hour", async () => {
    await vault.saveSettings({ ...on, actionsPerHour: 2 });
    expect((await vault.reserveOrder(0)).ok).toBe(true);
    expect((await vault.reserveOrder(0)).ok).toBe(true);
    expect(await vault.reserveOrder(0)).toMatchObject({ ok: false, reason: "hourly" });
    now += 3_600_001;
    expect((await vault.reserveOrder(0)).ok).toBe(true);
  });

  it("says when the next one goes through, also after the owner lowered the number an hour", async () => {
    await vault.saveSettings({ ...on, actionsPerHour: 3 });
    for (let i = 0; i < 3; i++) {
      expect((await vault.reserveOrder(0)).ok).toBe(true);
      now += 10 * 60_000;
    }
    await vault.saveSettings({ actionsPerHour: 1 });
    // The last of the three has to be an hour old, not the first
    expect(await vault.reserveOrder(0)).toMatchObject({ reason: "hourly", message: expect.stringContaining("Try again in 50 minutes") });
    now += 50 * 60_000;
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

  it("tells a taken ticket from an expired one in one read, whatever the time", async () => {
    await vault.createTicket("t1", "sealed", 60_000);
    await vault.createTicket("t2", "sealed", 60_000);
    await vault.takeTicket("t1");
    now += 60_001;
    expect(await vault.ticketResult("t1")).toMatchObject({ state: "taken", expired: true });
    expect(await vault.ticketResult("t2")).toMatchObject({ state: "pending", expired: true });
  });

  it("ends a ticket the person said no to, but never one that was confirmed", async () => {
    await vault.createTicket("t1", "sealed", 60_000);
    expect(await vault.declineTicket("t1", "no")).toBe(true);
    expect(await vault.takeTicket("t1")).toBeNull();
    expect(await vault.declineTicket("t1", "no again")).toBe(false);
    expect(await vault.ticketResult("t1")).toMatchObject({ state: "done", result: "no" });

    await vault.createTicket("t2", "sealed", 60_000);
    await vault.takeTicket("t2");
    expect(await vault.declineTicket("t2", "no")).toBe(false);
    expect(await vault.ticketResult("t2")).toMatchObject({ state: "taken" });

    await vault.createTicket("t3", "sealed", 60_000);
    now += 60_000;
    expect(await vault.declineTicket("t3", "no")).toBe(false);
    expect(await vault.declineTicket("never", "no")).toBe(false);
  });
});

describe("the setup steps", () => {
  const MIN = 60_000;
  const INFO = { account: "1", environment: "simulation" as const, entry: "x" };

  it("keeps the parts of one set of steps, and starts over with a new key file", async () => {
    expect(await vault.keepSetupPart("a", "password", "p", 15 * MIN)).toBeNull();
    expect(await vault.keepSetupPart("a", "key", "k", 15 * MIN)).toBe(now + 15 * MIN);
    await vault.keepSetupPart("a", "password", "p", 15 * MIN);
    expect(await vault.setupParts("a")).toEqual({ key: "k", password: "p" });
    await vault.keepSetupPart("b", "key", "k2", 15 * MIN);
    expect(await vault.setupParts("a")).toBeNull();
    expect(await vault.keepSetupPart("a", "certificate", "c", 15 * MIN)).toBeNull();
    expect(await vault.setupParts("b")).toEqual({ key: "k2" });
  });

  it("deletes the parts when they're used, dropped or old, and remembers a used one for a second press", async () => {
    await vault.keepSetupPart("a", "key", "the sealed file", 15 * MIN);
    const info = { account: "1", environment: "simulation" as const, entry: "x" };
    expect(await vault.finishSetup("another", { key: "the sealed file" }, "login", info)).toBeNull();
    expect(await vault.setupParts("a")).toEqual({ key: "the sealed file" });
    // Pressed twice: one saves, the other learns that it's done
    expect([await finish("a", "login", info), await finish("a", "login", info)]).toEqual([1, null]);
    expect((await vault.credentials())!.version).toBe(1);
    expect(await vault.setupParts("a")).toBe("used");
    expect(JSON.stringify([...storage.data])).not.toContain("the sealed file");
    expect(await vault.keepSetupPart("a", "password", "p", 15 * MIN)).toBeNull();
    await vault.dropSetup();
    expect([...storage.data.keys()]).not.toContain("setup-steps");

    await vault.keepSetupPart("a", "key", "k", 15 * MIN);
    now += 15 * MIN;
    expect(await vault.setupParts("a")).toBeNull();
    expect(await vault.keepSetupPart("a", "password", "p", 15 * MIN)).toBeNull();
  });

  it("deletes the parts with the login, so a last step on its way doesn't bring one back", async () => {
    const info = { account: "1", environment: "simulation" as const, entry: "x" };
    await vault.saveCredentials("login", info);
    await vault.keepSetupPart("a", "key", "the sealed part", 15 * MIN);
    await vault.clearCredentials();
    expect(JSON.stringify([...storage.data])).not.toContain("the sealed part");
    expect(await finish("a", "login 2", info)).toBeNull();
    expect([await vault.credentials(), await vault.setupParts("a")]).toEqual([null, null]);
  });

  it("saves nothing made from a part that was typed again meanwhile", async () => {
    await vault.keepSetupPart("a", "key", "k", 15 * MIN);
    await vault.keepSetupPart("a", "password", "mistyped", 15 * MIN);
    const before = (await vault.setupParts("a")) as SetupParts;
    await vault.keepSetupPart("a", "password", "corrected", 15 * MIN);
    expect(await vault.finishSetup("a", before, "login", INFO)).toBeNull();
    expect([await vault.credentials(), await vault.setupParts("a")]).toEqual([null, { key: "k", password: "corrected" }]);
    expect(await finish("a", "login", INFO)).toBe(1);
  });

  it("ends the steps when another login is saved or a password retyped", async () => {
    for (const save of [() => vault.saveCredentials("another", INFO), () => vault.replaceCredentials(1, "retyped", INFO)]) {
      await vault.keepSetupPart("a", "key", "k", 15 * MIN);
      const parts = (await vault.setupParts("a")) as SetupParts;
      const version = await save();
      expect(await vault.finishSetup("a", parts, "login", INFO)).toBeNull();
      expect([(await vault.credentials())!.version, await vault.setupParts("a")]).toEqual([version, null]);
    }
  });

  it("keeps the steps when the login is removed a second time", async () => {
    const version = await vault.saveCredentials("login", INFO);
    expect(await vault.clearCredentials(version)).toBe(true);
    await vault.keepSetupPart("a", "key", "k", 15 * MIN);
    expect(await vault.clearCredentials(version)).toBe(true);
    expect(await vault.setupParts("a")).toEqual({ key: "k" });
    await finish("a", "login 2", INFO);
    expect(await vault.clearCredentials(version)).toBe(false);
    expect(await vault.credentials()).toMatchObject({ sealed: "login 2" });
  });

  it("never starts over with steps that were used, also after others, until no page of theirs is left", async () => {
    const info = { account: "1", environment: "simulation" as const, entry: "x" };
    await vault.keepSetupPart("a", "key", "k", 15 * MIN);
    await finish("a", "login", info);
    expect(await vault.keepSetupPart("a", "key", "k", 15 * MIN)).toBeNull();
    await vault.keepSetupPart("b", "key", "k2", 15 * MIN);
    expect(await vault.keepSetupPart("a", "key", "k", 15 * MIN)).toBeNull();
    expect([await vault.setupParts("a"), await vault.setupParts("b")]).toEqual(["used", { key: "k2" }]);
    await finish("b", "login 2", info);
    expect([await vault.setupParts("a"), await vault.setupParts("b")]).toEqual(["used", "used"]);
    now += 15 * MIN;
    await vault.keepSetupPart("c", "key", "k3", 15 * MIN);
    await finish("c", "login 3", info);
    expect(JSON.stringify([...storage.data])).not.toMatch(/"[ab]"/);
  });

  it("saves a retyped password once, and only over the login it was typed for", async () => {
    const info = { account: "1", environment: "simulation" as const, entry: "x" };
    const version = await vault.saveCredentials("login", info);
    expect([await vault.replaceCredentials(version, "retyped", info), await vault.replaceCredentials(version, "retyped", info)]).toEqual([version + 1, null]);
    expect(await vault.credentials()).toMatchObject({ sealed: "retyped", version: version + 1 });
    await vault.clearCredentials();
    expect(await vault.replaceCredentials(version + 1, "retyped", info)).toBeNull();
    expect(await vault.credentials()).toBeNull();
  });

  it("asks again before orders with real money, when the login becomes another one", async () => {
    const practice = { account: "1", environment: "simulation" as const, entry: "x" };
    const real = { ...practice, environment: "production" as const };
    const allowed = { ...DEFAULT_SETTINGS, orders: "on" as const, confirm: "chat" as const, dailyLimitTwd: 500_000 };
    const after = async (...logins: (typeof practice | typeof real | null)[]) => {
      const v = new Vault(new MemoryStorage(), () => now);
      for (const [i, login] of logins.entries()) {
        if (i === logins.length - 1) await v.saveSettings(allowed);
        await (login ? v.saveCredentials("login", login) : v.clearCredentials());
      }
      return v.settings();
    };
    const other = { account: "2" };
    for (const logins of [[real], [practice, real], [practice, null, real], [real, null, real], [real, practice, real], [real, { ...real, ...other }]]) {
      expect(await after(...logins), JSON.stringify(logins)).toEqual(DEFAULT_SETTINGS);
    }
    for (const logins of [[practice], [practice, practice], [practice, { ...practice, ...other }], [real, real], [real, practice], [real, null]]) {
      expect(await after(...logins), JSON.stringify(logins)).toEqual(allowed);
    }
  });

  it("never allows more in one order than in one day, and changes nothing for a login that's gone", async () => {
    const info = { account: "1", environment: "simulation" as const, entry: "https://x" };
    await vault.saveSettings({ dailyLimitTwd: 300_000, perOrderLimitTwd: 200_000 });
    expect(await vault.saveSettings({ dailyLimitTwd: 100_000 })).toMatchObject({ dailyLimitTwd: 100_000, perOrderLimitTwd: 100_000 });
    expect(await vault.saveSettings({ perOrderLimitTwd: 200_000 })).toMatchObject({ perOrderLimitTwd: 100_000 });
    expect(await vault.saveSettings({ actionsPerHour: 3 }, 0)).toMatchObject({ actionsPerHour: 3 });
    const version = await vault.saveCredentials("login", info);
    expect(await vault.saveSettings({ orders: "on" }, 0)).toBeNull();
    expect(await vault.saveSettings({ orders: "on" }, version)).toMatchObject({ orders: "on" });
    await vault.clearCredentials();
    expect(await vault.saveSettings({ confirm: "chat" }, version)).toBeNull();
    expect(await vault.settings()).toMatchObject({ orders: "on", confirm: "page", actionsPerHour: 3 });
  });

  it("takes the permission back once, not again on a late second press", async () => {
    await vault.saveSettings({ ...DEFAULT_SETTINGS, orders: "on" });
    const info = { account: "1", environment: "production" as const, entry: "x" };
    await vault.keepSetupPart("a", "key", "k", 15 * MIN);
    const version = (await finish("a", "login", info))!;
    expect((await vault.settings()).orders).toBe("off");
    await vault.saveSettings({ ...DEFAULT_SETTINGS, orders: "on" });
    expect(await finish("a", "login", info)).toBeNull();
    await vault.replaceCredentials(version, "retyped", info);
    expect((await vault.settings()).orders).toBe("on");
  });

  it("deletes abandoned files by itself", async () => {
    const alarms: number[] = [];
    vi.useFakeTimers({ toFake: ["Date"], now });
    const ctx = { storage: Object.assign(storage, { setAlarm: async (at: number) => void alarms.push(at) }) };
    const object = new EsunVault(ctx as never, {} as never);
    await object.keepSetupPart("a", "key", "k", 15 * MIN);
    vi.setSystemTime(now + 5 * MIN);
    await object.keepSetupPart("a", "password", "p", 15 * MIN);
    expect(alarms).toEqual([now + 15 * MIN, now + 20 * MIN]);
    // An alarm that rings while there's time left looks again later
    vi.setSystemTime(now + 15 * MIN);
    await object.alarm();
    expect(alarms.at(-1)).toBe(now + 20 * MIN);
    expect(storage.data.size).toBe(1);
    vi.setSystemTime(now + 20 * MIN);
    await object.alarm();
    expect(storage.data.size).toBe(0);
    expect(alarms).toHaveLength(3);
    vi.useRealTimers();
  });
});

describe("PIN attempts", () => {
  it("counts a guess before it's compared, so guesses sent together can't pass the lockout", async () => {
    const tries = [];
    for (let i = 0; i < 6; i++) tries.push(await vault.pinAttempt("1.2.3.4", "tag"));
    expect(tries.map((t) => t.ok)).toEqual([true, true, true, true, true, false]);
  });

  it("locks one client out after five wrong PINs, and a new PIN lifts it", async () => {
    for (let i = 0; i < 5; i++) expect((await vault.pinAttempt("1.2.3.4", "tag-a")).ok).toBe(true);
    expect((await vault.pinAttempt("1.2.3.4", "tag-a")).ok).toBe(false);
    expect((await vault.pinAttempt("5.6.7.8", "tag-a")).ok).toBe(true);
    expect((await vault.pinAttempt("1.2.3.4", "tag-b")).ok).toBe(true);
  });

  it("doesn't count a right PIN", async () => {
    for (let i = 0; i < 10; i++) {
      const a = await vault.pinAttempt("1.2.3.4", "tag");
      expect(a.ok).toBe(true);
      if (a.ok) await vault.pinCorrect("1.2.3.4", a.at);
    }
  });

  it("locks everyone out after twenty wrong PINs a day", async () => {
    for (let i = 0; i < 20; i++) expect((await vault.pinAttempt(`client-${i}`, "tag")).ok).toBe(true);
    expect((await vault.pinAttempt("someone-new", "tag")).ok).toBe(false);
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

  it("records changes only against the copy of today's orders they were found against", async () => {
    const first = await vault.orderSnapshot();
    expect(first).toEqual({ sealed: null, version: 0 });
    const e = { eventId: "o1:filled:1000", name: "x", sealed: "s", at: now };
    expect(await vault.commitOrderChanges(first.version, [e], "copy-1", 60_000, 0)).toBe(true);
    expect(await vault.commitOrderChanges(first.version, [{ ...e, eventId: "o1:filled:2000" }], "copy-stale", 60_000, 0)).toBe(false);
    expect(await vault.orderSnapshot()).toEqual({ sealed: "copy-1", version: 1 });
    expect((await vault.events(0)).map((x) => x.eventId)).toEqual(["o1:filled:1000"]);
  });

  it("keeps the last thousand", async () => {
    for (let i = 0; i < 1005; i++) await vault.appendEvent({ eventId: `e${i}`, name: "x", sealed: "", at: now });
    const kept = await vault.events(0, 2000);
    expect(kept).toHaveLength(1000);
    expect(kept[0]!.eventId).toBe("e5");
  });
});

describe("cache", () => {
  it("doesn't keep an answer that started before a drop", async () => {
    const before = await vault.cacheLookup("orders");
    await vault.cacheDrop("orders");
    await vault.cachePut("orders", "old", 1000, before.generation);
    expect(await vault.cacheGet("orders")).toBeNull();
    const after = await vault.cacheLookup("orders");
    await vault.cachePut("orders", "new", 1000, after.generation);
    expect(await vault.cacheLookup("orders")).toEqual({ sealed: "new", generation: after.generation });
  });


  it("is dropped when a new key is saved, with answers still on their way", async () => {
    await vault.cachePut("balance", "old account", 60_000);
    const { generation } = await vault.cacheLookup("inventories");
    await vault.saveCredentials("c", { account: "2", environment: "production", entry: "x" });
    expect(await vault.cacheGet("balance")).toBeNull();
    await vault.cachePut("inventories", "old account", 60_000, generation);
    expect(await vault.cacheGet("inventories")).toBeNull();
  });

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

describe("credentials", () => {
  const simulation = { account: "1", environment: "simulation" as const, entry: "x" };
  const event = { eventId: "o1:accepted", name: "x", sealed: "s", at: 0 };

  it("cancels waiting orders when the key is replaced or removed, and keeps what the others came to", async () => {
    const change = [() => vault.saveCredentials("b", simulation), () => vault.clearCredentials()];
    for (const [i, changeKey] of change.entries()) {
      await vault.createTicket(`waiting-${i}`, "sealed", 60_000);
      await vault.createTicket(`sending-${i}`, "sealed", 60_000);
      await vault.createTicket(`done-${i}`, "sealed", 60_000);
      await vault.takeTicket(`sending-${i}`);
      await vault.takeTicket(`done-${i}`);
      await vault.settleTicket(`done-${i}`, "sent");
      await changeKey();
      expect(await vault.takeTicket(`waiting-${i}`)).toBeNull();
      expect(await vault.ticketResult(`waiting-${i}`)).toBeNull();
      expect((await vault.ticketResult(`sending-${i}`))!.state).toBe("taken");
      expect((await vault.ticketResult(`done-${i}`))!.result).toBe("sent");
    }
  });

  it("refuses order changes read with another key", async () => {
    const old = await vault.saveCredentials("a", simulation);
    const now = await vault.saveCredentials("b", { ...simulation, account: "2" });
    const { version } = await vault.orderSnapshot();
    expect(await vault.commitOrderChanges(version, [event], "copy", 60_000, old)).toBe(false);
    expect(await vault.events(0)).toEqual([]);
    expect(await vault.commitOrderChanges(version, [event], "copy", 60_000, now)).toBe(true);
  });

  it("keeps the copy of today's orders only for the same account and environment", async () => {
    const commit = async (key: number) => vault.commitOrderChanges((await vault.orderSnapshot()).version, [], "copy", 60_000, key);
    const copy = async () => (await vault.orderSnapshot()).sealed;
    expect(await commit(await vault.saveCredentials("a", simulation))).toBe(true);
    await vault.saveCredentials("new password", simulation);
    expect(await copy()).toBe("copy");
    await vault.clearCredentials();
    expect(await commit(await vault.saveCredentials("added again", simulation))).toBe(true);
    expect(await copy()).toBe("copy");
    expect(await commit(await vault.saveCredentials("b", { ...simulation, environment: "production" }))).toBe(true);
    await vault.saveCredentials("c", { ...simulation, environment: "production", account: "2" });
    expect(await copy()).toBeNull();
  });

  it("never numbers a key saved after a removal like the removed one", async () => {
    const info = { account: "1", environment: "simulation" as const, entry: "x" };
    expect(await vault.saveCredentials("a", info)).toBe(1);
    await vault.clearCredentials();
    expect(await vault.saveCredentials("b", info)).toBe(2);
  });
});

describe("logins at E.SUN", () => {
  const DAY = 86_400_000;
  /** Asks every ten seconds for a day while no login is answered, and gives when it was let through. */
  async function dayOf(by: LoginBy) {
    const times: number[] = [];
    for (const end = now + DAY; now < end; now += 10_000) if ((await vault.loginAttempt(by)).ok) times.push(now);
    return times;
  }

  it("wait longer and longer while E.SUN doesn't answer, and not at all once it did", async () => {
    const [first, ...times] = await dayOf("usual");
    expect(times.slice(0, 7).map((t) => (t - first!) / 1000)).toEqual([30, 90, 210, 450, 930, 1530, 2130]);
    expect(times.length + 1).toBeLessThanOrEqual(150);
    await vault.loginAnswered();
    expect(await vault.loginAttempt("usual")).toEqual({ ok: true });
  });

  it("are at most 200 a day whoever asks, and a cancel waits a minute at first and ten at most", async () => {
    const usual: number[] = [];
    const cancels: number[] = [];
    for (const end = now + DAY; now < end; now += 5_000) {
      if ((await vault.loginAttempt("usual")).ok) usual.push(now);
      const r = await vault.loginAttempt("cancel");
      if (r.ok) cancels.push(now);
      else expect(r.retryAfterMs).toBeLessThanOrEqual(cancels.length < 40 ? 60_000 : 600_000);
    }
    expect(usual.length + cancels.length).toBeLessThanOrEqual(200);
    expect(cancels.length).toBeGreaterThanOrEqual(40);
  });

  it("keep 40 a day for the owner and for cancels when the usual ones are used up", async () => {
    for (let i = 0; i < 160; i++, now += 8_000) {
      expect(await vault.loginAttempt("usual")).toEqual({ ok: true });
      await vault.loginAnswered();
    }
    expect(await vault.loginAttempt("usual")).toMatchObject({ ok: false, paused: false });
    for (let i = 0; i < 40; i++, now += 60_000) expect(await vault.loginAttempt(i % 2 ? "owner" : "cancel")).toEqual({ ok: true });
    for (const by of ["usual", "cancel", "owner"] as const) expect(await vault.loginAttempt(by)).toMatchObject({ ok: false });
  });

  it("are at most 8 a minute, also for the owner, and count only when every limit has room", async () => {
    for (let i = 0; i < 8; i++) expect((await vault.loginAttempt("owner")).ok).toBe(true);
    for (let i = 0; i < 300; i++) expect(await vault.loginAttempt("owner")).toMatchObject({ ok: false, retryAfterMs: 60_000 });
    now += 60_000;
    expect((await vault.loginAttempt("owner")).ok).toBe(true);
  });

  it("still count those of the version before", async () => {
    await storage.put("rate:esun-login-day", Array.from({ length: 200 }, () => now - 60 * 60_000));
    for (const by of ["usual", "cancel", "owner"] as const) expect(await vault.loginAttempt(by)).toMatchObject({ ok: false, retryAfterMs: DAY - 60 * 60_000 });
  });
});

it("ends a connection once: what came first counts, for as long as its pages may be open", async () => {
  expect(await vault.endConnection("a", "cancel", 1000)).toBe("cancel");
  expect(await vault.endConnection("a", "connect", 1000)).toBe("cancel");
  expect(await vault.endConnection("b", "connect", 1000)).toBe("connect");
  expect(await vault.endConnection("b", "cancel", 1000)).toBe("connect");
  now += 1000;
  await vault.endConnection("c", "connect", 1000);
  expect(JSON.stringify([...storage.data])).not.toContain('"a"');
});

it("taipeiDay is UTC+8", () => {
  expect(taipeiDay(Date.UTC(2026, 11, 21, 15, 59))).toBe("2026-12-21");
  expect(taipeiDay(Date.UTC(2026, 11, 21, 16, 0))).toBe("2026-12-22");
});
