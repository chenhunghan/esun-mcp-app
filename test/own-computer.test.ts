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
import { hiddenIn } from "./e2e/browser.js";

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
  const get = (path: string) => site(new Request(`${ORIGIN}${path}`, { headers: { Cookie: cookie } }), env);
  const send = async (path: string, fields: Record<string, string | File>) => {
    const body = new FormData();
    for (const [k, v] of Object.entries(fields)) body.append(k, v);
    const res = await site(new Request(`${ORIGIN}${path}`, { method: "POST", headers: { Origin: ORIGIN, "CF-Connecting-IP": "127.0.0.1", Cookie: cookie }, body }), env);
    cookie = res.headers.get("Set-Cookie")?.split(";")[0] ?? cookie;
    const next = res.headers.get("Location");
    const shown = next ? await get(next) : res;
    return { status: shown.status, html: await shown.text(), cookie: res.headers.get("Set-Cookie") };
  };
  let steps = "";
  return {
    env,
    /** The number of the last set of steps */
    steps: () => steps,
    vault,
    send,
    open: async (path: string) => (await get(path)).text(),
    /** Fills in the page at `path`, which has one form. */
    answer: async (path: string, fields: Record<string, string>) => send(path, { ...hiddenIn(await (await get(path)).text()), ...fields }),
    signIn: () => send("/setup", { action: "pin", pin: PIN }),
    saveKey: async ({ certPassword = CERTIFICATE, password = FAKE_ACCOUNT.password, apiSecret = FAKE_ACCOUNT.apiSecret } = {}) => {
      const ini = `[Core]\nEntry = https://esuntradingapi-simulation.esunsec.com.tw/api/v1\nEnvironment = SIMULATION\n[Api]\nKey = ${FAKE_ACCOUNT.apiKey}\nSecret = ${apiSecret}\n[User]\nAccount = ${FAKE_ACCOUNT.account}\n`;
      const { html } = await send("/setup", { ...hiddenIn(await (await get("/setup?at=key")).text()), ini: new File([ini], "config.ini") });
      steps = hiddenIn(html).steps!;
      await send("/setup", { action: "password", steps, password });
      return send("/setup", { action: "certificate", steps, p12: new File([readFileSync("test/fixtures/esun/cert1/legacy.p12")], "cert.p12"), "certificate-password": certPassword });
    },
    async ready() {
      await this.signIn();
      expect((await this.saveKey()).html).toContain("Done. Your assistant can see your holdings.");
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
    expect((await c.saveKey()).html).toContain("Done. Your assistant can see your holdings.");
    const saved = await openCredentials(c.env, (await c.vault.credentials())!.sealed);
    expect(saved.keyPkcs8).toBeUndefined();
    expect(JSON.stringify(saved)).not.toContain(CERTIFICATE);
    // One of its secret primes; what comes before is in the certificate too
    expect(JSON.stringify(saved)).not.toContain(toBase64(pemToDer("key.pem")).slice(800, 840));
    expect(await c.env.OWN_COMPUTER!.openKey(saved.lockedKey!, CERTIFICATE)).not.toBeNull();
  });

  it("takes no certificate password that it also keeps, and saves nothing then", async () => {
    // The fixture's certificate opens with "certpass", so each of these is made the same as that
    const same = [{ setup: {}, key: { password: CERTIFICATE } }, { setup: { OWNER_PIN: CERTIFICATE }, key: {} }, { setup: {}, key: { apiSecret: CERTIFICATE } }];
    for (const { setup, key } of same) {
      const c = computer(setup);
      await c.send("/setup", { action: "pin", pin: setup.OWNER_PIN ?? PIN });
      expect((await c.saveKey(key)).html).toContain("Get the certificate with another password");
      expect(await c.vault.credentials()).toBeNull();
    }
    const c = computer();
    await c.signIn();
    expect((await c.saveKey({ certPassword: "" })).html).toContain("Type the certificate&#39;s password");
    expect(await c.vault.credentials()).toBeNull();
  });

  it("takes no new login password that opens the signing key, and limits such guesses", async () => {
    const c = await computer().ready();
    const { version } = (await c.vault.credentials())!;
    const type = (password: string) => c.answer("/setup?at=new-password", { password });
    expect((await type(CERTIFICATE)).html).toContain("Not saved: it&#39;s also your certificate&#39;s password");
    expect((await c.vault.credentials())!.version).toBe(version);
    // A login password that E.SUN refuses is saved, as on Cloudflare, but counts as a guess
    for (let i = 0; i < 4; i++) await type(`another ${i}`);
    const saved = (await c.vault.credentials())!;
    expect(saved.version).toBe(version + 4);
    for (let i = 4; i < 6; i++) await type(`another ${i}`);
    expect((await type(CERTIFICATE)).html).toContain("Too many passwords. Nothing was saved.");
    expect((await openCredentials(c.env, (await c.vault.credentials())!.sealed)).password).toBe("another 4");
    // The one that's saved already is no guess
    expect((await type("another 4")).html).not.toContain("Too many passwords");
  });

  it("tries a refused login once for a second click that comes late", async () => {
    const c = computer();
    await c.signIn();
    const fetches = vi.fn(emulator.fetch);
    vi.stubGlobal("fetch", fetches);
    const logins = () => fetches.mock.calls.filter(([to]) => String(to instanceof Request ? to.url : to).endsWith("/User/Login")).length;
    expect((await c.saveKey({ password: "wrong" })).html).toContain("didn&#39;t accept that password");
    expect(logins()).toBe(1);
    const last = { action: "certificate", steps: c.steps(), "certificate-password": CERTIFICATE };
    expect((await c.send("/setup", last)).html).toContain("didn&#39;t accept that password");
    expect(logins()).toBe(1);
    const typed = { ...hiddenIn(await c.open("/setup?at=new-password")), password: "wrong too" };
    for (let i = 0; i < 2; i++) expect((await c.send("/setup", typed)).html).toContain("didn&#39;t accept that password");
    expect(logins()).toBe(2);
    const test = hiddenIn(await c.open("/setup?at=login"));
    for (let i = 0; i < 2; i++) await c.send("/setup", test);
    expect(logins()).toBe(3);
  });

  it("offers no confirming in the chat, and says what turning orders on risks", async () => {
    const c = computer();
    await c.signIn();
    await c.saveKey();
    const risk = await c.open("/setup?at=orders");
    expect(risk).toContain("You approve each order with your certificate's password.");
    expect(risk).toContain("a harmful program running as you could change this server or watch you type");
    expect((await c.answer("/setup?at=day", { amount: "100,000" })).html).toContain("You approve each order with your certificate's password.");
    const orders = await c.open("/setup?at=orders");
    expect(orders).toContain("Turn orders off");
    expect(orders).not.toContain("How you approve");
    expect((await c.send("/setup", { action: "confirm", confirm: "chat" })).html).not.toContain("In the chat");
    expect((await c.vault.settings()).confirm).toBe("page");
  });

  it("signs in without a Secure cookie, which Safari refuses at http://127.0.0.1", async () => {
    const c = computer();
    expect((await c.signIn()).cookie).toMatch(/^esun_setup=[\w.-]+; HttpOnly; SameSite=Strict; Path=\/setup; Max-Age=900$/);
    expect((await c.send("/setup", { action: "finish" })).cookie).toBe("esun_setup=; HttpOnly; SameSite=Strict; Path=/setup; Max-Age=0");
  });

  it("signs in to the made-up account without ending the session of the real one", async () => {
    // Browsers send both servers the same cookies: they don't look at the port
    const name = async (extra: Partial<Env>) => (await computer(extra).signIn()).cookie!.split("=")[0];
    expect(await name({ ESUN_DEMO: "1" })).not.toBe(await name({}));
    const demo = await computer({ ESUN_DEMO: "1" });
    await demo.signIn();
    expect((await demo.answer("/setup?at=day", { amount: "20000" })).html).toContain("Done. Your assistants can prepare orders.");
    expect((await demo.send("/setup", { action: "finish" })).cookie).toMatch(/^esun_setup_demo=;/);
  });

  it("sends an owner without a PIN to the setup page, where it's chosen", async () => {
    const c = computer({ OWNER_PIN: "", ESUN_DEMO: "1" });
    const first = await c.open("/");
    expect(first).toContain('href="/setup">Settings</a>');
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
    const c = computer();
    expect(await c.open("/")).toContain("Which assistant do you use?");
    for (const assistant of ["desktop", "code", "codex", "other"]) {
      const html = await c.open(`/?for=${assistant}`);
      expect(html).toMatch(/npx -y esun-mcp-app|&quot;npx&quot;, &quot;args&quot;: \[&quot;-y&quot;, &quot;esun-mcp-app&quot;\]/);
      expect(`${await c.open("/")}${html}${await c.open(`/?for=${assistant}&add`)}`).not.toMatch(/OAuth|Cloudflare|\/mcp</);
    }
  });
});

