import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { saveCredentials } from "../src/credentials.js";
import type { Env } from "../src/env.js";
import { EsunApi } from "../src/esun/api.js";
import * as convert from "../src/esun/convert.js";
import { toOrderObject, toOrderRef, type OrderRequest } from "../src/esun/rules.js";
import { cancelPlaintext, changePricePlaintext, importSigningKey, newOrderPlaintext, orderTime, requestSignature, signPlaintext, toBase64 } from "../src/esun/sign.js";
import type { OrderObject, OrderRef } from "../src/esun/types.js";
import { EsunSession, SessionClient } from "../src/session.js";
import { runSurvey, sealSurvey, type Observation, type SurveyReport } from "../scripts/survey.js";
import { BEHAVIOURS, BUSINESS_ERRORS, SERVER_ERRORS, type ServerErrorCode } from "./emulator/behaviours.js";
import { EsunEmulator } from "./emulator/emulator.js";
import { FAKE_ACCOUNT as ACCOUNT } from "./emulator/serve.js";
import { testEnv } from "./support/env.js";
import { pemToDer } from "./support/esun-vectors.js";
import { MemoryStorage } from "./support/memory-storage.js";

const HOST = "https://esuntradingapi-simulation.esunsec.com.tw/api/v1";
/** A Tuesday, 10:00 in Taiwan */
const TRADING = Date.UTC(2026, 11, 22, 2, 0, 0);
const EVENING = Date.UTC(2026, 11, 22, 12, 0, 0);
/** 14:58 in Taiwan */
const AFTER_CLOSE = Date.UTC(2026, 11, 22, 6, 58, 0);
const BUY: OrderRequest = { symbol: "2884", side: "buy", shares: 3000, price: 36, session: "regular", timeInForce: "ROD", trade: "cash" };

const key = await importSigningKey(pemToDer("key.pem"));

function setup(at = TRADING) {
  let now = at;
  const emulator = new EsunEmulator({ ...ACCOUNT, now: () => now });
  const api = new EsunApi({ entry: HOST, apiKey: ACCOUNT.apiKey, apiSecret: ACCOUNT.apiSecret, fetch: emulator.fetch as typeof fetch, now: () => now });
  const login = () => api.login(ACCOUNT.account, ACCOUNT.password);
  const signed = async (path: string, plaintext: string, certificate = ACCOUNT.certificate) => {
    const { token } = await login();
    return api.post(token, path, { memo: "", plaintext, signature: await signPlaintext(plaintext, key, certificate) });
  };
  const from = { acct: ACCOUNT.acct, ip: "203.0.113.7" };
  const place = (order: Partial<OrderObject> = {}, sender = from) => signed("/trade/order", newOrderPlaintext({ ...toOrderObject(BUY, 1000), ...order }, orderTime(now), sender));
  const only = () => convert.orderResults({ orderResults: emulator.orders.map((o) => (emulator as unknown as { row(o: unknown): unknown }).row(o)) }, () => 1000)[0]!;
  const cancel = (ref: OrderRef, n = 0) => signed("/trade/modifyVolume", cancelPlaintext(ref, n, orderTime(now), from));
  const reprice = (ref: OrderRef, price: number) => signed("/trade/modifyPrice", changePricePlaintext(ref, { price }, orderTime(now), from));
  const read = async (path: string) => api.get((await login()).token, path);
  /** A signed read with its parts replaceable */
  const raw = async (o: { key?: string; secret?: string; timestamp?: string; nonce?: string; drop?: string }) => {
    const { token } = await login();
    const h: Record<string, string> = { key: o.key ?? ACCOUNT.apiKey, timestamp: o.timestamp ?? String(Math.floor(now / 1000)), nonce: o.nonce ?? "abcdefghij", vendor: "FG", sdk_version: "2.2.0", authorization: `Bearer ${token}` };
    h.signature = await requestSignature(h.key!, o.secret ?? ACCOUNT.apiSecret, h.timestamp!, h.nonce!, "/user/TradeStatus", "");
    if (o.drop) delete h[o.drop];
    const res = await emulator.fetch(`${HOST}/user/TradeStatus`, { headers: h });
    return { status: res.status, body: (await res.json()) as { error?: { code: string } } };
  };
  return { emulator, api, login, place, only, cancel, reprice, read, raw, pass: (ms: number) => (now += ms) };
}
type Setup = ReturnType<typeof setup>;

