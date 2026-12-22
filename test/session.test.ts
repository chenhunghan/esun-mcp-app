import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveCredentials, type Credentials } from "../src/credentials.js";
import type { Env } from "../src/env.js";
import { NotConfiguredError } from "../src/esun/client.js";
import { toBase64 } from "../src/esun/sign.js";
import { EsunSession, SessionClient } from "../src/session.js";
import { MemoryStorage } from "./support/memory-storage.js";
import { testEnv } from "./support/env.js";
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
afterEach(() => vi.unstubAllGlobals());

async function setup(creds: Credentials | null = CREDS) {
  const env = testEnv();
  if (creds) await saveCredentials(env, creds);
  const storage = new MemoryStorage();
  const session = new EsunSession({ storage } as unknown as DurableObjectState, env);
  (env as unknown as { ESUN: unknown }).ESUN = { idFromName: () => "owner", get: () => session };
  return { env: env as Env, storage, session, client: new SessionClient(env) };
}

describe("the E.SUN session", () => {
  it("logs in once for calls that arrive together, and reads", async () => {
    const { client } = await setup();
    const [holdings, orders] = await Promise.all([client.inventories(), client.orders()]);
    expect(esun.logins()).toBe(1);
    expect(holdings[0]!.stkNo).toBe("2884");
    expect(orders.length).toBeGreaterThan(0);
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
    const testing = session.reconfigure();
    await until(() => esun.logins() === 2).catch(() => undefined);
    release();
    expect(await testing).toBeNull();
    await reading;
    const passwords = esun.calls.filter((c) => c.path === "/User/Login").map((c) => (JSON.parse(c.body!) as { password: string }).password);
    expect(passwords).toEqual(["fakepw", "newpw"]);
  });

  it("signs orders with the certificate and E.SUN's view of our address", async () => {
    const { client } = await setup();
    const r = await client.placeOrder({ apCode: "1", trade: "0", buySell: "B", stockNo: "2884", quantity: "1", priceFlag: "0", price: "30.5", bsFlag: "R" }, "m");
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
    await client.placeOrder({ apCode: "1", trade: "0", buySell: "B", stockNo: "2884", quantity: "1", priceFlag: "0", price: "36", bsFlag: "R" }, "");
    const sent = esun.calls.find((c) => c.path === "/trade/order")!;
    expect((JSON.parse(sent.body!) as { plaintext: string }).plaintext).toMatch(/^FAJ_S_99900001111_0_0_N_/);
  });

  it("won't sign with a certificate of another person", async () => {
    const { client } = await setup({ ...CREDS, certificateCN: "B987654321" });
    await expect(client.placeOrder({ apCode: "1", trade: "0", buySell: "B", stockNo: "2884", quantity: "1", priceFlag: "0", price: "30.5", bsFlag: "R" }, "")).rejects.toMatchObject({
      code: "A00003",
      maybeSent: false,
    });
    expect(esun.calls.some((c) => c.path === "/trade/order")).toBe(false);
  });

  it("never sends an order twice when the answer is lost", async () => {
    const { client } = await setup();
    esun.overrides.set("/trade/order", () => new Response("bad gateway", { status: 502 }));
    await expect(client.placeOrder({ apCode: "1", trade: "0", buySell: "B", stockNo: "2884", quantity: "1", priceFlag: "0", price: "30.5", bsFlag: "R" }, "")).rejects.toMatchObject({
      maybeSent: true,
    });
    expect(esun.calls.filter((c) => c.path === "/trade/order")).toHaveLength(1);
  });

  it("treats a non-zero return code as unconfirmed", async () => {
    const { client } = await setup();
    esun.overrides.set("/trade/order", () => Response.json({ data: { ordDate: "20241231", ordTime: "0930", ordType: "2", ordno: "", retcode: "9999", retmsg: "rejected", workDate: "20241231" } }));
    await expect(client.placeOrder({ apCode: "1", trade: "0", buySell: "B", stockNo: "2884", quantity: "1", priceFlag: "0", price: "30.5", bsFlag: "R" }, "")).rejects.toMatchObject({
      code: "9999",
      maybeSent: true,
    });
  });

  it("stops logging in when E.SUN's login limit is near", async () => {
    const { session } = await setup();
    for (let i = 0; i < 8; i++) expect(await session.reconfigure()).toBeNull();
    expect(await session.reconfigure()).toMatch(/Too many E.SUN logins/);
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
