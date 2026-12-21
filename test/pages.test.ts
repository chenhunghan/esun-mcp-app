import { describe, expect, it } from "vitest";
import { Account } from "../src/account.js";
import { handleApprove } from "../src/approve.js";
import { FakeEsun } from "../src/esun/fake.js";
import { preparePlace } from "../src/orders.js";
import { handleSetup, readSettings } from "../src/setup.js";
import { DEFAULT_SETTINGS } from "../src/vault.js";
import { ORIGIN, post, testEnv } from "./support/env.js";

const owner = (env: ReturnType<typeof testEnv>) => env.VAULT.get(env.VAULT.idFromName("owner"));

describe("/setup", () => {
  it("asks for the PIN, then keeps a session in a cookie", async () => {
    const env = testEnv({ ESUN_DEMO: "1" });
    const first = await handleSetup(new Request(`${ORIGIN}/setup`), env);
    expect(await first.text()).toContain('name="pin"');

    const wrong = await handleSetup(post("/setup", { action: "pin", pin: "000000" }), env);
    expect(wrong.status).toBe(400);
    expect(wrong.headers.get("Set-Cookie")).toBeNull();

    const right = await handleSetup(post("/setup", { action: "pin", pin: "246810" }), env);
    const cookie = right.headers.get("Set-Cookie")!;
    expect(cookie).toMatch(/^esun_setup=[\w.-]+; HttpOnly; Secure; SameSite=Strict; Path=\/setup; Max-Age=900$/);
    expect(await right.text()).toContain("No E.SUN key yet");

    const saved = await handleSetup(
      post("/setup", { action: "settings", orders: "on", dailyLimitTwd: "20000", perOrderLimitTwd: "10000", actionsPerHour: "5", confirm: "chat" }, { Cookie: cookie.split(";")[0]! }),
      env,
    );
    expect(saved.status).toBe(200);
    expect(await owner(env).settings()).toEqual({ orders: "on", dailyLimitTwd: 20000, perOrderLimitTwd: 10000, actionsPerHour: 5, confirm: "chat" });
  });

  it("refuses changes without the session", async () => {
    const env = testEnv();
    const res = await handleSetup(post("/setup", { action: "settings", orders: "on", dailyLimitTwd: "1", perOrderLimitTwd: "1", actionsPerHour: "1" }), env);
    expect(await res.text()).toContain("Enter your PIN again");
    expect((await owner(env).settings()).orders).toBe("off");
  });

  it("refuses posts from other sites", async () => {
    const env = testEnv();
    const res = await handleSetup(post("/setup", { action: "pin", pin: "246810" }, { Origin: "https://evil.example" }), env);
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });

  it("checks the limits", () => {
    const form = (o: Record<string, string>) => {
      const f = new FormData();
      for (const [k, v] of Object.entries(o)) f.set(k, v);
      return f;
    };
    expect(readSettings(form({ dailyLimitTwd: "100", perOrderLimitTwd: "200", actionsPerHour: "5" }))).toMatch(/more than the daily limit/);
    expect(readSettings(form({ dailyLimitTwd: "1e9", perOrderLimitTwd: "1", actionsPerHour: "5" }))).toMatch(/whole TWD/);
    expect(readSettings(form({ dailyLimitTwd: "100", perOrderLimitTwd: "1", actionsPerHour: "0" }))).toMatch(/between 1 and 60/);
    expect(readSettings(form({ dailyLimitTwd: "100", perOrderLimitTwd: "1", actionsPerHour: "2" }))).toEqual({ orders: "off", dailyLimitTwd: 100, perOrderLimitTwd: 1, actionsPerHour: 2, confirm: "page" });
  });
});

describe("/approve/<ticket>", () => {
  async function ticket() {
    const env = testEnv({ ESUN_DEMO: "1" });
    await owner(env).saveSettings({ ...DEFAULT_SETTINGS, orders: "on" });
    const p = await preparePlace(env, ORIGIN, new Account(env, new FakeEsun()), { symbol: "2884", side: "buy", shares: 1000, price: 25, session: "regular", timeInForce: "ROD", trade: "cash" });
    return { env, path: `/approve/${p.id}` };
  }

  it("shows the order and sends it after the PIN, once", async () => {
    const { env, path } = await ticket();
    const page = await handleApprove(new Request(`${ORIGIN}${path}`), env);
    const html = await page.text();
    expect(html).toContain("Buy 1,000 shares (1 lot) of 2884 at 25.00 TWD");
    expect(page.headers.get("Referrer-Policy")).toBe("same-origin");

    const wrong = await handleApprove(post(path, { pin: "135790" }), env);
    expect(wrong.status).toBe(400);
    expect(await wrong.text()).toContain("That PIN isn&#39;t right");

    const sent = await handleApprove(post(path, { pin: "246810" }), env);
    expect(await sent.text()).toContain("E.SUN accepted the order");
    const again = await handleApprove(post(path, { pin: "246810" }), env);
    expect(await again.text()).toContain("Already handled");
  });

  it("ignores posts from other sites", async () => {
    const { env, path } = await ticket();
    const res = await handleApprove(post(path, { pin: "246810" }, { Origin: "https://evil.example" }), env);
    expect(await res.text()).toContain("must be sent from this page");
  });

  it("knows nothing of unknown tickets", async () => {
    const env = testEnv();
    expect((await handleApprove(new Request(`${ORIGIN}/approve/nope`), env)).status).toBe(404);
    expect((await handleApprove(new Request(`${ORIGIN}/approve/${"x".repeat(22)}`), env)).status).toBe(404);
  });
});