const days = (n: number) => `queryStarted=${new Date(TRADING - n * 86_400_000).toISOString().slice(0, 10)}&queryEnded=2026-12-22`;
const repeat = async (n: number, f: () => Promise<unknown>) => {
  for (let i = 0; i < n; i++) await f();
};

/** For every code, a request that E.SUN answers with it (as far as we know: see behaviours.ts) */
const TRIGGERS: Record<ServerErrorCode, (s: Setup) => Promise<unknown>> = {
  AG00000: (s) => s.place({ quantity: "500" }),
  AG00001: (s) => (s.pass(200 * 365 * 86_400_000), s.place()),
  AG00003: (s) => s.place().then(() => s.cancel({ ...toOrderRef(s.only()), ordNo: "ZZZZZ" })),
  AG00004: (s) => ((s.emulator.conditions.suspended = true), s.place()),
  AG00005: async (s) => (await s.place(), await s.cancel(toOrderRef(s.only())), s.cancel(toOrderRef(s.only()))),
  AG00006: async (s) => ((s.emulator.conditions.tradingDay = false), await s.place(), s.reprice(toOrderRef(s.only()), 37)),
  AGA0000: (s) => s.api.login(ACCOUNT.account, "wrong"),
  AGA0001: (s) => ((s.emulator.conditions.documentedCodes = true), s.raw({ drop: "signature" })),
  AGA0002: (s) => ((s.emulator.conditions.allowlist = ["198.51.100.0/24"]), s.login()),
  AGA0003: (s) => s.raw({ secret: "wrong" }),
  AGA0004: async (s) => (await s.raw({}), s.raw({})),
  AGA0005: (s) => ((s.emulator.conditions.documentedCodes = true), s.raw({ timestamp: String(TRADING / 1000 - 20) })),
  AGA0006: (s) => s.raw({ key: "0000000000000000" }),
  AGA0007: (s) => ((s.emulator.conditions.keyDeleted = true), s.login()),
  AGA0008: (s) => ((s.emulator.conditions.scope = "C"), s.place()),
  AGA0009: (s) => ((s.emulator.conditions.apiAllowed = false), s.read("/user/TradeStatus")),
  AGA0010: (s) => ((s.emulator.conditions.loginAllowed = false), s.login()),
  AGA0011: (s) => ((s.emulator.conditions.accountTypeAllowed = false), s.login()),
  AGA0012: (s) => ((s.emulator.conditions.keyOfOther = true), s.login()),
  AGR0000: (s) => repeat(11, s.login),
  AGR0001: async (s) => {
    const { token } = await s.login();
    const body = { memo: "", plaintext: "x", signature: "x" };
    await repeat(2001, () => (s.pass(60), s.api.post(token, "/trade/order", body).catch((e: { code: string }) => (e.code === "AW00001" ? null : Promise.reject(e)))));
  },
  AGR0002: async (s) => {
    const { token } = await s.login();
    await repeat(21, () => s.api.post(token, "/trade/order", { memo: "", plaintext: "x", signature: "x" }).catch((e: { code: string }) => (e.code === "AW00001" ? null : Promise.reject(e))));
  },
  AGR0003: async (s) => {
    const { token } = await s.login();
    await repeat(2, () => s.api.get(token, "/user/BankBalance"));
  },
  AGR0004: (s) => repeat(301, () => (s.pass(7_000), s.login())),
  AGR0005: async (s) => {
    const { token } = await s.login();
    await repeat(13, () => s.api.get(token, "/trade/orderResult"));
  },
  AGR0006: async (s) => {
    const { token } = await s.login();
    await repeat(4, () => s.api.get(token, "/inventory/settlements"));
  },
  AWA0001: (s) => s.raw({ drop: "vendor" }),
  AWA0004: (s) => s.raw({ nonce: "a".repeat(64) }),
  AWA0005: (s) => s.raw({ timestamp: "now" }),
  AW00000: (s) => s.read("/trade/orderResultHistory?market=0&queryStarted=2026-13-45&queryEnded=2026-12-22"),
  AW00001: (s) => s.place({}, { acct: "", ip: "203.0.113.7" }),
  AW00002: (s) => s.read(`/inventory/transactions?queryType=0&${days(200)}`),
  AW00003: (s) => s.read(`/trade/orderResultHistory?market=0&${days(200)}`),
  LOT0513: (s) => ((s.emulator.conditions.checksPrices = true), s.place({ price: "36.03" })),
};