describe("approving on the owner's own computer", () => {
  it("sends the order for the certificate's password, not the PIN, once", async () => {
    const c = await computer().ready();
    const { id } = await c.prepare();
    expect(await c.open(`/approve/${id}`)).not.toContain('type="password"');
    expect(await c.open(`/approve/${id}?step=2`)).not.toContain('type="password"');
    const page = (await c.send(`/approve/${id}`, { answer: "yes" })).html;
    expect(page).toContain('name="certificate-password"');
    expect(page).not.toContain('name="pin"');
    expect((await c.send(`/approve/${id}`, { pin: PIN })).status).toBe(400);
    expect(emulator.orders).toHaveLength(0);

    expect((await c.approve(id, CERTIFICATE)).html).toContain("Sent to E.SUN");
    expect((await c.approve(id, CERTIFICATE)).html).toContain("Already sent to E.SUN");
    expect(emulator.orders).toHaveLength(1);
  });

  it("leaves the order and the budget as they were after a wrong password", async () => {
    const c = await computer().ready();
    const { id } = await c.prepare();
    const wrong = await c.approve(id, "nope");
    expect(wrong.status).toBe(400);
    expect(wrong.html).toContain("isn&#39;t the certificate&#39;s password. Try again.");
    expect(await ticketOutcome(c.env, id)).toMatchObject({ state: "pending" });
    expect((await c.vault.budget()).usedTwd).toBe(0);
    expect(emulator.orders).toHaveLength(0);
    expect((await c.approve(id, CERTIFICATE)).html).toContain("Sent to E.SUN");
  });

  it("limits wrong passwords like wrong PINs, and right ones not at all", async () => {
    const c = await computer().ready();
    for (let i = 0; i < 6; i++) expect((await c.approve((await c.prepare()).id, CERTIFICATE)).status).toBe(200);
    const { id } = await c.prepare();
    for (let i = 0; i < 5; i++) expect((await c.approve(id, `wrong ${i}`)).html).toContain("isn&#39;t the certificate&#39;s password");
    expect((await c.approve(id, CERTIFICATE)).html).toContain("Too many wrong passwords");
    expect(await ticketOutcome(c.env, id)).toMatchObject({ state: "pending" });
    // The PIN still opens setup, and doing so doesn't lift the limit
    expect((await c.signIn()).status).toBe(200);
    expect((await c.approve(id, CERTIFICATE)).html).toContain("Too many wrong passwords");
    vi.setSystemTime(Date.now() + 15 * 60_000 + 1);
    expect((await c.approve((await c.prepare()).id, CERTIFICATE)).html).toContain("Sent to E.SUN");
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
    expect(await ticketOutcome(c.env, id)).toMatchObject({ state: "pending" });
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
    await c.signIn();
    const orders = await c.open("/setup?at=orders");
    expect(orders).toContain("You approve each order with your PIN.");
    expect(orders).not.toContain("harmful program");
    await c.vault.saveSettings({ ...DEFAULT_SETTINGS, orders: "on" });
    const { id } = await preparePlace(c.env, ORIGIN, accountFor(c.env), { ...BUY, price: 25 });
    expect((await c.send(`/approve/${id}`, { pin: PIN })).html).toContain("Sent to E.SUN");
  });

  it("tells the assistant what the owner has to do about a refused login, and where", async () => {
    const c = computer();
    await c.signIn();
    await c.saveKey({ password: "wrong" });
    await c.vault.saveSettings({ orders: "on" });
    const fetches = vi.fn(emulator.fetch);
    vi.stubGlobal("fetch", fetches);
    const handler = createMcpHandler(() => createServer({ env: c.env, origin: ORIGIN, account: accountFor(c.env), version: "test", updatesLink: null }), { logger: { debug: () => undefined, warn: () => undefined } as never });
    const app = new Client({ name: "test", version: "1" });
    await app.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { fetch: (url, init) => handler.fetch(new Request(url, init)) }));
    for (const [name, args] of [["esun_holdings", {}], ["esun_quote", { symbol: "2884" }], ["esun_place_order", BUY]] as const) {
      const said = await app.callTool({ name, arguments: args });
      expect([said.isError, (said.content as { text: string }[])[0]!.text], name).toEqual([
        true,
        `E.SUN refused this server's login: login error (AGA0000). It isn't tried again by itself, since wrong tries could lock the account. The owner opens ${ORIGIN}/setup and chooses "E.SUN login", then types the password again or presses "See if it works".`,
      ]);
    }
    expect(fetches).not.toHaveBeenCalled();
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
  const env = testEnv({ OWNER_PIN: PIN });
  const deployed = { ctx: { waitUntil: () => undefined }, letIn: () => Promise.reject(new Error("no app is waiting")), updatesLink: async () => null };
  const cookie = (await site(post("/setup", { action: "pin", pin: PIN }), env, deployed)).headers.get("Set-Cookie")!.split(";")[0]!;
  const open = async (at: string) => (await site(new Request(`${ORIGIN}/setup?at=${at}`, { headers: { Cookie: cookie } }), env, deployed)).text();
  expect(await open("orders")).toContain("How much in one day");
  expect(await open("orders")).not.toContain("harmful program");
  expect(await open("confirm")).toContain("In the chat");
});
