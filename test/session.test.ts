import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Account } from "../src/account.js";
import { saveCredentials, type Credentials } from "../src/credentials.js";
import { Sealer } from "../src/crypto.js";
import { accountFor } from "../src/backend.js";
import { vaultOf, type Env } from "../src/env.js";
import { LOGIN_UNREADABLE, NotConfiguredError } from "../src/esun/client.js";
import { toBase64 } from "../src/esun/sign.js";
import { execute, prepareCancel, preparePlace } from "../src/orders.js";
import { EsunSession, SessionClient } from "../src/session.js";
import { DEFAULT_SETTINGS, type Vault } from "../src/vault.js";
import { assistantOf, text } from "./support/client.js";
import { MemoryStorage } from "./support/memory-storage.js";
import { ORIGIN, testEnv } from "./support/env.js";
import { BASE, pemToDer, requests } from "./support/esun-vectors.js";

const ENTRY = "https://esuntradingapi-simulation.esunsec.com.tw/api/v1";

const CREDS: Credentials = {
  entry: ENTRY,
  environment: "simulation",
  apiKey: "fakekey",
  apiSecret: "fakesecret",
  account: "A123456789",
  password: "fakepw",
  keyPkcs8: toBase64(pemToDer("key.pem")),
  certificate: toBase64(pemToDer("cert.pem")),
  certificateCN: "A123456789",
};

/** A fake E.SUN answering with what the official SDK was given in the capture */
function fakeEsun() {
  const calls: { path: string; method: string; body: string | null; auth: string | null }[] = [];
  const overrides = new Map<string, () => Response | Promise<Response>>();
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const path = u.pathname.slice(BASE.length);
    const h = new Headers(init.headers as [string, string][]);
    calls.push({ path, method: init.method ?? "GET", body: init.body ? new TextDecoder().decode(init.body as Uint8Array) : null, auth: h.get("authorization") });
    const o = overrides.get(path);
    if (o) return o();
    const r = requests.find((c) => c.path === u.pathname);
    return r ? new Response(r.response.body, { status: r.response.status }) : new Response("{}", { status: 404 });
  });
  return { calls, overrides, fetch, logins: () => calls.filter((c) => c.path === "/User/Login").length };
}

/** Lets other calls run until `check` holds. */
async function until(check: () => boolean) {
  for (let i = 0; i < 1000 && !check(); i++) await new Promise((r) => setTimeout(r, 0));
  if (!check()) throw new Error("timed out");
}

const answer = (path: string) => () => new Response(requests.find((r) => r.path === `/api/v1${path}`)!.response.body);