describe("the emulator's ledger", () => {
  // Copied from E.SUN's docs, trading/reference/error_codes, 2026-12-22, less the codes its SDK raises itself
  const DOCUMENTED =
    "AG00000 AG00001 AG00003 AG00004 AG00005 AG00006 AGA0000 AGA0001 AGA0002 AGA0003 AGA0004 AGA0005 AGA0006 AGA0007 AGA0008 AGA0009 AGA0010 AGA0011 AGA0012 AGR0000 AGR0001 AGR0002 AGR0003 AGR0004 AGR0005 AGR0006 AWA0001 AWA0004 AWA0005 AW00000 AW00001 AW00002 AW00003 LOT0513";

  it("has every server code E.SUN documents, and says how each claim is known", () => {
    expect(Object.keys(SERVER_ERRORS).sort()).toEqual(DOCUMENTED.split(" ").sort());
    const known = ["observed", "sdk", "documented", "assumed"];
    for (const e of Object.values(SERVER_ERRORS)) expect([known.includes(e.triggerFrom), known.includes(e.statusFrom)]).toEqual([true, true]);
    for (const b of Object.values(BEHAVIOURS)) expect(known).toContain(b.from);
  });

  // One of them sends 2,000 signed orders first
  it.each(Object.keys(TRIGGERS) as ServerErrorCode[])("answers %s", { timeout: 30_000 }, async (code) => {
    const s = setup();
    await TRIGGERS[code](s).catch((e: { code?: string }) => expect(e.code).toBe(code));
    expect([...s.emulator.refused]).toContain(code);
  });
});

describe("what E.SUN's docs don't say", () => {
  const session = (apCode: OrderObject["apCode"], quantity: string) => ({ apCode, quantity });
  const refusal = (which: keyof typeof BUSINESS_ERRORS) => ({ ...BUSINESS_ERRORS[which].answer, maybeSent: false });

  it("refuses an unknown stock, no quantity and a closed session with codes of digits", async () => {
    await expect(setup().place({ stockNo: "9998" })).rejects.toMatchObject(refusal("unknown stock"));
    await expect(setup().place({ quantity: "0" })).rejects.toMatchObject(refusal("no quantity"));
    await expect(setup(AFTER_CLOSE).place(session("5", "100"))).rejects.toMatchObject(refusal("session closed"));
    await expect(setup(EVENING).place(session("5", "100"))).resolves.toBeDefined();
    await expect(setup(EVENING).place()).resolves.toBeDefined();
  });

  it("leaves an order in doubt when the answer isn't JSON", async () => {
    const s = setup();
    await expect(s.api.post((await s.login()).token, "/trade/order", {})).rejects.toMatchObject({ maybeSent: true });
  });

  it("makes two orders of the same signed bytes", async () => {
    const s = setup();
    const plaintext = newOrderPlaintext(toOrderObject(BUY, 1000), orderTime(TRADING), { acct: ACCOUNT.acct, ip: "" });
    const body = { memo: "", plaintext, signature: await signPlaintext(plaintext, key, ACCOUNT.certificate) };
    const { token } = await s.login();
    await s.api.post(token, "/trade/order", body);
    await s.api.post(token, "/trade/order", body);
    expect(s.emulator.orders).toHaveLength(2);
  });

  it("fills an emerging-board order at once, and our client reads it", async () => {
    const s = setup();
    const heard: ReturnType<typeof convert.wsMessage>[] = [];
    const frames: string[] = [];
    s.emulator.connect(`wss://x/ws?token=${encodeURIComponent((await s.login()).token)}`, (f) => frames.push(f));
    await s.place(session("4", "1000"));
    for (const f of frames.slice(1)) heard.push(convert.wsMessage(f));
    expect(heard).toMatchObject([
      { kind: "ACK", bsFlag: "", errMsg: "" },
      { kind: "MAT", matQty: "1000" },
    ]);
    expect(s.only()).toMatchObject({ matQtyShare: 1000, orgQtyShare: 0, celable: "2" });
  });
});

