import { expect, it } from "vitest";
import { Account } from "../src/account.js";
import { saveCredentials, type Credentials } from "../src/credentials.js";
import { FakeEsun } from "../src/esun/fake.js";
import { execute } from "../src/orders.js";
import { vaultOf } from "../src/env.js";
import { DEFAULT_SETTINGS } from "../src/vault.js";
import { assistantOf, text } from "./support/client.js";
import { testEnv } from "./support/env.js";

type Env = ReturnType<typeof testEnv>;
const login = (env: Env, environment: Credentials["environment"]) => saveCredentials(env, { account: environment, environment, entry: "https://x" } as Credentials);
const ownerOf = (env: Env) => env.VAULT.get(env.VAULT.idFromName("owner"));
const BUY = { symbol: "2884", side: "buy", shares: 1000, price: 25 };

/** The market is the same for everyone. */
const MARKET = ["esun_quote", "esun_ticker", "esun_candles", "esun_market_status"];
const DATES = { start: "2026-12-01", end: "2026-12-20" };

it("is said in every answer about the account, also in an empty one, and by the answer itself", async () => {
  const env = testEnv();
  const esun = new FakeEsun("practice");
  // As when the login was replaced while E.SUN was asked: what it answered is still the practice account's
  await login(env, "production");
  esun.inventories = async () => ({ money: "practice", data: [] });
  esun.settlements = async () => ({ money: "practice", data: [] });
  const app = await assistantOf(env, new Account(env, esun));
  // What these say is about the login there is now
  const now: Record<string, Record<string, unknown>> = { esun_order_limits: {}, esun_place_order: BUY };
  const asked: Record<string, Record<string, unknown>> = { esun_order_history: DATES, esun_fills: { range: "3d" } };
  await ownerOf(env).saveSettings({ ...DEFAULT_SETTINGS, orders: "on" });

  const later = ["esun_change_price", "esun_cancel_order", "esun_order_result"];
  for (const { name } of (await app.listTools()).tools) {
    if (MARKET.includes(name) || later.includes(name)) continue;
    const r = await app.callTool({ name, arguments: now[name] ?? asked[name] ?? {} });
    const money = name in now ? "real" : "practice";
    expect(r.isError, `${name}: ${text(r)}`).toBeFalsy();
    expect(r.structuredContent, name).toMatchObject({ money });
    expect(text(r), name).toMatch(new RegExp(`"?money"?: "?${money}\\b`));
  }
});

it("is an order's own from start to end, whatever login there is by then", async () => {
  const env = testEnv();
  await login(env, "simulation");
  await ownerOf(env).saveSettings({ ...DEFAULT_SETTINGS, orders: "on" });
  const account = new Account(env, new FakeEsun("practice"));
  const app = await assistantOf(env, account);
  const prepare = async (name: string, args: Record<string, unknown>) => (await app.callTool({ name, arguments: args })).structuredContent as { ticket: string; money: string };
  const result = async (ticket: string) => app.callTool({ name: "esun_order_result", arguments: { ticket } });

  const placed = await prepare("esun_place_order", BUY);
  expect(placed.money).toBe("practice");
  expect((await result(placed.ticket)).structuredContent).toMatchObject({ state: "pending", money: "practice" });
  const { orderNo } = await execute(env, account, placed.ticket);
  const change = await prepare("esun_change_price", { orderNo, price: 25.5 });
  const cancel = await prepare("esun_cancel_order", { orderNo });
  expect([change.money, cancel.money]).toEqual(["practice", "practice"]);
  // Confirmed, and its answer never recorded
  await ownerOf(env).takeTicket(change.ticket);

  await login(env, "production");
  const sent = await result(placed.ticket);
  expect(sent.structuredContent).toMatchObject({ status: "sent", money: "practice" });
  expect(text(sent)).toContain("money: practice");
  expect((await result(change.ticket)).structuredContent).toMatchObject({ state: "running", money: "practice" });
});

it("has its own share of the day's limit: practice and made-up orders use up nothing of the real one", async () => {
  const env = testEnv();
  const send = async (money: "practice" | "real") => {
    await login(env, money === "real" ? "production" : "simulation");
    await vaultOf(env).saveSettings({ ...DEFAULT_SETTINGS, orders: "on" });
    const account = new Account(env, new FakeEsun(money));
    const app = await assistantOf(env, account);
    const limits = async () => (await app.callTool({ name: "esun_order_limits", arguments: {} })).structuredContent;
    const before = await limits();
    const { ticket } = (await app.callTool({ name: "esun_place_order", arguments: { ...BUY, shares: 2000 } })).structuredContent as { ticket: string };
    expect((await execute(env, account, ticket)).status).toBe("sent");
    return { before, after: await limits() };
  };
  Object.assign(env, { ESUN_DEMO: "1" });
  expect(await send("practice")).toMatchObject({ before: { money: "demo", usedTodayTwd: 0 }, after: { money: "demo", usedTodayTwd: 50_000 } });
  Object.assign(env, { ESUN_DEMO: undefined });
  expect(await send("practice")).toMatchObject({ before: { money: "practice", usedTodayTwd: 0 }, after: { money: "practice", usedTodayTwd: 50_000 } });
  expect(await send("real")).toMatchObject({ before: { money: "real", usedTodayTwd: 0 }, after: { money: "real", usedTodayTwd: 50_000, leftTodayTwd: 50_000 } });
});

it("is each order update's own after the login changed", async () => {
  const env = testEnv();
  await login(env, "simulation");
  const practice = new FakeEsun("practice");
  await practice.placeOrder({ apCode: "1", trade: "0", buySell: "B", stockNo: "2884", quantity: "1", priceFlag: "0", price: "25", bsFlag: "R" });
  const updates = async (esun: FakeEsun) => (await assistantOf(env, new Account(env, esun))).callTool({ name: "esun_order_updates", arguments: { since: 0 } });
  expect((await updates(practice)).structuredContent).toMatchObject({ money: "practice", updates: [{ data: { kind: "accepted", money: "practice" } }] });

  await login(env, "production");
  const real = new FakeEsun("real");
  await real.placeOrder({ apCode: "1", trade: "0", buySell: "B", stockNo: "0050", quantity: "1", priceFlag: "0", price: "170", bsFlag: "R" });
  const r = await updates(real);
  expect(r.structuredContent).toMatchObject({ money: "real", updates: [{ data: { symbol: "2884", money: "practice" } }, { data: { symbol: "0050", money: "real" } }] });
  expect(text(r)).toMatch(/#1 \S+ practice: Order [^\n]+\n#2 \S+ real: Order /);
});

it("is said for a made-up account, and for limits nobody has a login for yet", async () => {
  const limits = async (env: Env) => (await (await assistantOf(env, new Account(env, new FakeEsun()))).callTool({ name: "esun_order_limits", arguments: {} })).structuredContent;
  expect(await limits(testEnv())).toMatchObject({ money: null });
  const demo = testEnv({ ESUN_DEMO: "1" });
  await login(demo, "production");
  expect(await limits(demo)).toMatchObject({ money: "demo" });
});

it("is explained to the assistant", async () => {
  const env = testEnv();
  const said = (await assistantOf(env, new Account(env, new FakeEsun()))).getInstructions();
  for (const word of ["money", "real", "practice", "demo"]) expect(said).toContain(`\`${word}\``);
});
