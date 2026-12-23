import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Objects } from "../../src/local/objects.js";
import { InUseError, Lock, Store } from "../../src/local/storage.js";

let dir: string;
let file: string;
let store: Store;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "esun-"));
  file = join(dir, "data.sqlite");
  store = new Store(file);
});
afterEach(() => {
  try {
    store.close();
  } catch {
    // A test closed it
  }
  rmSync(dir, { recursive: true, force: true });
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (check: () => boolean, ms = 3000) => {
  for (const end = Date.now() + ms; !check(); await wait(10)) if (Date.now() > end) throw new Error("never happened");
};
/** Whether the file holds this, as after a crash */
const inFile = (key: string) => readFileSync(file).includes(Buffer.from(key));

/** A Durable Object as this project writes them. */
class Counter {
  static rings: number[] = [];
  static failures = 0;
  /** When set, the alarm sets the next one, this much later */
  static again: number | null = null;
  constructor(private ctx: DurableObjectState) {}
  async add(): Promise<number> {
    const n = ((await this.ctx.storage.get<number>("n")) ?? 0) + 1;
    await this.ctx.storage.put("n", n);
    return n;
  }
  async take(o: { secret: unknown }) {
    o.secret = "changed";
    return this.ctx.storage.get("kept");
  }
  private inMemory = { secret: "its own" };
  async memory() {
    return this.inMemory;
  }
  async keep(o: { secret: unknown }) {
    await this.ctx.storage.put("kept", o);
    o.secret = "changed";
  }
  async list(options: DurableObjectListOptions) {
    for (const k of ["a:1", "a:2", "a:3", "a:4", "b:1"]) await this.ctx.storage.put(k, k);
    return [...(await this.ctx.storage.list(options)).keys()];
  }
  async alarmIn(ms: number) {
    await this.ctx.storage.setAlarm(Date.now() + ms);
  }
  async nextAlarm() {
    return this.ctx.storage.getAlarm();
  }
  async alarm() {
    Counter.rings.push(Date.now());
    if (Counter.again !== null) await this.ctx.storage.setAlarm(Date.now() + Counter.again);
    if (Counter.failures-- > 0) throw new Error("not this time");
  }
}

function host() {
  Counter.rings = [];
  Counter.failures = 0;
  Counter.again = null;
  const objects = new Objects<object>(store, { Counter: Counter as never });
  objects.env = {};
  objects.start();
  const ns = objects.namespace("Counter") as unknown as { get: (id: string) => Record<string, (...a: unknown[]) => Promise<any>>; idFromName: (n: string) => string };
  return { objects, counter: ns.get(ns.idFromName("one")) };
}

describe("what the server keeps on this computer", () => {
  it("belongs to one process", () => {
    const lock = new Lock(join(dir, "lock"));
    expect(() => new Lock(join(dir, "lock"))).toThrow(InUseError);
    lock.release();
    new Lock(join(dir, "lock")).release();
  });

  it("is on the disk, not only with the system, once a write is said to be done", () => {
    const db = (store as unknown as { db: DatabaseSync }).db;
    const pragma = (name: string) => Object.values(db.prepare(`PRAGMA ${name}`).get()!)[0];
    // FULL; on a Mac only fullfsync reaches the disk itself
    expect([pragma("synchronous"), pragma("fullfsync"), pragma("secure_delete"), pragma("journal_mode")]).toEqual([2, 1, 1, "truncate"]);
  });

  it("holds every write of a step, or none", async () => {
    store.put("o", "marked-as-sending", 1);
    store.put("o", "booked", 1);
    expect(inFile("marked-as-sending")).toBe(false);
    await wait(5);
    expect(inFile("marked-as-sending") && inFile("booked")).toBe(true);
  });

  it("is written before the caller hears about it", async () => {
    const { counter } = host();
    await counter["keep"]!({ secret: "said-to-be-kept" });
    expect(inFile("said-to-be-kept")).toBe(true);
  });

  it("tells the caller when it couldn't be written", async () => {
    const { counter } = host();
    store.commit = () => {
      throw new Error("disk full");
    };
    await expect(counter["add"]!()).rejects.toThrow("disk full");
    store.commit = Store.prototype.commit.bind(store);
  });

  it("leaves nothing readable of what was replaced or removed", async () => {
    const secret = (c: string) => c.repeat(9000);
    store.put("o", "key", secret("x"));
    store.commit();
    store.put("o", "key", "new");
    store.commit();
    store.put("o", "other", secret("y"));
    store.commit();
    store.delete("o", "other");
    store.commit();
    for (const name of [file, `${file}-journal`]) {
      const bytes = readFileSync(name);
      for (const c of ["x", "y"]) expect(bytes.includes(Buffer.from(c.repeat(50))), `${c} in ${name}`).toBe(false);
    }
  });

  it("is empty after it's cleared", async () => {
    store.put("o", "key", "secret-value");
    store.setAlarm("o", 1);
    store.clear();
    expect(store.get("o", "key")).toBeUndefined();
    expect(store.alarms().size).toBe(0);
    for (const name of [file, `${file}-journal`]) expect(readFileSync(name).includes(Buffer.from("secret-value"))).toBe(false);
  });
});

describe("the classes that run on Cloudflare too", () => {
  it("have one instance for a name, with calls that don't mix", async () => {
    const { counter } = host();
    const counts = await Promise.all(Array.from({ length: 50 }, () => counter["add"]!()));
    expect(counts.sort((a, b) => a - b)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  });

  it("get and give copies", async () => {
    const { counter } = host();
    const mine = { secret: "mine" };
    await counter["keep"]!(mine);
    expect(await counter["take"]!(mine)).toEqual({ secret: "mine" });
    expect(mine).toEqual({ secret: "mine" });
    (await counter["memory"]!()).secret = "changed";
    expect(await counter["memory"]!()).toEqual({ secret: "its own" });
  });

  it("list as Cloudflare does, or say they can't", async () => {
    const { counter } = host();
    expect(await counter["list"]!({ prefix: "a:" })).toEqual(["a:1", "a:2", "a:3", "a:4"]);
    expect(await counter["list"]!({ prefix: "a:", start: "a:2", limit: 2 })).toEqual(["a:2", "a:3"]);
    expect(await counter["list"]!({ prefix: "%", start: undefined })).toEqual([]);
    await expect(counter["list"]!({ prefix: "a:", reverse: true })).rejects.toThrow("reverse");
  });

  it("have alarms that ring, also after a restart, and again when they fail", async () => {
    const first = host();
    await first.counter["alarmIn"]!(60);
    first.objects.stop();
    await wait(80);
    expect(Counter.rings).toHaveLength(0);
    store.close();
    store = new Store(file);
    const { counter, objects } = host();
    await until(() => Counter.rings.length === 1);
    expect(await counter["nextAlarm"]!()).toBeNull();
    expect(objects.nextAlarm()).toBeUndefined();

    Counter.failures = 1;
    await counter["alarmIn"]!(0);
    await until(() => Counter.rings.length === 2);
    expect(objects.nextAlarm()).toBeDefined();
    await until(() => Counter.rings.length === 3);
    expect(Counter.rings[2]! - Counter.rings[1]!).toBeGreaterThan(1500);
    await until(() => objects.nextAlarm() === undefined);
    objects.stop();
  });

  it("wait before an alarm rings again when what it stored couldn't be kept", async () => {
    const { counter, objects } = host();
    await counter["alarmIn"]!(0);
    Counter.again = 3_600_000;
    let full = true;
    const commit = store.commit.bind(store);
    store.commit = () => {
      const inside = store as unknown as { writing: boolean; db: DatabaseSync };
      if (!full || !inside.writing) return commit();
      inside.writing = false;
      inside.db.exec("ROLLBACK");
      throw new Error("disk full");
    };
    await until(() => Counter.rings.length > 0);
    await wait(300);
    expect(Counter.rings).toHaveLength(1);
    full = false;
    await until(() => Counter.rings.length === 2);
    await wait(20);
    expect(objects.nextAlarm()! - Date.now()).toBeGreaterThan(3_000_000);
    objects.stop();
  });

  it("look at the clock every minute, since timers can stand still while the computer sleeps", async () => {
    const { counter, objects } = host();
    const real = globalThis.setTimeout;
    const waits: number[] = [];
    globalThis.setTimeout = ((fn: () => void, ms: number) => (waits.push(ms), real(fn, ms))) as never;
    try {
      await counter["alarmIn"]!(8 * 3_600_000);
    } finally {
      globalThis.setTimeout = real;
      objects.stop();
    }
    expect(waits).toEqual([60_000]);
  });
});