describe("our client against the emulator", () => {
  let emulator: EsunEmulator;
  let client: SessionClient;

  async function start(at: number) {
    vi.useFakeTimers({ now: at, toFake: ["Date"] });
    emulator = new EsunEmulator(ACCOUNT);
    vi.stubGlobal("fetch", vi.fn(emulator.fetch));
    const env = testEnv();
    await saveCredentials(env, { entry: HOST, environment: "simulation", apiKey: ACCOUNT.apiKey, apiSecret: ACCOUNT.apiSecret, account: ACCOUNT.account, password: ACCOUNT.password, keyPkcs8: toBase64(pemToDer("key.pem")), certificate: toBase64(ACCOUNT.certificate), certificateCN: ACCOUNT.nationalID });
    const session = new EsunSession({ storage: new MemoryStorage() } as unknown as DurableObjectState, env);
    (env as unknown as { ESUN: unknown }).ESUN = { idFromName: () => "owner", get: () => session };
    client = new SessionClient(env as Env);
  }
  beforeEach(() => start(TRADING));
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("reads everything", async () => {
    const practice = (data: unknown) => ({ money: "practice", data });
    expect(await client.inventories()).toEqual(practice([]));
    expect(await client.settlements()).toEqual(practice([]));
    expect(await client.transactions("3d")).toEqual(practice([]));
    expect((await client.balance()).data.availableBalance).toBe(500_000);
    expect((await client.marketStatus()).data.isTradingDay).toBe(true);
    expect((await client.tradeStatus()).data.tradeLimit).toBe(1_000_000);
    expect(await client.volumePerUnit("009999")).toEqual(practice(100));
  });

  it("places, changes, partly cancels and cancels an order", async () => {
    const placed = await client.placeOrder(toOrderObject(BUY, 1000), "", 1);
    expect(placed).toMatchObject({ retCode: "000000", ordType: "2" });
    const order = async () => (await client.orders()).data[0]!;
    await client.modifyPrice(toOrderRef(await order()), { price: 36.5 }, 1);
    expect((await order()).odPrice).toBe(36.5);
    await client.cancelQuantity(toOrderRef(await order()), 1, 1);
    expect(await order()).toMatchObject({ ordNo: placed.ordNo, celQtyShare: 1000, celable: "1" });
    await client.cancelQuantity(toOrderRef(await order()), 0, 1);
    expect(await order()).toMatchObject({ celQtyShare: 3000, celable: "2" });
    await expect(client.cancelQuantity(toOrderRef(await order()), 0, 1)).rejects.toMatchObject({ code: "AG00005", maybeSent: false });
  });

  it("cancels a pre-order by its pre-order number", async () => {
    await start(EVENING);
    await client.placeOrder(toOrderObject(BUY, 1000), "", 1);
    const [order] = (await client.orders()).data;
    expect(order).toMatchObject({ ordNo: "", ordStatus: "1" });
    await client.cancelQuantity(toOrderRef(order!), 0, 1);
    expect((await client.orders()).data[0]).toMatchObject({ celable: "2" });
  });

  it("sees fills, holdings and settlement", async () => {
    const frames: ReturnType<typeof convert.wsMessage>[] = [];
    const greeting: string[] = [];
    emulator.connect(await client.streamUrl(), (f) => {
      if (greeting.length === 0) greeting.push(f);
      else frames.push(convert.wsMessage(f));
    });
    const { ordNo } = await client.placeOrder(toOrderObject(BUY, 1000), "", 1);
    emulator.fill(ordNo, 2, 35.9);
    expect(frames).toMatchObject([
      { kind: "ACK", ordNo },
      { kind: "MAT", ordNo, matQty: "2000" },
    ]);
    expect((await client.orders()).data[0]).toMatchObject({ matQtyShare: 2000, avgPrice: 35.9 });
    expect((await client.transactions("0d")).data[0]).toMatchObject({ stkNo: "2884", qty: "2000" });
    expect((await client.inventories()).data[0]).toMatchObject({ stkNo: "2884", costQty: "2000" });
    expect((await client.settlements()).data[0]!.price).toBe("-71902");
  });

  it("logs in again when the token has expired", async () => {
    await client.marketStatus();
    vi.setSystemTime(TRADING + 1_000);
    emulator.conditions.tokenLifeMs = 60_000;
    (emulator as unknown as { tokens: Map<string, number> }).tokens.clear();
    expect((await client.marketStatus()).data.isTradingDay).toBe(true);
  });
});