let esun: ReturnType<typeof fakeEsun>;
beforeEach(() => {
  esun = fakeEsun();
  vi.stubGlobal("fetch", esun.fetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function setup(creds: Credentials | null = CREDS) {
  const env = testEnv();
  if (creds) await saveCredentials(env, creds);
  const storage = new MemoryStorage();
  const session = new EsunSession({ storage } as unknown as DurableObjectState, env);
  (env as unknown as { ESUN: unknown }).ESUN = { idFromName: () => "owner", get: () => session };
  return { env: env as Env, storage, session, client: new SessionClient(env) };
}

describe("a saved login from before the server's key changed", () => {
  it("is asked for again, by the tools and the settings, without asking E.SUN", async () => {
    const { env, session, client } = await setup();
    const saved = await env.VAULT.get(env.VAULT.idFromName("owner")).credentials();
    env.TOKEN_ENCRYPTION_KEY = "b".repeat(64);
    const assistant = await assistantOf(env as Parameters<typeof assistantOf>[0], new Account(env, client));
    for (const [name, args] of [["esun_balance", {}], ["esun_quote", { symbol: "2884" }]] as const) {
      const r = await assistant.callTool({ name, arguments: args });
      expect(r.isError, name).toBe(true);
      expect(text(r), name).toMatch(/can't be opened .*adds it again at/);
    }
    for (const again of [false, true]) expect(await session.check(`p${again}`, saved!.version, again)).toMatchObject({ code: LOGIN_UNREADABLE });
    // An order that can't have been sent is never told as one that may exist
    expect(await session.call("placeOrder", [{}, "", saved!.version])).toMatchObject({ ok: false, code: LOGIN_UNREADABLE, maybeSent: false });
    expect(esun.calls).toEqual([]);
    expect(await env.VAULT.get(env.VAULT.idFromName("owner")).credentials()).toEqual(saved);
  });
});

describe("the E.SUN session", () => {
  it("logs in once for calls that arrive together, and reads", async () => {
    const { client } = await setup();
    const [holdings, orders] = await Promise.all([client.inventories(), client.orders()]);
    expect(esun.logins()).toBe(1);
    expect(holdings.data[0]!.stkNo).toBe("2884");
    expect(orders.data.length).toBeGreaterThan(0);
    expect(esun.calls.filter((c) => c.path !== "/User/Login").every((c) => c.auth === "Bearer TOK123")).toBe(true);
  });

  it("keeps the login when it wakes up again", async () => {
    const { env, storage, client } = await setup();
    await client.balance();
    const again = new EsunSession({ storage } as unknown as DurableObjectState, env);
    expect((await again.call("balance", [])).ok).toBe(true);
    expect(esun.logins()).toBe(1);
  });

  it("logs in again once when E.SUN refuses the token", async () => {
    const { client } = await setup();
    await client.balance();
    let refused = 0;
    esun.overrides.set("/user/BankBalance", () => (refused++ === 0 ? new Response("", { status: 401 }) : new Response(requests.find((r) => r.path === "/api/v1/user/BankBalance")!.response.body)));
    await client.balance();
    expect(esun.logins()).toBe(2);
  });

  it("logs in again once for calls that held the same refused token", async () => {
    const { client } = await setup();
    await client.balance();
    let balances = 0;
    esun.overrides.set("/user/BankBalance", () => (++balances === 1 ? new Response("", { status: 401 }) : answer("/user/BankBalance")()));
    let inventories = 0;
    esun.overrides.set("/inventory/inventories", async () => {
      if (++inventories > 1) return answer("/inventory/inventories")();
      // Refused only after the balance read logged in again and went through
      await until(() => balances === 2);
      return new Response("", { status: 401 });
    });
    await Promise.all([client.balance(), client.inventories()]);
    expect(esun.logins()).toBe(2);
  });

  it("after waking up, retries a refused token with a new login, not another copy of it", async () => {
    const { env, storage } = await setup();
    await new SessionClient(env).balance();
    const before = esun.calls.length;
    const sent = (path: string) => esun.calls.slice(before).filter((c) => c.path === path).length;
    // Both calls read the stored login, the second finishing first, as when
    // unsealing waits on another object
    const get = storage.get.bind(storage);
    let reading = 0;
    storage.get = async <T,>(key: string) => {
      if (key === "session" && ++reading === 1) await until(() => esun.calls.length > before);
      return get<T>(key);
    };
    const woken = new EsunSession({ storage } as unknown as DurableObjectState, env);
    (env as unknown as { ESUN: unknown }).ESUN = { idFromName: () => "owner", get: () => woken };
    // E.SUN takes no token issued before a new login. The call that asked
    // first is refused first, and the other once that one has asked again.
    const refusedBeforeLogin = (path: string) => async () => {
      await until(() => sent("/user/BankBalance") >= 1 && sent("/inventory/inventories") >= 1);
      const first = esun.calls[before]!.path;
      if (path !== first) await until(() => sent(first) >= 2);
      return esun.logins() < 2 ? new Response("", { status: 401 }) : answer(path)();
    };
    esun.overrides.set("/user/BankBalance", refusedBeforeLogin("/user/BankBalance"));
    esun.overrides.set("/inventory/inventories", refusedBeforeLogin("/inventory/inventories"));
    const client = new SessionClient(env);
    await Promise.all([client.balance(), client.inventories()]);
    expect(esun.logins()).toBe(2);
  });

  it("tests a newly saved key with its own login, not one the old key started", async () => {
    const { env, session, client } = await setup();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    esun.overrides.set("/User/Login", async () => {
      if (esun.logins() === 1) await held;
      return answer("/User/Login")();
    });
    const reading = client.balance();
    await until(() => esun.logins() === 1);
    await saveCredentials(env, { ...CREDS, password: "newpw" });
    const testing = session.reconfigure("a press", 2);
    await until(() => esun.logins() === 2).catch(() => undefined);
    release();
    expect(await testing).toBeNull();
    await reading;
    const passwords = esun.calls.filter((c) => c.path === "/User/Login").map((c) => (JSON.parse(c.body!) as { password: string }).password);
    expect(passwords).toEqual(["fakepw", "newpw"]);
  });

  it("logs in once for each press of the owner's, however late the second click comes", async () => {
    const { session } = await setup();
    const refused = { message: "login error", code: "AGA0000" };
    esun.overrides.set("/User/Login", () => Response.json({ error: refused }, { status: 400 }));
    expect(await Promise.all([session.reconfigure("one", 1), session.check("one", 1)])).toEqual([refused, refused]);
    expect(await session.check("one", 1, true)).toEqual(refused);
    expect(esun.logins()).toBe(1);
    for (let i = 0; i < 2; i++) expect(await session.check("two", 1, true)).toEqual(refused);
    expect(esun.logins()).toBe(2);
    esun.overrides.delete("/User/Login");
    expect(await session.check("three", 1, true)).toBeNull();
    // Works already, so it only asks
    expect(await session.check("four", 1, true)).toBeNull();
    expect(esun.logins()).toBe(3);
  });

  it("knows a press again after others, and after a restart", async () => {
    const t = await setup();
    const refused = { message: "login error", code: "AGA0000" };
    esun.overrides.set("/User/Login", () => Response.json({ error: refused }, { status: 400 }));
    const restarted = () => new EsunSession({ storage: t.storage } as unknown as DurableObjectState, t.env);
    for (const press of ["one", "two"]) expect(await t.session.check(press, 1, true)).toEqual(refused);
    expect(esun.logins()).toBe(2);
    for (const session of [t.session, restarted()]) {
      for (const press of ["one", "two"]) expect(await session.check(press, 1, true)).toEqual(refused);
      expect(await session.reconfigure("one", 1)).toEqual(refused);
    }
    expect(esun.logins()).toBe(2);

    // The server stops while E.SUN is asked: that press isn't a second login either
    let asked = () => {};
    const waiting = new Promise<void>((r) => (asked = r));
    esun.overrides.set("/User/Login", () => (asked(), new Promise<Response>(() => {})));
    void t.session.check("three", 1, true);
    await waiting;
    expect(await restarted().check("three", 1, true)).toEqual({ message: "E.SUN's answer didn't arrive" });
    expect(esun.logins()).toBe(3);
  });

  it("gives a second click the first one's answer when it comes while E.SUN is asked", async () => {
    const { session } = await setup();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const refused = { message: "login error", code: "AGA0000" };
    esun.overrides.set("/User/Login", async () => (await held, Response.json({ error: refused }, { status: 400 })));
    const first = session.check("one", 1, true);
    await until(() => esun.logins() === 1);
    const second = session.check("one", 1, true);
    release();
    expect(await Promise.all([first, second])).toEqual([refused, refused]);
    expect(esun.logins()).toBe(1);
  });

  it("gives no press an answer about another login than the one there is", async () => {
    const { env, session } = await setup();
    const refused = { message: "login error", code: "AGA0000" };
    const refuse = () => Response.json({ error: refused }, { status: 400 });
    expect(await session.check("one", 1, true)).toBeNull();
    esun.overrides.set("/User/Login", refuse);
    await saveCredentials(env, { ...CREDS, password: "wrong" });
    for (const again of [false, true]) expect(await (again ? session.check("one", 2, true) : session.reconfigure("one", 2))).toEqual(refused);
    expect(esun.logins()).toBe(2);

    // Also while E.SUN is asked about the one before
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    esun.overrides.set("/User/Login", async () => (esun.logins() === 3 ? (await held, refuse()) : answer("/User/Login")()));
    const before = session.check("two", 2, true);
    await until(() => esun.logins() === 3);
    await saveCredentials(env, CREDS);
    const now = session.reconfigure("two", 3);
    await until(() => esun.logins() === 4).catch(() => undefined);
    release();
    expect(await Promise.all([before, now])).toEqual([refused, null]);
  });

  it("forgets a press once its page can't be used any more", async () => {
    const { session, storage } = await setup();
    vi.useFakeTimers({ toFake: ["Date"] });
    await session.check("one", 1);
    vi.setSystemTime(Date.now() + 16 * 60_000);
    await session.check("two", 1);
    expect([...(await storage.list({ prefix: "press:" })).keys()]).toEqual(["press:two:1"]);
  });

  it("gives E.SUN's code for a refused login only when E.SUN refused it", async () => {
    const { session } = await setup();
    const refusal = { error: { code: "AGA0000", message: "login error" } };
    const outages: (() => Response)[] = [
      () => new Response("<html>Bad gateway</html>", { status: 502 }),
      () => new Response("<html>Maintenance</html>", { status: 403 }),
      () => new Response("<html>Maintenance</html>"),
      () => Response.json(refusal, { status: 503 }),
      () => Response.json({ error: { code: "AGR0000", message: "Exceed Login Rate Limit" } }, { status: 429 }),
      () => Response.json({ error: { code: "AG00004", message: "The trading system is temporarily suspended" } }, { status: 400 }),
      () => Response.json({ error: { code: 403, message: "Forbidden" } }, { status: 403 }),
      () => Response.json({ data: null }),
      () => {
        throw new TypeError("connection lost");
      },
    ];
    // All of them within the limits of this server's own logins
    vi.useFakeTimers({ toFake: ["Date"] });
    for (const [i, outage] of outages.entries()) {
      vi.setSystemTime(Date.now() + 60_000);
      esun.overrides.set("/User/Login", outage);
      expect(await session.reconfigure(`outage ${i}`, 1), String(i)).toEqual({ message: expect.any(String) });
    }
    vi.setSystemTime(Date.now() + 60_000);
    esun.overrides.set("/User/Login", () => Response.json(refusal, { status: 400 }));
    expect(await session.reconfigure("refused", 1)).toEqual({ message: "login error", code: "AGA0000" });
  });

  it("signs orders with the certificate and E.SUN's view of our address", async () => {
    const { client } = await setup();
    const r = await client.placeOrder({ apCode: "1", trade: "0", buySell: "B", stockNo: "2884", quantity: "1", priceFlag: "0", price: "30.5", bsFlag: "R" }, "m", 1);
    expect(r.ordNo).toBeTruthy();
    const sent = esun.calls.find((c) => c.path === "/trade/order")!;
    const body = JSON.parse(sent.body!) as { memo: string; plaintext: string; signature: string };
    expect(body.memo).toBe("m");
    expect(body.plaintext).toMatch(/^FAJ_S__0_0_N_1_0_B_2884_1_0_0_30\.5_0_R_0_\d{17}_1\.2\.3\.4$/);
    expect(body.signature.length).toBeGreaterThan(500);
  });

  it("signs orders with the account number E.SUN gives at login", async () => {
    const { client } = await setup();
    esun.overrides.set("/User/Login", () => Response.json({ data: { token: "TOK123", ip: "1.2.3.4", nationalID: "A123456789", acct: "99900001111" } }));
    await client.placeOrder({ apCode: "1", trade: "0", buySell: "B", stockNo: "2884", quantity: "1", priceFlag: "0", price: "36", bsFlag: "R" }, "", 1);
    const sent = esun.calls.find((c) => c.path === "/trade/order")!;
    expect((JSON.parse(sent.body!) as { plaintext: string }).plaintext).toMatch(/^FAJ_S_99900001111_0_0_N_/);
  });

  it("won't sign with a certificate of another person", async () => {
    const { client } = await setup({ ...CREDS, certificateCN: "B987654321" });
    await expect(client.placeOrder({ apCode: "1", trade: "0", buySell: "B", stockNo: "2884", quantity: "1", priceFlag: "0", price: "30.5", bsFlag: "R" }, "", 1)).rejects.toMatchObject({
      code: "A00003",
      maybeSent: false,
    });
    expect(esun.calls.some((c) => c.path === "/trade/order")).toBe(false);
  });

  it("never sends an order twice when the answer is lost", async () => {
    const { client } = await setup();
    esun.overrides.set("/trade/order", () => new Response("bad gateway", { status: 502 }));
    await expect(client.placeOrder({ apCode: "1", trade: "0", buySell: "B", stockNo: "2884", quantity: "1", priceFlag: "0", price: "30.5", bsFlag: "R" }, "", 1)).rejects.toMatchObject({
      maybeSent: true,
    });
    expect(esun.calls.filter((c) => c.path === "/trade/order")).toHaveLength(1);
  });

  it("tells of an order that a gateway's answer hides as unconfirmed, and keeps its amount booked", async () => {
    const { env, vault, account } = await withOrders();
    const send = async () => execute(env, account, (await preparePlace(env, ORIGIN, account, BUY)).id);
    esun.overrides.set("/trade/order", () => Response.json({ error: { code: 504, message: "Gateway Timeout" } }, { status: 504 }));
    expect(await send()).toMatchObject({ status: "unconfirmed", message: expect.stringMatching(/Gateway Timeout \(504\).* check today's orders/) });
    expect((await vault.budget()).usedTwd).toBe(BUY.shares * BUY.price);
    // The token is refused, and the new login can't be reached: the order never left
    esun.overrides.set("/trade/order", () => new Response("", { status: 401 }));
    esun.overrides.set("/User/Login", () => Promise.reject(new TypeError("network")));
    expect(await send()).toMatchObject({ status: "failed", message: "It didn't go through: Couldn't reach E.SUN. It changed nothing at E.SUN." });
    expect((await vault.budget()).usedTwd).toBe(BUY.shares * BUY.price);
  });

  it("treats a non-zero return code as unconfirmed", async () => {
    const { client } = await setup();
    esun.overrides.set("/trade/order", () => Response.json({ data: { ordDate: "20241231", ordTime: "0930", ordType: "2", ordno: "", retcode: "9999", retmsg: "rejected", workDate: "20241231" } }));
    await expect(client.placeOrder({ apCode: "1", trade: "0", buySell: "B", stockNo: "2884", quantity: "1", priceFlag: "0", price: "30.5", bsFlag: "R" }, "", 1)).rejects.toMatchObject({
      code: "9999",
      maybeSent: true,
    });
  });

  it("stops logging in when E.SUN's login limit is near", async () => {
    const { session } = await setup();
    for (let i = 0; i < 8; i++) expect(await session.reconfigure(`press ${i}`, 1)).toBeNull();
    expect(await session.reconfigure("press 8", 1)).toEqual({ message: expect.stringContaining("Too many E.SUN logins") });
    expect(esun.logins()).toBe(8);
  });

  it("asks for setup when there's no key", async () => {
    const { client } = await setup(null);
    await expect(client.balance()).rejects.toBeInstanceOf(NotConfiguredError);
  });

  it("checks dates before they go into a query", async () => {
    const { client } = await setup();
    await expect(client.transactionsByDate("2024-01-01&x=1", "2024-01-31")).rejects.toMatchObject({ code: "A00006" });
  });

  it("forgets the login with the key", async () => {
    const { client, storage } = await setup();
    await client.balance();
    await client.forget();
    expect(await storage.get("session")).toBeUndefined();
  });
});

const PRODUCTION: Credentials = { ...CREDS, entry: "https://esuntradingapi.esunsec.com.tw/api/v1", environment: "production", apiKey: "prodkey", apiSecret: "prodsecret" };

/** Every request with its host and key, and a login token that names the key it was given for. */
function watchKeys() {
  const seen: { host: string; path: string; key: string | null; token: string }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const h = new Headers(init.headers as [string, string][]);
    seen.push({ host: u.host, path: u.pathname.slice(BASE.length), key: h.get("key"), token: h.get("authorization") ?? "" });
    const res = await esun.fetch(url, init);
    return u.pathname.endsWith("/User/Login") ? new Response((await res.text()).replaceAll("TOK123", `token-of-${h.get("key")}`)) : res;
  });
  return seen;
}

const vaultFor = (env: Env) => env.VAULT.get(env.VAULT.idFromName("owner")) as unknown as Vault;
const BUY = { symbol: "2884", side: "buy", shares: 1000, price: 25, session: "regular", timeInForce: "ROD", trade: "cash" } as const;

async function withOrders() {
  const t = await setup();
  const wake = vi.fn(async () => undefined);
  (t.env as unknown as { STREAM: unknown }).STREAM = { idFromName: () => "owner", get: () => ({ wake }) };
  const vault = vaultFor(t.env);
  await vault.saveSettings({ ...DEFAULT_SETTINGS, orders: "on" });
  return { ...t, vault, wake, account: new Account(t.env, t.client) };
}

const passes = (ms: number) => void vi.setSystemTime(Date.now() + ms);

describe("while E.SUN can't be logged in to", () => {
  /** Hours of failing logins while the orders are looked at every half minute */
  async function outage(hours: number) {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 21, 1) });
    const t = await withOrders();
    esun.overrides.set("/User/Login", () => new Response("<html>Maintenance</html>", { status: 503 }));
    for (let i = 0; i < hours * 120; i++, passes(30_000)) await t.client.orders().catch(() => undefined);
    return t;
  }

  it("an order can be cancelled a minute after it's back, also after an assistant has tried to all the while", async () => {
    const { env, account } = await outage(2);
    expect(esun.logins()).toBeLessThan(20);
    for (let i = 0; i < 20; i++, passes(20_000)) await expect(prepareCancel(env, ORIGIN, account, "A0001", "all")).rejects.toThrow(/try again in|HTTP 503/);
    expect(esun.logins()).toBeLessThan(30);
    esun.overrides.delete("/User/Login");
    passes(60_000);
    expect((await prepareCancel(env, ORIGIN, account, "A0001", "all")).ticket).toMatchObject({ kind: "cancel" });
  });

  it("what the owner presses goes through at once, and ends the wait for everything else", async () => {
    const { client, session } = await outage(1);
    esun.overrides.delete("/User/Login");
    await expect(client.orders()).rejects.toThrow(/The last login at E\.SUN didn't work, so the next one waits; try again in/);
    expect(await session.check("a press", 1, true)).toBeNull();
    await session.forget();
    expect((await client.orders()).data.length).toBeGreaterThan(0);
  });

  it("an order the owner has said yes to is sent once it's back", async () => {
    const { env, account, client, session } = await withOrders();
    vi.useFakeTimers({ toFake: ["Date"] });
    const p = await preparePlace(env, ORIGIN, account, BUY);
    await session.forget();
    esun.overrides.set("/User/Login", () => new Response("", { status: 503 }));
    await expect(account.balance()).rejects.toThrow(/503/);
    await expect(client.orders()).rejects.toThrow(/so the next one waits/);
    esun.overrides.delete("/User/Login");
    expect((await execute(env, account, p.id)).status).toBe("sent");
  });

  it("a cancel that joins a login which has to wait tries for itself", async () => {
    const { client } = await outage(1);
    esun.overrides.delete("/User/Login");
    const [usual, cancel] = await Promise.allSettled([client.balance(), client.orders("cancel")]);
    expect([usual.status, cancel.status]).toEqual(["rejected", "fulfilled"]);
  });
});

describe("a login E.SUN refused", () => {
  const says = (code: string, message = "refused", status = 400) => esun.overrides.set("/User/Login", () => Response.json({ error: { code, message } }, { status }));
  const restarted = (t: Awaited<ReturnType<typeof setup>>) => new EsunSession({ storage: t.storage } as unknown as DurableObjectState, t.env);

  it("isn't tried again by itself, whoever asks for what, also after a restart", async () => {
    const t = await setup();
    says("AGA0000", "login error");
    const refused = { ok: false, code: "LOGIN_REFUSED", error: expect.stringContaining("login error (AGA0000)"), maybeSent: false };
    expect(await Promise.all([t.session.call("balance", []), t.session.call("orders", [])])).toEqual([refused, refused]);
    const order = { apCode: "1", trade: "0", buySell: "B", stockNo: "2884", quantity: "1", priceFlag: "0", price: "30.5", bsFlag: "R" };
    for (const session of [t.session, restarted(t)]) {
      expect(await session.call("inventories", [])).toEqual(refused);
      expect(await session.call("streamUrl", [true])).toEqual(refused);
      expect(await session.call("placeOrder", [order, "", 1])).toEqual(refused);
      expect(await session.marketDataToken(true)).toEqual(refused);
      // Not the owner's button either, when it was pressed before and only its answer is wanted
      expect(await session.check("an earlier press", 1)).toEqual({ message: "login error", code: "AGA0000" });
    }
    expect(esun.calls.map((c) => c.path)).toEqual(["/User/Login"]);
  });

  it("is tried again once for each time the owner asks, and forgotten when it works", async () => {
    const t = await setup();
    says("AGA0000");
    await t.session.reconfigure("saved", 1);
    esun.overrides.set("/User/Login", () => new Response("<html>Bad gateway</html>", { status: 502 }));
    expect(await restarted(t).check("one", 1, true)).toEqual({ message: "E.SUN answered HTTP 502" });
    // The outage said nothing about the password, so it still counts as refused
    expect(await t.session.call("balance", [])).toMatchObject({ code: "LOGIN_REFUSED" });
    expect(esun.logins()).toBe(2);
    says("AGA0002", "Invalid IP");
    expect(await t.session.check("two", 1, true)).toEqual({ message: "Invalid IP", code: "AGA0002" });
    expect(await t.session.call("balance", [])).toMatchObject({ code: "LOGIN_REFUSED" });
    esun.overrides.delete("/User/Login");
    expect(await t.session.check("three", 1, true)).toBeNull();
    expect(esun.logins()).toBe(4);
    const later = restarted(t);
    await t.storage.delete("session");
    expect((await later.call("balance", [])).ok).toBe(true);
    expect(esun.logins()).toBe(5);
  });

  it("isn't tried again when the owner asked about another one", async () => {
    const { env, session } = await setup();
    says("AGA0000", "the first");
    await session.reconfigure("saved", 1);
    says("AGA0000", "the second");
    // Saved and refused in another window, before the question about the first arrives
    await saveCredentials(env, { ...CREDS, password: "wrong too" });
    await session.reconfigure("saved", 2);
    for (let i = 0; i < 2; i++) expect(await session.check("an earlier page", 1, true)).toEqual({ message: "the second", code: "AGA0000" });
    expect(esun.logins()).toBe(2);
    await session.check("a new page", 2, true);
    expect(esun.logins()).toBe(3);
  });

  it("isn't tried by a call that read it before another one was saved", async () => {
    const { env, session } = await setup();
    const vault = vaultFor(env);
    const { credentials } = vault;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    vault.credentials = async () => {
      vault.credentials = credentials;
      const first = await credentials.call(vault);
      await held;
      return first;
    };
    const late = session.call("balance", []);
    says("AGA0000");
    await session.reconfigure("saved", 1);
    esun.overrides.delete("/User/Login");
    await saveCredentials(env, { ...CREDS, password: "right" });
    expect(await session.reconfigure("saved", 2)).toBeNull();
    release();
    expect(await late).toMatchObject({ ok: false, code: "KEY_CHANGED" });
    expect(esun.logins()).toBe(2);
    expect((await session.call("balance", [])).ok).toBe(true);
  });

  it("stays refused when the one before is removed late", async () => {
    const { env, session } = await setup();
    says("AGA0000");
    await saveCredentials(env, { ...CREDS, password: "wrong" });
    await session.reconfigure("saved", 2);
    await session.forget();
    expect(await session.call("balance", [])).toMatchObject({ ok: false, code: "LOGIN_REFUSED" });
    expect(esun.logins()).toBe(1);
  });

  it("doesn't count as refused when a 401 breaks off", async () => {
    const { session } = await setup();
    esun.overrides.set("/User/Login", () => new Response(new ReadableStream({ start: (c) => c.error(new Error("connection lost")) }), { status: 401 }));
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let i = 0; i < 2; i++, passes(60_000)) expect((await session.call("balance", [])).ok).toBe(false);
    expect(esun.logins()).toBe(2);
  });

  it.each(["before the order is sent", "when E.SUN no longer takes the token"])("costs an order nothing: %s", async (when) => {
    const { env, session, vault, account } = await withOrders();
    const p = await preparePlace(env, ORIGIN, account, BUY);
    if (when.startsWith("before")) await session.forget();
    else esun.overrides.set("/trade/order", () => new Response("", { status: 401 }));
    says("AGA0000", "login error");
    const before = esun.logins();
    const out = await execute(env, account, p.id);
    expect(out).toMatchObject({ status: "failed", message: expect.stringMatching(/login error \(AGA0000\).* It changed nothing at E\.SUN\. Check the E\.SUN login/) });
    expect((await vault.budget()).usedTwd).toBe(0);
    expect(esun.logins()).toBe(before + 1);
    expect((await session.call("balance", [])).ok).toBe(false);
    expect(esun.logins()).toBe(before + 1);
  });

  it("doesn't hold back a login saved after it, and is no answer about that one", async () => {
    const { env, session } = await setup();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    esun.overrides.set("/User/Login", async () => {
      if (esun.logins() === 1) await held;
      return Response.json({ error: { code: "AGA0000", message: esun.logins() === 2 ? "the new one" : "?" } }, { status: 400 });
    });
    const old = session.call("balance", []);
    await until(() => esun.logins() === 1);
    await saveCredentials(env, { ...CREDS, password: "newpw" });
    expect(await session.reconfigure("saved", 2)).toEqual({ message: "the new one", code: "AGA0000" });
    release();
    await old;
    // The old one's late refusal doesn't stand in for the new one's
    expect(await session.call("balance", [])).toMatchObject({ code: "LOGIN_REFUSED", error: expect.stringContaining("the new one") });
    expect(esun.logins()).toBe(2);
    await saveCredentials(env, { ...CREDS, password: "right" });
    esun.overrides.delete("/User/Login");
    expect((await session.call("balance", [])).ok).toBe(true);
  });

  it.each([
    ["AGA0000", 400, 1],
    // Documented as another reason, or never seen: a wrong password may be among them
    ["AGA0010", 400, 1],
    ["AGA0012", 400, 1],
    ["AGA0099", 400, 1],
    ["ZZZ1234", 401, 1],
    // The address, the request, too many logins, or out of order
    ["AGA0002", 400, 3],
    ["AGA0005", 400, 3],
    ["AWA0005", 401, 3],
    ["AGR0000", 429, 3],
    ["AG00004", 400, 3],
    ["AGA0000", 502, 3],
  ])("%s with HTTP %i leads to %i logins for three reads, a minute apart", async (code, status, logins) => {
    const { session } = await setup();
    says(code, "no", status);
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let i = 0; i < 3; i++, passes(60_000)) expect((await session.call("balance", [])).ok).toBe(false);
    expect(esun.logins()).toBe(logins);
  });

  it("counts as refused when E.SUN answers 401 without a word, but not when something in front of it answers", async () => {
    for (const [body, status, logins] of [["", 401, 1], ["", 403, 2], ["<html>Unauthorized</html>", 401, 2], [`{"error":{"code":16,"message":"Unauthorized"}}`, 401, 2], ["<html>Maintenance</html>", 503, 2]] as const) {
      const { session } = await setup();
      const before = esun.logins();
      esun.overrides.set("/User/Login", () => new Response(body, { status }));
      vi.useFakeTimers({ toFake: ["Date"] });
      for (let i = 0; i < 2; i++, passes(60_000)) await session.call("balance", []);
      expect(esun.logins() - before, `${status} ${body}`).toBe(logins);
      if (logins === 1) expect(await session.check("a press", 1)).toEqual({ message: "E.SUN refused the login", code: "HTTP 401" });
    }
  });
});

describe("demo mode over a real login", () => {
  it("never asks the real account, and leaves its login, settings, limits and waiting orders as they were", async () => {
    const { env, account, vault, client, wake } = await withOrders();
    await saveCredentials(env, PRODUCTION);
    await vault.saveSettings({ orders: "on", dailyLimitTwd: 80_000 });
    expect((await execute(env, account, (await preparePlace(env, ORIGIN, account, { ...BUY, shares: 1000 })).id)).status).toBe("sent");
    const waiting = await preparePlace(env, ORIGIN, account, { ...BUY, shares: 1000 });
    const before = structuredClone([await vault.credentials(), await vault.settings(), await vault.budget("real")]);
    const asked = esun.calls.length;
    const woken = wake.mock.calls.length;

    env.ESUN_DEMO = "1";
    const demo = accountFor(env);
    expect(await vaultOf(env).settings()).toMatchObject({ orders: "off", confirm: DEFAULT_SETTINGS.confirm });
    await vaultOf(env).saveSettings({ orders: "on", dailyLimitTwd: 500_000, perOrderLimitTwd: 500_000, confirm: "chat" });
    expect((await execute(env, demo, (await preparePlace(env, ORIGIN, demo, BUY)).id)).status).toBe("sent");
    const kept = await preparePlace(env, ORIGIN, demo, BUY);
    expect((await execute(env, demo, waiting.id)).status).toBe("refused");
    await vaultOf(env).clearCredentials();
    expect(esun.calls).toHaveLength(asked);
    expect(wake).toHaveBeenCalledTimes(woken);

    delete env.ESUN_DEMO;
    expect([await vault.credentials(), await vault.settings(), await vault.budget("real")]).toEqual(before);
    expect((await execute(env, account, kept.id)).status).toBe("refused");
    expect((await execute(env, account, waiting.id)).status).toBe("sent");
    expect((await client.orders()).data.length).toBeGreaterThan(0);
  });

  it("on the owner's own computer stays in the demo folder's vault", () => {
    const env = testEnv({ ESUN_DEMO: "1", OWN_COMPUTER: true } as unknown as Partial<Env>);
    expect(vaultOf(env)).toBe(env.VAULT.get(env.VAULT.idFromName("owner")));
  });
});

describe("a key replaced or removed meanwhile", () => {
  it("cancels the orders waiting for confirmation", async () => {
    const { env, account } = await withOrders();
    const p = await preparePlace(env, ORIGIN, account, BUY);
    expect(p.description).toContain("simulation (practice) environment");
    await saveCredentials(env, PRODUCTION);
    const out = await execute(env, account, p.id);
    expect(out.status).toBe("refused");
    expect(out.message).toContain("so it wasn't sent to E.SUN");
    expect(esun.calls.some((c) => c.path === "/trade/order")).toBe(false);
    expect((await preparePlace(env, ORIGIN, account, BUY)).description).toContain("production: real money");
  });

  it("refuses an order confirmed just before", async () => {
    const { env, account, vault, wake } = await withOrders();
    const p = await preparePlace(env, ORIGIN, account, BUY);
    const reserve = vault.reserveOrder.bind(vault);
    vault.reserveOrder = async (...args) => {
      const booked = await reserve(...args);
      await saveCredentials(env, PRODUCTION);
      return booked;
    };
    const out = await execute(env, account, p.id);
    expect(out.status).toBe("refused");
    expect(out.message).toContain("key was changed");
    expect(out.message).not.toContain("E.SUN refused");
    expect(esun.calls.some((c) => c.path === "/trade/order")).toBe(false);
    expect((await vault.budget("practice")).usedTwd).toBe(0);
    expect(wake).not.toHaveBeenCalled();
  });

  it("refuses an order prepared while it was being saved", async () => {
    const { env, account, vault } = await withOrders();
    const create = vault.createTicket.bind(vault);
    vault.createTicket = async (...args) => {
      await saveCredentials(env, PRODUCTION);
      return create(...args);
    };
    const p = await preparePlace(env, ORIGIN, account, BUY);
    expect((await execute(env, account, p.id)).status).toBe("refused");
    expect(esun.calls.some((c) => c.path === "/trade/order")).toBe(false);
  });

  it("doesn't send an order again with the new key after a refused token", async () => {
    const { env, client } = await withOrders();
    esun.overrides.set("/trade/order", async () => {
      await saveCredentials(env, PRODUCTION);
      return new Response("", { status: 401 });
    });
    const order = { apCode: "1", trade: "0", buySell: "B", stockNo: "2884", quantity: "1", priceFlag: "0", price: "30.5", bsFlag: "R" } as const;
    await expect(client.placeOrder(order, "", 1)).rejects.toMatchObject({ code: "KEY_CHANGED", maybeSent: false });
    expect(esun.calls.filter((c) => c.path === "/trade/order")).toHaveLength(1);
  });

  it("never signs a request with one key and sends the other's token", async () => {
    const seen = watchKeys();
    const { env, session } = await setup();
    await session.call("balance", []);
    const credentials = vaultFor(env).credentials.bind(vaultFor(env));
    for (const nth of [1, 2, 3]) {
      seen.length = 0;
      await saveCredentials(env, CREDS);
      let asked = 0;
      vaultFor(env).credentials = async () => {
        const c = await credentials();
        if (++asked === nth) await saveCredentials(env, PRODUCTION);
        return c;
      };
      await session.call("balance", []);
      vaultFor(env).credentials = credentials;
      for (const r of seen.filter((x) => x.path !== "/User/Login")) {
        expect(r.token).toBe(`Bearer token-of-${r.key}`);
        expect(r.host).toBe(new URL(r.key === "prodkey" ? PRODUCTION.entry : CREDS.entry).host);
      }
      expect(seen.some((r) => r.path === "/user/BankBalance")).toBe(true);
    }
  });

  it("doesn't change whose money an answer is about: that's the key it was asked with", async () => {
    const { env, account } = await withOrders();
    const read = "/inventory/inventories";
    esun.overrides.set(read, async () => {
      await saveCredentials(env, PRODUCTION);
      return answer(read)();
    });
    const { money, data } = await account.inventories();
    expect([money, data[0]!.stkNo]).toEqual(["practice", "2884"]);
    esun.overrides.delete(read);
    // The practice account's answer wasn't kept for the new key
    expect((await account.inventories()).money).toBe("real");
    expect((await account.inventories()).money).toBe("real");
    expect(esun.calls.filter((c) => c.path === read)).toHaveLength(2);
  });

  it("makes an answer the new account's when the refused one is asked for again with the new key", async () => {
    const { env, account } = await withOrders();
    let asked = 0;
    esun.overrides.set("/user/BankBalance", async () => {
      if (++asked > 1) return answer("/user/BankBalance")();
      await saveCredentials(env, PRODUCTION);
      return new Response("", { status: 401 });
    });
    expect((await account.balance()).money).toBe("real");
    expect(asked).toBe(2);
  });

  it("leaves no login behind once it's removed", async () => {
    const { env, storage, session } = await setup();
    const seal = Sealer.prototype.seal;
    const spy = vi.spyOn(Sealer.prototype, "seal").mockImplementation(async function (this: Sealer, name: string, value: unknown) {
      const sealed = await seal.call(this, name, value);
      if (name === "esun-session") {
        await vaultFor(env).clearCredentials();
        await session.forget();
      }
      return sealed;
    });
    await session.call("balance", []);
    spy.mockRestore();
    expect(await storage.get("session")).toBeUndefined();
  });

  it("leaves no login behind when a call had just read the removed key", async () => {
    const { env, storage, session } = await setup();
    const vault = vaultFor(env);
    const credentials = vault.credentials.bind(vault);
    let first = true;
    vault.credentials = async () => {
      const c = await credentials();
      if (first) {
        first = false;
        await vault.clearCredentials();
        await session.forget();
      }
      return c;
    };
    await session.call("balance", []);
    expect(await storage.get("session")).toBeUndefined();
  });

  it("leaves no market-data token behind once it's removed", async () => {
    const { env, storage, session } = await setup();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let asked = false;
    esun.overrides.set("/RealtimeUsage/SdkToken", () => Response.json({ provider: "esun", payload: "P" }));
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (!url.startsWith("https://api.fugle.tw/")) return esun.fetch(url, init);
      asked = true;
      await held;
      return Response.json({ token: "MDTOKEN" });
    });
    const asking = session.marketDataToken();
    await until(() => asked);
    await vaultFor(env).clearCredentials();
    await session.forget();
    release();
    await asking;
    expect(await storage.get("market-token")).toBeUndefined();
  });
});

