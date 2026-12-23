import { readFileSync } from "node:fs";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accountFor } from "../src/backend.js";
import { openCredentials } from "../src/credentials.js";
import type { Env } from "../src/env.js";
import { fromBase64, importSigningKey, signPlaintext, toBase64 } from "../src/esun/sign.js";
import { keyLock } from "../src/local/key-lock.js";
import { execute, preparePlace, ticketOutcome } from "../src/orders.js";
import { createServer } from "../src/server.js";
import { EsunSession } from "../src/session.js";
import { site } from "../src/site.js";
import { DEFAULT_SETTINGS, type Vault } from "../src/vault.js";
import { EsunEmulator } from "./emulator/emulator.js";
import { FAKE_ACCOUNT } from "./emulator/serve.js";
import { ORIGIN, post, testEnv } from "./support/env.js";
import { pemToDer } from "./support/esun-vectors.js";
import { MemoryStorage } from "./support/memory-storage.js";

const RESET = "npx -y esun-mcp-app reset";
const BUY = { symbol: "2884", side: "buy", shares: 1000, price: 36, session: "regular", timeInForce: "ROD", trade: "cash" } as const;
const CERTIFICATE = "certpass";
const PIN = "246810";

let emulator: EsunEmulator;
/** While set, orders can change: the emulator knows weekdays */
const TRADING = Date.parse("2026-12-23T02:00:00Z");
beforeEach(() => {
  vi.useFakeTimers({ now: TRADING, toFake: ["Date"] });
  emulator = new EsunEmulator({ ...FAKE_ACCOUNT, now: () => Date.now() });
  vi.stubGlobal("fetch", emulator.fetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** The server as it runs there, with its session but without its order stream. */
function computer(extra: Partial<Env> = {}) {
  const env = testEnv({ OWN_COMPUTER: { ...keyLock, reset: RESET }, OWNER_PIN: PIN, ...extra });
  const session = new EsunSession({ storage: new MemoryStorage() } as unknown as DurableObjectState, env);
  Object.assign(env, { ESUN: { idFromName: () => "owner", get: () => session }, STREAM: { idFromName: () => "owner", get: () => ({ wake: async () => undefined }) } });
  const vault = env.VAULT.get(env.VAULT.idFromName("owner")) as unknown as Vault;
  let cookie = "";
  const send = async (path: string, fields: Record<string, string | File>) => {
    const body = new FormData();
    for (const [k, v] of Object.entries(fields)) body.append(k, v);
    const res = await site(new Request(`${ORIGIN}${path}`, { method: "POST", headers: { Origin: ORIGIN, "CF-Connecting-IP": "127.0.0.1", Cookie: cookie }, body }), env);
    cookie = res.headers.get("Set-Cookie")?.split(";")[0] ?? cookie;
    return { status: res.status, html: await res.text(), cookie: res.headers.get("Set-Cookie") };
  };
  return {
    env,
    vault,
    send,
    open: async (path: string) => (await site(new Request(`${ORIGIN}${path}`, { headers: { Cookie: cookie } }), env)).text(),
    signIn: () => send("/setup", { action: "pin", pin: PIN }),
    saveKey: ({ certPassword = CERTIFICATE, password = FAKE_ACCOUNT.password, account = FAKE_ACCOUNT.account } = {}) => {
      const ini = `[Core]\nEntry = https://esuntradingapi-simulation.esunsec.com.tw/api/v1\nEnvironment = SIMULATION\n[Api]\nKey = ${FAKE_ACCOUNT.apiKey}\nSecret = ${FAKE_ACCOUNT.apiSecret}\n[User]\nAccount = ${account}\n`;
      return send("/setup", { action: "key", ini: new File([ini], "config.ini"), p12: new File([readFileSync("test/fixtures/esun/cert1/legacy.p12")], "cert.p12"), password, certPassword });
    },
    async ready() {
      await this.signIn();
      expect((await this.saveKey()).html).toContain("Key saved and logged in");
      await vault.saveSettings({ ...DEFAULT_SETTINGS, orders: "on", dailyLimitTwd: 500_000, perOrderLimitTwd: 200_000 });
      return this;
    },
    prepare: () => preparePlace(env, ORIGIN, accountFor(env), BUY),
    approve: (id: string, password: string) => send(`/approve/${id}`, { "certificate-password": password }),
  };
}

describe("the key that signs orders", () => {
  const pkcs8 = pemToDer("key.pem");
  const certificate = pemToDer("cert.pem");

  it("opens only with the certificate's password, and then signs as before", async () => {
    const locked = await keyLock.lockKey(pkcs8.slice(), CERTIFICATE);
    expect(await keyLock.openKey(locked, "certpasS")).toBeNull();
    expect(await keyLock.openKey(locked, "")).toBeNull();
    const key = (await keyLock.openKey(locked, CERTIFICATE))!;
    expect(await signPlaintext("an order", key, certificate)).toBe(await signPlaintext("an order", await importSigningKey(pkcs8), certificate));
    expect(key.extractable).toBe(false);
  });

  it("is locked slowly, and differently each time", async () => {
    const [a, b] = await Promise.all([keyLock.lockKey(pkcs8.slice(), CERTIFICATE), keyLock.lockKey(pkcs8.slice(), CERTIFICATE)]);
    expect(a.rounds).toBeGreaterThanOrEqual(600_000);
    expect(fromBase64(a.salt)).toHaveLength(16);
    expect([a.salt, a.iv, a.sealed]).not.toEqual([b.salt, b.iv, b.sealed]);
    expect(Buffer.from(fromBase64(a.sealed)).includes(Buffer.from(pkcs8.subarray(600, 620)))).toBe(false);
  });
});

describe("setup on the owner's own computer", () => {
  it("keeps the signing key only locked", async () => {
    const c = computer();
    await c.signIn();
    expect((await c.saveKey()).html).toContain("Key saved and logged in to E.SUN (simulation)");
    const saved = await openCredentials(c.env, (await c.vault.credentials())!.sealed);
    expect(saved.keyPkcs8).toBeUndefined();
    expect(JSON.stringify(saved)).not.toContain(CERTIFICATE);
    // One of its secret primes; what comes before is in the certificate too
    expect(JSON.stringify(saved)).not.toContain(toBase64(pemToDer("key.pem")).slice(800, 840));
    expect(await c.env.OWN_COMPUTER!.openKey(saved.lockedKey!, CERTIFICATE)).not.toBeNull();
  });

  it("takes no certificate password that it also keeps, and saves nothing then", async () => {
    // The fixture's certificate opens with "certpass", so each of these is made the same as that
    const same = [{ setup: {}, key: { password: CERTIFICATE } }, { setup: { OWNER_PIN: CERTIFICATE }, key: {} }, { setup: {}, key: { account: CERTIFICATE } }];
    for (const { setup, key } of same) {
      const c = computer(setup);
      await c.send("/setup", { action: "pin", pin: setup.OWNER_PIN ?? PIN });
      expect((await c.saveKey(key)).html).toContain("Nothing was saved");
      expect(await c.vault.credentials()).toBeNull();
    }
    const c = computer();
    await c.signIn();
    expect((await c.saveKey({ certPassword: "" })).html).toContain("Enter the certificate&#39;s password");
    expect(await c.vault.credentials()).toBeNull();
  });

  it("offers no confirming in the chat, and says what turning orders on risks", async () => {
    const c = computer();
    const { html } = await c.signIn();
    expect(html).toContain("a long one is safer");
    expect(html).not.toContain('name="confirm"');
    expect(html).toContain("your certificate's password");
    expect(html).toContain("a harmful program running as you could");
  });

  it("signs in without a Secure cookie, which Safari refuses at http://127.0.0.1", async () => {
    const c = computer();
    expect((await c.signIn()).cookie).toMatch(/^esun_setup=[\w.-]+; HttpOnly; SameSite=Strict; Path=\/setup; Max-Age=900$/);
    expect((await c.send("/setup", { action: "logout" })).cookie).toBe("esun_setup=; HttpOnly; SameSite=Strict; Path=/setup; Max-Age=0");
  });

  it("signs in to the made-up account without ending the session of the real one", async () => {
    // Browsers send both servers the same cookies: they don't look at the port
    const name = async (extra: Partial<Env>) => (await computer(extra).signIn()).cookie!.split("=")[0];
    expect(await name({ ESUN_DEMO: "1" })).not.toBe(await name({}));
    const demo = await computer({ ESUN_DEMO: "1" });
    await demo.signIn();
    expect((await demo.send("/setup", { action: "settings", orders: "on", dailyLimitTwd: "1", perOrderLimitTwd: "1", actionsPerHour: "1" })).html).not.toContain("Your PIN");
    expect((await demo.send("/setup", { action: "logout" })).cookie).toMatch(/^esun_setup_demo=;/);
  });

  it("sends an owner without a PIN to the setup page, where it's chosen", async () => {
    const c = computer({ OWNER_PIN: "", ESUN_DEMO: "1" });
    const first = await c.open("/");
    expect(first).toContain('<a href="/setup">Choose one</a>');
    await c.vault.saveSettings({ ...DEFAULT_SETTINGS, orders: "on" });
    const { id } = await preparePlace(c.env, ORIGIN, accountFor(c.env), { ...BUY, price: 28 });
    const { html } = await c.send(`/approve/${id}`, { pin: "" });
    expect(html).toContain("Choose one on the setup page");
    for (const page of [first, html]) expect(page).not.toContain("OWNER_PIN");
  });

  it("names the command to start over after too many wrong PINs", async () => {
    const c = computer();
    let html = "";
    for (let i = 0; i < 6; i++) ({ html } = await c.send("/setup", { action: "pin", pin: "000000" }));
    expect(html).toContain("Too many wrong PINs");
    expect(html).toContain(RESET);
    expect(html).not.toContain("Cloudflare");
  });

  it("has a first page without an address, sign-in or Cloudflare", async () => {
    const html = await computer().open("/");
    expect(html).toContain("npx -y esun-mcp-app");
    expect(html).not.toMatch(/OAuth|Cloudflare|\/mcp</);
  });
});

describe("approving on the owner's own computer", () => {
  it("sends the order for the certificate's password, not the PIN, once", async () => {
    const c = await computer().ready();
    const { id } = await c.prepare();
    const page = await c.open(`/approve/${id}`);
    expect(page).toContain('name="certificate-password"');
    expect(page).not.toContain('name="pin"');
    expect((await c.send(`/approve/${id}`, { pin: PIN })).status).toBe(400);
    expect(emulator.orders).toHaveLength(0);

    expect((await c.approve(id, CERTIFICATE)).html).toContain("E.SUN accepted the order");
    expect((await c.approve(id, CERTIFICATE)).html).toContain("Already handled");
    expect(emulator.orders).toHaveLength(1);
  });

  it("leaves the order and the budget as they were after a wrong password", async () => {
    const c = await computer().ready();
    const { id } = await c.prepare();
    const wrong = await c.approve(id, "nope");
    expect(wrong.status).toBe(400);
    expect(wrong.html).toContain("Nothing was sent");
    expect(await ticketOutcome(c.env, id)).toEqual({ state: "pending" });
    expect((await c.vault.budget()).usedTwd).toBe(0);
    expect(emulator.orders).toHaveLength(0);
    expect((await c.approve(id, CERTIFICATE)).html).toContain("E.SUN accepted the order");
  });

  it("limits wrong passwords like wrong PINs, and right ones not at all", async () => {
    const c = await computer().ready();
    for (let i = 0; i < 6; i++) expect((await c.approve((await c.prepare()).id, CERTIFICATE)).status).toBe(200);
    const { id } = await c.prepare();
    for (let i = 0; i < 5; i++) expect((await c.approve(id, `wrong ${i}`)).html).toContain("isn&#39;t the certificate&#39;s password");
    expect((await c.approve(id, CERTIFICATE)).html).toContain("Too many wrong passwords");
    expect(await ticketOutcome(c.env, id)).toEqual({ state: "pending" });
    // The PIN still opens setup, and doing so doesn't lift the limit
    expect((await c.signIn()).status).toBe(200);
    expect((await c.approve(id, CERTIFICATE)).html).toContain("Too many wrong passwords");
    vi.setSystemTime(Date.now() + 15 * 60_000 + 1);
    expect((await c.approve((await c.prepare()).id, CERTIFICATE)).html).toContain("E.SUN accepted the order");
  });

  it("counts wrong passwords and wrong PINs of one day together", async () => {
    const c = await computer().ready();
    let html = "";
    for (let i = 0; i < 20; i++) {
      if (i % 5 === 0) vi.setSystemTime(Date.now() + 16 * 60_000);
      if (i < 10) ({ html } = await c.send("/setup", { action: "pin", pin: "000000" }));
      else ({ html } = await c.approve((await c.prepare()).id, "nope"));
      expect(html).not.toContain("Too many");
    }
    vi.setSystemTime(Date.now() + 16 * 60_000);
    expect((await c.approve((await c.prepare()).id, CERTIFICATE)).html).toContain("Too many wrong passwords");
    expect((await c.signIn()).html).toContain("Too many wrong PINs");
  });

  it("can't be done without the page", async () => {
    const c = await computer().ready();
    const { id } = await c.prepare();
    expect(await execute(c.env, accountFor(c.env), id)).toMatchObject({ status: "refused" });
    expect(await ticketOutcome(c.env, id)).toEqual({ state: "pending" });
    // Nor does E.SUN's connection sign with a key nobody opened
    const { key } = (await c.vault.credentials().then((s) => ({ key: s!.version })))!;
    await expect(accountFor(c.env).client.cancelQuantity({} as never, 0, key)).rejects.toThrow("locked");
    expect(emulator.orders).toHaveLength(0);
  });

  it("sends nothing with a key that was replaced after the password was typed", async () => {
    const c = await computer().ready();
    const before = (await c.vault.credentials())!;
    const opened = { version: before.version, key: (await keyLock.openKey((await openCredentials(c.env, before.sealed)).lockedKey!, CERTIFICATE))! };
    await c.saveKey();
    const { id } = await c.prepare();
    expect((await execute(c.env, accountFor(c.env), id, opened)).message).toContain("key was changed");
    expect(emulator.orders).toHaveLength(0);
    expect((await c.vault.budget()).usedTwd).toBe(0);
  });

  it("still refuses another person's certificate", async () => {
    vi.stubGlobal("fetch", new EsunEmulator({ ...FAKE_ACCOUNT, nationalID: "B123456789", now: () => Date.now() }).fetch);
    const c = await computer().ready();
    const { html } = await c.approve((await c.prepare()).id, CERTIFICATE);
    expect(html).toContain("certificate belongs to another ID");
  });

  it("asks for the PIN in demo mode, which has no certificate", async () => {
    const c = computer({ ESUN_DEMO: "1" });
    expect((await c.signIn()).html).toContain("approval page, with your PIN");
    await c.vault.saveSettings({ ...DEFAULT_SETTINGS, orders: "on" });
    const { id } = await preparePlace(c.env, ORIGIN, accountFor(c.env), { ...BUY, price: 25 });
    expect((await c.send(`/approve/${id}`, { pin: PIN })).html).toContain("E.SUN accepted the order");
  });

  it("never asks in the chat, also with a saved setting that says so and an app that can", async () => {
    const c = await computer().ready();
    await c.vault.saveSettings({ ...(await c.vault.settings()), confirm: "chat" });
    const handler = createMcpHandler(() => createServer({ env: c.env, origin: ORIGIN, account: accountFor(c.env), version: "test", updatesLink: null }), { logger: { debug: () => undefined, warn: () => undefined } as never });
    const app = new Client({ name: "test", version: "1" }, { capabilities: { elicitation: { form: {} } } });
    const asked = vi.fn(async () => ({ action: "accept" as const, content: { place: true } }));
    app.setRequestHandler("elicitation/create", asked);
    await app.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { fetch: (url, init) => handler.fetch(new Request(url, init)) }));
    expect((await app.callTool({ name: "esun_order_limits", arguments: {} })).structuredContent).toMatchObject({ confirmation: "page" });
    const placed = await app.callTool({ name: "esun_place_order", arguments: { symbol: "2884", side: "buy", shares: 1000, price: 36 } });
    expect(placed.structuredContent).toMatchObject({ status: "awaiting_confirmation" });
    expect((placed.content as { text: string }[])[0]!.text).toContain("their certificate's password, which they type only on that page and never in a chat");
    expect(asked).not.toHaveBeenCalled();
    expect(emulator.orders).toHaveLength(0);
  });
});

it("a deployed server never has the parts for the owner's own computer", async () => {
  expect(readFileSync("wrangler.jsonc", "utf8")).not.toContain("OWN_COMPUTER");
  const html = await (await site(post("/setup", { action: "pin", pin: PIN }), testEnv({ OWNER_PIN: PIN }))).text();
  expect(html).toContain('name="confirm"');
  expect(html).not.toContain("harmful program");
});