describe("the survey", () => {
  const REAL = "test/fixtures/esun/survey.json";
  /** 2884's price limits on the days the real runs took place: their orders' prices come from them */
  const LIMITS: Record<string, { up: number; down: number }> = { "2026-12-22": { up: 42, down: 34.4 }, "2026-12-23": { up: 41.85, down: 34.25 } };
  const secrets = [ACCOUNT.password, ACCOUNT.apiKey, ACCOUNT.apiSecret, ACCOUNT.account, ACCOUNT.nationalID];

  /** Every field name in an answer's shape; a "?" marks one that only some rows have */
  const fieldNames = (shape: unknown): string[] => (typeof shape === "object" && shape !== null ? [...new Set(Object.entries(shape).flatMap(([k, v]) => (k === "of" || k === "[]" ? fieldNames(v) : [k.replace("?", ""), ...fieldNames(v)])))].sort() : []);

  async function survey(at: number, { emulator = new EsunEmulator(ACCOUNT), keepOne = false } = {}): Promise<SurveyReport> {
    vi.useFakeTimers({ now: at, toFake: ["Date"] });
    try {
      // The real run is paced to stay inside E.SUN's limits; this one isn't
      (emulator as unknown as { count(): void }).count = () => undefined;
      const webSocket = (url: string) => {
        const target = new EventTarget() as EventTarget & { close(): void };
        target.close = () => undefined;
        queueMicrotask(() => {
          emulator.connect(url, (data) => target.dispatchEvent(new MessageEvent("message", { data })));
          target.dispatchEvent(new Event("open"));
        });
        return target as unknown as WebSocket;
      };
      return await runSurvey({ ...ACCOUNT, entry: HOST, fugleBase: "https://api.fugle.tw/marketdata", signingKey: key, keepOne, pace: 0, log: () => undefined, secrets, fetch: emulator.fetch as typeof fetch, webSocket });
    } finally {
      vi.useRealTimers();
    }
  }

  it("runs to the end in and outside trading hours, and keeps no secrets", async () => {
    for (const at of [TRADING, EVENING]) {
      const r = await survey(at);
      expect(r.fatal).toBeUndefined();
      expect(r.observations.find((x) => x.id === "buy at a limit price")).toMatchObject({ status: 200, code: "000000" });
      expect(r.observations.find((x) => x.id === "no account number")).toMatchObject({ status: 400, code: "AW00001" });
      expect(r.stream.length).toBeGreaterThan(5);
      const text = sealSurvey(r, secrets);
      for (const s of [...secrets, ACCOUNT.acct, "203.0.113.7", "eyJhbGci"]) expect(text, s).not.toContain(s);
    }
  });

  it("leaves one pre-order when asked, and the next run finds it", async () => {
    const emulator = new EsunEmulator(ACCOUNT);
    await survey(EVENING, { emulator, keepOne: true });
    const left = () => emulator.orders.filter((o) => o.cancelled + o.filled < o.ordered);
    expect(left()).toHaveLength(1);
    // Orders come newest first
    emulator.orders.reverse();
    emulator.startSession();
    const r = await survey(TRADING, { emulator });
    expect(r.orders["from before 1"]).toMatchObject({ ordstatus: "2", ordno: "alnum(5)", preordno: "alnum(8)" });
  });

  it("shows the next day's row of a pre-order as E.SUN did", async () => {
    const [evening, nextDay] = (JSON.parse(readFileSync(REAL, "utf8")) as SurveyReport[]).slice(-2);
    const emulator = new EsunEmulator(ACCOUNT);
    emulator.conditions.fillsAtOnce = () => true;
    await survey(Date.parse(evening!.takenAt), { emulator, keepOne: true });
    emulator.orders.reverse();
    emulator.startSession();
    const r = await survey(Date.parse(nextDay!.takenAt), { emulator });
    expect(r.orders["from before 1"]).toMatchObject(nextDay!.orders["from before 1"]!);
  });

  it("gives the answers E.SUN's simulation system gave", async () => {
    // Values our report left out as [digits] can be any digits
    const like = (ours: string, real: string) => (real === "[digits]" && /^(\d+|\[digits\])$/.test(ours) ? real : ours);
    const facts = (ours: Record<string, string> = {}, real: Record<string, string>) => Object.fromEntries(Object.keys(real).map((k) => [k, like(ours[k] ?? "absent", real[k]!)]));
    for (const real of JSON.parse(readFileSync(REAL, "utf8")) as SurveyReport[]) {
      const emulator = new EsunEmulator(ACCOUNT);
      Object.assign(emulator.stocks["2884"]!, LIMITS[real.takenAt.slice(0, 10)]);
      // Which of today's orders filled at once is E.SUN's choice, so it's taken from the report
      const filled = real.observations.map((o) => real.orders[o.id]).filter((row) => row?.ordstatus === "2").map((row) => row!.matqty !== "0");
      const filledAny = filled.includes(true);
      emulator.conditions.fillsAtOnce = () => filled.shift() ?? false;
      const ours = await survey(Date.parse(real.takenAt), { emulator });
      expect(filled).toEqual([]);
      // Two runs disagree on a clock 10 seconds off
      const shared = real.observations.filter((r) => !/^status, clock [+-]10 s$/.test(r.id) && ours.observations.some((o) => o.id === r.id));
      expect(shared.length).toBeGreaterThan(90);
      const answer = (o: Observation) => ({ status: String(o.status), code: o.code ?? "", message: o.message ?? "", ...o.facts });
      for (const r of shared) expect(facts(answer(ours.observations.find((o) => o.id === r.id)!), answer(r)), r.id).toEqual(answer(r));
      for (const id of ["holdings", "fills today", "settlements"]) {
        const [mine, theirs] = [ours, real].map((r) => fieldNames(r.observations.find((o) => o.id === id)?.shape));
        // Without fills there's no row to compare
        if (mine!.length > 2 && theirs!.length > 2) expect(mine, id).toEqual(theirs);
      }
      const fillRows = (s: SurveyReport) => (s.observations.find((o) => o.id === "fills today")?.shape as { data?: { matsums?: { "[]": unknown } } } | undefined)?.data?.matsums?.["[]"];
      if (filledAny && fillRows(real) !== undefined) expect(fillRows(ours)).toBe(fillRows(real));
      // Orders from before the run are the account's own history
      for (const [id, row] of Object.entries(real.orders).filter(([k]) => !k.startsWith("from before"))) expect(facts(ours.orders[id], row), id).toEqual(row);
      // The id is what was going on when a message came, which depends on the network
      const asked = new Set([...real.observations.map((o) => o.id), "clean up"]);
      const sorted = (s: SurveyReport) => s.stream.filter((m) => asked.has(m.after)).map((m) => m.facts).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      const heard = sorted(ours);
      expect(heard).toHaveLength(sorted(real).length);
      sorted(real).forEach((m, i) => expect(facts(heard[i], m), `stream message ${i}`).toEqual(m));
    }
  });
});