describe("a 401 that isn't about the token", () => {
  it.each(["AWA0001", "AWA0004", "AWA0005"])("%s doesn't use up logins", async (code) => {
    const { client } = await setup();
    esun.overrides.set("/user/BankBalance", () => Response.json({ error: { code, message: "refused" } }, { status: 401 }));
    for (let i = 0; i < 12; i++) await expect(client.balance()).rejects.toMatchObject({ code });
    expect(esun.logins()).toBe(1);
  });

  it("doesn't send an order again", async () => {
    const { client } = await setup();
    esun.overrides.set("/trade/order", () => Response.json({ error: { code: "AWA0005", message: "Invalid Timestamp" } }, { status: 401 }));
    await expect(client.placeOrder({ apCode: "1", trade: "0", buySell: "B", stockNo: "2884", quantity: "1", priceFlag: "0", price: "30.5", bsFlag: "R" }, "", 1)).rejects.toMatchObject({ code: "AWA0005", maybeSent: false });
    expect(esun.calls.filter((c) => c.path === "/trade/order")).toHaveLength(1);
    expect(esun.logins()).toBe(1);
  });
});

describe("the market-data token", () => {
  it("is E.SUN's grant exchanged at Fugle, and kept", async () => {
    const { client } = await setup();
    esun.overrides.set("/RealtimeUsage/SdkToken", () => Response.json({ provider: "esun", payload: "P" }));
    const fugle: string[] = [];
    const base = esun.fetch.getMockImplementation()!;
    esun.fetch.mockImplementation(async (url: string, init: RequestInit) => {
      if (url.startsWith("https://api.fugle.tw/")) {
        fugle.push(String(init.body));
        return Response.json({ token: "MDTOKEN" });
      }
      return base(url, init);
    });
    expect(await client.marketDataToken()).toBe("MDTOKEN");
    expect(await client.marketDataToken()).toBe("MDTOKEN");
    expect(fugle).toEqual(['{"provider":"esun","payload":"P"}']);
    await client.marketDataToken(true);
    expect(fugle).toHaveLength(2);
    expect(esun.calls.find((c) => c.path === "/RealtimeUsage/SdkToken")!.body).toBe("{}");
  });
});
