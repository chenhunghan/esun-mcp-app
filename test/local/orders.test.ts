import { cpSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Credentials } from "../../src/credentials.js";
import { Sealer } from "../../src/crypto.js";
import { signPlaintext } from "../../src/esun/sign.js";
import { app as local } from "../../src/local/app.js";
import { keyLock } from "../../src/local/key-lock.js";
import { Store } from "../../src/local/storage.js";
import type { Browser } from "../e2e/browser.js";
import { PIN } from "../e2e/worker.js";
import { FAKE_ACCOUNT } from "../emulator/serve.js";
import { pemToDer } from "../support/esun-vectors.js";
import { allowOrders, end, PASSWORD, running, startComputer, until, type Computer } from "./computer.js";

const ORDER = "/trade/order";
const BUY = { symbol: "2884", side: "buy", shares: 3000, price: 36 };
const VALUE = 108_000;
type Prepared = { approveUrl: string; ticket: string };

let computer: Computer;
let owner: Browser;
let app: Client;
beforeEach(async () => {
  computer = await startComputer();
  owner = await computer.owner();
  expect((await owner.saveKey(FAKE_ACCOUNT)).html).toContain("Done. Your assistant can see your holdings.");
  await allowOrders(owner);
  app = await computer.assistant();
}, 30_000);
afterEach(async () => {
  const strays = computer?.strays();
  await computer?.stop();
  expect(strays, "addresses other than E.SUN's and Fugle's").toEqual([]);
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await app.callTool({ name, arguments: args });
  return { text: (r.content as { text: string }[])[0]!.text, data: (r.structuredContent ?? {}) as Record<string, any> };
};
const prepare = async () => (await call("esun_place_order", BUY)).data as Prepared;
const crash = async () => {
  end(computer.server());
  await until("the server to end", () => computer.servers().length === 0);
};

describe("an order from the owner's own computer", { timeout: 30_000 }, () => {
  it("is sent once, after the certificate's password", async () => {
    const { approveUrl, ticket } = await prepare();
    const page = await owner.open(approveUrl);
    expect(page.html).toContain("Practice, no real money");
    expect((await owner.submit(new URL(approveUrl).pathname, { answer: "yes" })).html).toContain('name="certificate-password"');
    for (const wrong of [["pin", PIN], ["certificate-password", PIN], ["certificate-password", FAKE_ACCOUNT.password]] as const) {
      expect((await owner.approve(approveUrl, { [wrong[0]]: wrong[1] })).html).toContain("Nothing was sent");
    }
    expect(computer.count(ORDER)).toBe(0);
    expect((await call("esun_order_limits")).data).toMatchObject({ usedTodayTwd: 0 });
    expect((await call("esun_order_result", { ticket })).data).toMatchObject({ state: "pending" });

    const both = await Promise.all([owner.approve(approveUrl, PASSWORD), owner.approve(approveUrl, PASSWORD)]);
    expect(both.map((r) => r.html).join()).toContain("Sent to E.SUN");
    await owner.approve(approveUrl, PASSWORD);
    expect(computer.count(ORDER)).toBe(1);
    expect(computer.emulator.orders).toMatchObject([{ stock: "2884", side: "B", price: 36, ordered: 3 }]);
    expect((await call("esun_order_limits")).data).toMatchObject({ usedTodayTwd: VALUE });
  });

  it("goes out once also when E.SUN's answer asks for another try", async () => {
    // Node's own fetch would send it again
    computer.gate.status.set(ORDER, 421);
    const { approveUrl } = await prepare();
    expect((await owner.approve(approveUrl, PASSWORD)).html).not.toContain("ent to E.SUN");
    expect(computer.count(ORDER)).toBe(1);
  });

  it.each([
    ["after E.SUN took the order and before its answer", "after", 1],
    ["before the order reached E.SUN", "before", 0],
  ] as const)("is never sent again when the server stops %s", async (_, moment, taken) => {
    const { approveUrl, ticket } = await prepare();
    let reached = false;
    computer.gate[moment] = async (path) => {
      if (!path.endsWith(ORDER)) return;
      reached = true;
      // Never answered, and here never taken either
      await new Promise(() => undefined);
    };
    const page = owner.approve(approveUrl, PASSWORD).catch(() => "no answer");
    await until("the order to be sent", () => reached);
    await crash();
    expect(await page).toBe("no answer");
    computer.gate[moment] = async () => undefined;

    app = await computer.assistant();
    expect((await call("esun_order_result", { ticket })).text).toContain("it may have gone through");
    expect((await call("esun_order_limits")).data).toMatchObject({ usedTodayTwd: VALUE });
    expect((await owner.open(approveUrl)).html).toContain("We don&#39;t know if it was sent");
    // It waits a while for an answer that never comes
    const again = owner.approve(approveUrl, PASSWORD).catch(() => undefined);
    await Promise.race([again, wait(1500)]);
    expect(computer.count(ORDER)).toBe(1);
    expect(computer.emulator.orders).toHaveLength(taken);
    expect((await call("esun_orders")).data.orders).toHaveLength(taken);
  });

  it("can still be approved after a stop before the password was typed", async () => {
    const { approveUrl, ticket } = await prepare();
    await crash();
    app = await computer.assistant();
    expect((await call("esun_order_result", { ticket })).data).toMatchObject({ state: "pending" });
    expect((await owner.approve(approveUrl, PASSWORD)).html).toContain("Sent to E.SUN");
    expect(computer.count(ORDER)).toBe(1);
  });

  it("isn't cut off by a reset, an update or an assistant that leaves", async () => {
    await computer.stop();
    computer = await startComputer({ LOCAL_LINGER_MS: "300" });
    app = await computer.assistant();
    owner = await computer.owner();
    await owner.saveKey(FAKE_ACCOUNT);
    await allowOrders(owner);
    const { approveUrl } = await prepare();
    let answer = () => {};
    computer.gate.after = (path) => (path.endsWith(ORDER) ? new Promise((r) => (answer = r)) : Promise.resolve());
    const page = owner.approve(approveUrl, PASSWORD);
    await until("the order to be sent", () => computer.emulator.orders.length === 1);
    await app.close();
    await wait(1000);
    expect(await computer.staysFor("99.0.0")).toBe(true);
    const reset = computer.run(["reset"]);
    await wait(500);
    expect(computer.servers()).toHaveLength(1);
    answer();
    expect((await page).html).toContain("Sent to E.SUN");
    expect(await reset).toMatchObject({ code: 0 });
    await until("the server to end", () => computer.servers().length === 0);
  });

  it("is followed until it can't change, with no assistant connected", async () => {
    await computer.stop();
    computer = await startComputer({ LOCAL_LINGER_MS: "300" });
    app = await computer.assistant();
    owner = await computer.owner();
    await owner.saveKey(FAKE_ACCOUNT);
    await allowOrders(owner);
    await owner.approve((await prepare()).approveUrl, PASSWORD);
    await app.close();
    const pid = computer.server();
    const { number } = computer.emulator.orders[0]!;
    const reads = () => computer.count("/trade/orderResult");
    await until("the server to see the order", () => reads() > 0);
    await wait(500);
    const before = reads();
    computer.emulator.fill(number, 1);
    await until("the server to see the fill", () => reads() > before);
    await wait(1000);
    expect(running(pid)).toBe(true);

    app = await computer.assistant();
    const updates = (await call("esun_order_updates", { since: 1 })).data.updates as { seq: number; data: { kind: string; shares?: number } }[];
    expect(updates.map((u) => [u.seq, u.data.kind, u.data.shares])).toEqual([[2, "filled", 1000]]);
    expect(computer.count("/trade/orderResult")).toBeLessThan(8);
  });

  it("knows for which alarms the server stays", () => {
    const at = (time: string) => Date.parse(`2026-12-23T${time}+08:00`);
    const now = Date.now;
    try {
      Date.now = () => at("13:00:00");
      const env = {} as never;
      expect(local.waitsFor(env, at("13:01:00"))).toBe(true);
      expect(local.waitsFor(env, at("23:59:59"))).toBe(true);
      expect(local.waitsFor(env, at("00:00:00") - 1)).toBe(true);
      expect(local.waitsFor(env, at("08:30:00") + 86_400_000)).toBe(false);
      expect(local.waitsFor({ ESUN_DEMO: "1" } as never, at("13:01:00"))).toBe(false);
    } finally {
      Date.now = now;
    }
  });
});

describe("what's kept of the key", { timeout: 30_000 }, () => {
  /** The stored data as someone who copied the files would read it, with the server's own key, which is in there */
  async function copied() {
    const file = join(computer.dir, "copy.sqlite");
    rmSync(file, { force: true });
    cpSync(join(computer.dir, "data.sqlite"), file);
    const store = new Store(file);
    const key = store.get("EsunVault/keyring", "generated-key") as string;
    const { sealed } = store.get("EsunVault/owner", "credentials") as { sealed: string };
    const all = JSON.stringify([...store.list("EsunVault/owner", {}), ...store.list("EsunSession/owner", {})]);
    store.close();
    return { sealed, all, credentials: await new Sealer(async () => key).open<Credentials>("credentials", sealed) };
  }
  const files = () => ["data.sqlite", "data.sqlite-journal"].map((f) => join(computer.dir, f)).filter((f) => existsSync(f)).map((f) => readFileSync(f));

  it("opens with the certificate's password only, though everything else is in the files", async () => {
    await owner.approve((await prepare()).approveUrl, PASSWORD);
    await crash();
    const { credentials } = await copied();
    expect(credentials.password).toBe(FAKE_ACCOUNT.password);
    expect(credentials.keyPkcs8).toBeUndefined();
    const locked = credentials.lockedKey!;
    for (const guess of [credentials.password, PIN, credentials.account, credentials.certificateCN, credentials.apiKey, credentials.apiSecret, ""]) expect(await keyLock.openKey(locked, guess), guess).toBeNull();
    const opened = (await keyLock.openKey(locked, PASSWORD["certificate-password"]))!;
    expect(await signPlaintext("an order", opened, pemToDer("cert.pem"))).toMatch(/^MII/);
  });

  it("isn't readable in the files, nor are the passwords", async () => {
    await owner.approve((await prepare()).approveUrl, PASSWORD);
    const p12 = readFileSync("test/fixtures/esun/cert1/legacy.p12");
    const pkcs8 = Buffer.from(pemToDer("key.pem"));
    // What a slice of the middle of it looks like, as it is or in base64
    const traces = (b: Buffer) => [b.subarray(600, 624), Buffer.from(b.subarray(600, 648).toString("base64"))];
    const texts = [PASSWORD["certificate-password"], FAKE_ACCOUNT.password, FAKE_ACCOUNT.apiSecret, PIN].flatMap((t) => [Buffer.from(t), Buffer.from(t, "utf16le")]);
    const look = (what: string) => {
      const found = files();
      expect(found.length).toBeGreaterThan(0);
      for (const bytes of found) for (const t of [...traces(pkcs8), ...traces(p12), ...texts]) expect(bytes.includes(t), `${what}: ${t.toString("latin1")}`).toBe(false);
    };
    look("while it runs");
    await crash();
    look("after a crash");
    // Nor sealed with the server's own key, which is in the files too
    const { credentials } = await copied();
    expect(JSON.stringify(credentials)).not.toContain(PASSWORD["certificate-password"]);
    expect(JSON.stringify(credentials)).not.toContain(traces(pkcs8)[1]!.toString());
  });

  it("is gone once the key is replaced or removed", async () => {
    const first = await copied();
    await owner.saveKey(FAKE_ACCOUNT);
    const second = await copied();
    expect(second.sealed).not.toBe(first.sealed);
    const middle = (s: string) => Buffer.from(s.slice(1000, 1100));
    for (const bytes of files()) expect(bytes.includes(middle(first.sealed))).toBe(false);
    expect(files()[0]!.includes(middle(second.sealed))).toBe(true);
    expect((await owner.submit("/setup", { action: "remove" })).html).toContain("Your E.SUN login is removed");
    for (const bytes of files()) expect(bytes.includes(middle(second.sealed))).toBe(false);
  });
});
