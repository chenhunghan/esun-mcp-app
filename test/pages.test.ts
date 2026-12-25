import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accountFor, demoMode } from "../src/backend.js";
import { openCredentials, saveCredentials } from "../src/credentials.js";
import { Sealer } from "../src/crypto.js";
import { encryptionKey } from "../src/env.js";
import { EsunError, LOGIN_UNREADABLE } from "../src/esun/client.js";
import type { OrderRequest } from "../src/esun/rules.js";
import { decline, execute, prepareCancel, prepareChangePrice, preparePlace, TICKET_TTL_MS } from "../src/orders.js";
import { readAmount } from "../src/setup.js";
import { DEFAULT_SETTINGS, type OrderSettings, type SetupParts } from "../src/vault.js";
import { ORIGIN } from "./support/env.js";
import { holdNext, Person, testServer } from "./support/person.js";

// Market data only names the stock and gives its band; the real one is another service
vi.mock("../src/market.js", async (original) => {
  const market = await original<typeof import("../src/market.js")>();
  return {
    ...market,
    stockToday: async (_env: unknown, symbol: string) => {
      const t = await new market.FakeMarket().ticker(symbol).catch(() => null);
      // On that day only: the orders here cost more than its limit up
      const band = t?.date === new Date().toISOString().slice(0, 10) ? { limitUp: t.limitUp!, limitDown: t.limitDown! } : null;
      return t && { name: t.name, nameEn: t.nameEn, date: t.date, band };
    },
  };
});

const PIN = "246810";
const PASSWORD = "esun-login-password";
const CERT_PASSWORD = "certpass";
const SECRET = "the-api-secret-itself";
const ACCOUNT = "88400001178";
const PRACTICE = "esuntradingapi-simulation.esunsec.com.tw";

const ini = ({ host = PRACTICE, account = ACCOUNT, environment = "SIMULATION" } = {}) =>
  new File([`[Core]\nEntry = https://${host}/api/v1\nEnvironment = ${environment}\n[Cert]\nPath = \n[Api]\nKey = the-api-key\nSecret = ${SECRET}\n[User]\nAccount = ${account}\n`], "config.simulation.ini.example");
const p12 = () => new File([readFileSync("test/fixtures/esun/cert1/legacy.p12")], "R123456789.p12");

const BUY: OrderRequest = { symbol: "2884", side: "buy", shares: 3000, price: 36, session: "regular", timeInForce: "ROD", trade: "cash" };

/** The E.SUN login saved, as after the steps. */
const saveLogin = (env: Parameters<typeof saveCredentials>[0], environment: "simulation" | "production" = "simulation") =>
  saveCredentials(
    env,
    { entry: `https://${PRACTICE}/api/v1`, environment, apiKey: "k", apiSecret: SECRET, account: ACCOUNT, password: PASSWORD, keyPkcs8: "AAAA", certificate: "AAAA", certificateCN: "A1" },
    "2027-06-30",
  );

beforeEach(() => {
  vi.stubGlobal("fetch", () => {
    throw new Error("The tests must not reach another service");
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function signedIn(server: ReturnType<typeof testServer>, at = "/setup"): Promise<Person> {
  const p = await new Person(server.env).open(at);
  return p.press("Next", { pin: PIN });
}

/** An app that wants to connect, as far as its sign-in link. */
async function signInLink(person: Person, redirect: string, name = "Some app"): Promise<string> {
  const res = await person.send(
    new Request(`${ORIGIN}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.1" },
      body: JSON.stringify({ client_name: name, redirect_uris: [redirect], token_endpoint_auth_method: "none" }),
    }),
  );
  const { client_id } = (await res.json()) as { client_id: string };
  const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
  return `/authorize?${new URLSearchParams({ response_type: "code", client_id, redirect_uri: redirect, state: "s", code_challenge: challenge, code_challenge_method: "S256", resource: `${ORIGIN}/mcp` })}`;
}
const CLAUDE = "https://claude.ai/api/mcp/auth_callback";

describe("the first visit", () => {
  it("goes one step at a time to each assistant", async () => {
    const { env } = testServer();
    const p = await new Person(env).open("/");
    expect(await p.see("First visit", "1 Which assistant")).toContain("Which assistant do you use?");
    expect(p.link("Settings")).toBe("/setup");

    await p.follow("Claude");
    expect(await p.see("First visit", "2 Copy the address")).toContain(`${ORIGIN}/mcp`);
    expect(p.headers.get("Content-Security-Policy")).toMatch(/script-src 'sha256-/);
    await p.open(p.link("Copy"));
    await p.see("First visit", "3 Add it in Claude");
    expect(p.link("Open Claude")).toBe("https://claude.ai/customize/connectors");

    for (const [name, last] of [
      ["ChatGPT", "3 Add it in ChatGPT"],
      ["Muse", "3 Paste it in Muse"],
      ["Another one", "3 Another assistant"],
    ] as const) {
      await p.open("/");
      await p.follow(name);
      await p.see("First visit", `2 Copy for ${name}`);
      await p.follow("Copy");
      await p.see("First visit", last);
    }
  });

  it("says when the account is made up", async () => {
    const p = await new Person(testServer({ ESUN_DEMO: "1" }).env).open("/");
    expect(await p.see("First visit", "1 In demo mode")).toContain("made-up account");
  });

  it("tells the owner what the server still needs, on every page", async () => {
    for (const at of ["/", "/setup", "/authorize?client_id=x"]) {
      const p = await new Person(testServer({ OWNER_PIN: "" }).env).open(at);
      expect(p.status).toBe(503);
      expect(await p.see("Not ready", "No PIN", { technical: true })).toContain("OWNER_PIN");
    }
    const p = await new Person(testServer({ TOKEN_ENCRYPTION_KEY: "short" }).env).open("/");
    expect(p.status).toBe(503);
    await p.see("Not ready", "Bad key", { technical: true, words: 45 });
  });
});

describe("connecting an assistant", () => {
  it("asks for the PIN, then goes back to it", async () => {
    const { env, owner } = testServer();
    await saveLogin(env);
    const p = new Person(env);
    await p.open(await signInLink(p, CLAUDE, "Not Claude at all"));
    const asked = await p.see("Connect", "1 Claude");
    expect(asked).toContain("Let Claude see your E.SUN account?");
    expect(asked).toContain("It can't buy or sell unless your settings allow it.");
    expect(asked).not.toContain("Not Claude at all");

    await p.press("Allow", { pin: "111111" });
    expect(p.status).toBe(400);
    expect(await p.see("Connect", "1 Wrong PIN")).toContain("That PIN isn't right");
    await p.press("Allow", { pin: PIN });
    expect(await p.see("Connect", "2 Done")).toContain("Done. Go back to Claude.");
    expect(p.link("Go back to Claude")).toMatch(/^https:\/\/claude\.ai\/api\/mcp\/auth_callback\?code=/);
    expect((await owner.settings()).orders).toBe("off");
  });

  it("says when it doesn't know the app", async () => {
    const { env } = testServer();
    const p = new Person(env);
    await p.open(await signInLink(p, "https://assistant.example/callback", "Claude"));
    const asked = await p.see("Connect", "1 Unknown app");
    expect(asked).toContain("Let assistant.example see your E.SUN account?");
    expect(asked).toContain("We don't know this app");
    await p.open(await signInLink(p, "http://127.0.0.1:9/callback", "My tool"));
    expect(await p.see("Connect", "1 App on this computer")).toContain("It calls itself");
  });

  it("connects nothing after No, a stale page, another site or too many tries", async () => {
    const { env } = testServer();
    await saveLogin(env);
    const p = new Person(env);
    const link = await signInLink(p, CLAUDE);
    await p.open(link);
    await p.follow("No");
    expect(await p.see("Connect", "2 No")).toContain("nothing was connected");

    await p.open(link);
    const elsewhere = await p.copy().go(p.form("Allow", { pin: PIN }, { Origin: "https://evil.example" }));
    expect(elsewhere.status).toBe(403);
    await elsewhere.see("Connect", "2 From another site");

    const late = p.form("Allow", { pin: PIN });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 16 * 60_000 });
    await p.go(late);
    expect(await p.see("Connect", "2 Too late")).toContain("This took too long");
    vi.useRealTimers();
    // A form that an earlier version sealed, opened before the update
    const old = await new Sealer(() => encryptionKey(env)).seal("authorize", { authRequest: {}, client: { name: "Claude", verified: true, host: "claude.ai" }, until: Date.now() + 60_000 });
    await p.go(new Request(`${ORIGIN}/authorize`, { method: "POST", headers: { Origin: ORIGIN, "CF-Connecting-IP": "203.0.113.7" }, body: new URLSearchParams({ tx: old, pin: PIN }) }));
    expect(p.text).toContain("This took too long");

    await p.open(link);
    for (let i = 0; i < 6; i++) await p.press("Allow", { pin: "111111" });
    expect(await p.see("Connect", "1 Too many wrong PINs")).toContain("Too many wrong PINs");
    await p.press("Allow", { pin: PIN });
    expect(p.status).toBe(400);

    await p.open("/authorize?client_id=nobody");
    await p.see("Connect", "1 Bad link");
    for (let i = 0; i < 20; i++) await p.open("/authorize?client_id=nobody");
    expect(p.status).toBe(429);
    await p.see("Connect", "1 Too many visits");
  });

  it("goes on to the E.SUN login when there's none, and lets the app in at the end", async () => {
    const { env, owner } = testServer();
    const p = new Person(env);
    await p.open(await signInLink(p, CLAUDE));
    await p.press("Allow", { pin: PIN });
    expect(p.address).toBe("/setup?at=key");
    expect(p.text).toContain("Choose your key file");
    await p.press("Next", { ini: ini() });
    await p.press("Next", { password: PASSWORD });
    await p.press("Next", { p12: p12() });
    await p.press("Next", { "certificate-password": CERT_PASSWORD });
    expect(await p.see("Connect", "3 Done after the E.SUN login")).toContain("Done. Go back to Claude.");
    expect(p.link("Go back to Claude")).toMatch(/\?code=/);
    expect(await owner.credentials()).not.toBeNull();
    // The visit is over
    expect((await p.open("/setup")).text).toContain("Enter your PIN");
  });

  it("connects nothing when the steps are cancelled", async () => {
    const { env } = testServer();
    const p = new Person(env);
    await p.open(await signInLink(p, CLAUDE));
    await p.press("Allow", { pin: PIN });
    await p.press("Next", { ini: ini() });
    await p.press("Cancel");
    expect(await p.see("Connect", "3 Cancelled")).toContain("nothing was connected");
    expect(p.seen.join()).not.toContain("?code=");
    expect((await p.open("/setup")).text).toContain("Enter your PIN");
  });

  it("connects nothing after Cancel while E.SUN is still answering, or says that it was too late", async () => {
    const server = testServer();
    const { env, owner } = server;
    const grants = async () => (await env.OAUTH_KV.list({ prefix: "grant:" })).keys.length;
    const p = new Person(env);
    await p.open(await signInLink(p, CLAUDE));
    await p.press("Allow", { pin: PIN });
    await p.press("Next", { ini: ini() });
    await p.press("Next", { password: PASSWORD });
    await p.press("Next", { p12: p12() });
    const other = p.copy();
    const { asked, answer } = holdNext(env.ESUN.get(env.ESUN.idFromName("owner")), "reconfigure");
    const finishing = p.press("Next", { "certificate-password": CERT_PASSWORD });
    await asked;
    await other.press("Cancel");
    expect(await other.see("Connect", "3 Cancelled")).toContain("nothing was connected");
    answer();
    await finishing;
    expect(await p.see("Connect", "3 Cancelled while E.SUN answered")).toContain("nothing was connected");
    expect(p.text).toContain("Your E.SUN login is saved.");
    expect(await owner.credentials()).not.toBeNull();
    expect(await grants()).toBe(0);
    expect(p.seen.join()).not.toContain("?code=");

    await owner.clearCredentials();
    await p.open(await signInLink(p, CLAUDE));
    await p.press("Allow", { pin: PIN });
    await p.press("Next", { ini: ini() });
    await p.press("Next", { password: PASSWORD });
    await p.press("Next", { p12: p12() });
    const late = p.copy();
    await p.press("Next", { "certificate-password": CERT_PASSWORD });
    expect(p.text).toContain("Go back to Claude.");
    await late.press("Cancel");
    expect(await late.see("Connect", "3 Too late to cancel")).toContain("may be connected already");
    expect(await grants()).toBe(1);
  });
});

describe("the E.SUN login, a step at a time", () => {
  it("asks for the key file, its password, the certificate and its password", async () => {
    const server = testServer();
    const { env, owner, esun } = server;
    const p = await new Person(env).open("/setup");
    expect(await p.see("Set up", "1 PIN")).toContain("Enter your PIN");
    await p.press("Next", { pin: PIN });
    expect(p.cookie).toMatch(/^esun_setup=/);
    expect(p.seen.join()).toMatch(/HttpOnly; Secure; SameSite=Strict; Path=\/setup; Max-Age=900/);
    expect(p.headers.get("Referrer-Policy")).toBe("same-origin");
    // Nothing is saved yet, so the first question is the key file
    await p.see("Set up", "2 Key file");
    await p.follow("I don't have it yet");
    await p.see("Set up", "2 Where to get it", { words: 45 });
    await p.follow("I have them");

    await p.press("Next", { ini: new File(["hello"], "notes.txt") });
    expect(await p.see("Set up", "2 Wrong file")).toContain("isn't a key file from E.SUN");
    await p.press("Next", { ini: ini({ host: "evil.example" }) });
    expect(p.text).toContain("isn't a key file from E.SUN");
    await p.press("Next", { ini: ini() });
    const password = await p.see("Set up", "3 E.SUN password");
    expect(password).toContain("Practice, no real money");
    expect(password).toContain("8840•••••78");

    await p.press("Next", { password: PASSWORD });
    await p.see("Set up", "4 Certificate");
    await p.press("Next", { p12: new File(["not DER"], "photo.p12") });
    expect(await p.see("Set up", "4 Wrong file")).toContain("isn't a certificate");
    await p.press("Next", { p12: new File([new Uint8Array([0x30, 1, 2, 3])], "broken.p12") });
    await p.press("Next", { "certificate-password": CERT_PASSWORD });
    expect(await p.see("Set up", "4 Unreadable file")).toContain("couldn't be read");
    await p.press("Next", { p12: p12() });
    await p.see("Set up", "5 Certificate password");
    await p.press("Next", { "certificate-password": "nope" });
    expect(await p.see("Set up", "5 Wrong password")).toContain("That password isn't right");
    expect(esun.logins).toBe(0);

    await p.press("Next", { "certificate-password": CERT_PASSWORD });
    const done = await p.see("Set up", "6 Done");
    expect(done).toContain("Done. Now connect your assistant.");
    expect(done).toContain("It can't buy or sell anything.");
    expect(esun.logins).toBe(1);
    expect((await owner.settings()).orders).toBe("off");
    const saved = (await owner.credentials())!;
    expect(saved.info).toMatchObject({ account: ACCOUNT, environment: "simulation" });
    expect(await openCredentials(env, saved.sealed)).toMatchObject({ account: ACCOUNT, password: PASSWORD, apiSecret: SECRET });

    // No page, address, cookie or stored value ever held them readable
    const kept = JSON.stringify([p.seen, ...[...env.vaults.values()].map((v) => [...(v as unknown as { storage: { data: Map<string, unknown> } }).storage.data])]);
    for (const secret of [PASSWORD, CERT_PASSWORD, SECRET, "the-api-key"]) expect(kept).not.toContain(secret);
    // And the steps' copies are gone
    expect(kept).not.toContain('"parts"');
  });

  it("asks for the account number when the file has none, and shows real money", async () => {
    const server = testServer();
    const p = await signedIn(server);
    // The address decides, not what the file calls itself
    await p.press("Next", { ini: ini({ host: "esuntradingapi.esunsec.com.tw", account: "<your account>" }) });
    const asked = await p.see("Set up", "3 With the account number");
    expect(asked).toContain("Real money");
    expect(asked).toContain("Account number");
    await p.press("Next", { account: "me", password: PASSWORD });
    expect(await p.see("Set up", "3 Wrong account number")).toContain("isn't an account number");
    await p.press("Next", { account: ACCOUNT, password: PASSWORD });
    await p.press("Next", { p12: p12() });
    await p.press("Next", { "certificate-password": CERT_PASSWORD });
    expect((await server.owner.credentials())!.info).toMatchObject({ account: ACCOUNT, environment: "production" });
  });

  it("takes another account number typed on the page before", async () => {
    const server = testServer();
    const p = await signedIn(server);
    await p.press("Next", { ini: ini({ account: "<your account>" }) });
    await p.press("Next", { account: "11110000001", password: "for account 1111" });
    expect((await p.step("password")).text).toContain("Account number");
    await p.press("Next", { account: "22220000002", password: PASSWORD });
    await p.press("Next", { p12: p12() });
    await p.press("Next", { "certificate-password": CERT_PASSWORD });
    const { info, sealed } = (await server.owner.credentials())!;
    expect(info.account).toBe("22220000002");
    expect(await openCredentials(server.env, sealed)).toMatchObject({ account: "22220000002", password: PASSWORD });
  });

  it("does nothing twice on a double press, and survives the back button", async () => {
    const { env, esun, owner } = testServer();
    const p = await signedIn({ env, esun, owner });
    const chosen = p.form("Next", { ini: ini() });
    const again = chosen.clone() as Request;
    await p.go(chosen);
    await p.go(again);
    expect(p.address).toMatch(/^\/setup\?at=password&steps=/);
    const typed = p.form("Next", { password: PASSWORD });
    const twice = typed.clone() as Request;
    await Promise.all([p.go(typed), p.copy().go(twice)]);
    await p.step("certificate");
    await p.press("Next", { p12: p12() });

    // Back to the password, another one, and on again: the certificate is still there
    await p.step("password");
    await p.press("Next", { password: "a-better-one" });
    await p.step("certificate-password");
    const last = p.form("Next", { "certificate-password": CERT_PASSWORD });
    const lastAgain = last.clone() as Request;
    const muchLater = last.clone() as Request;
    const other = p.copy();
    await Promise.all([p.go(last), other.go(lastAgain)]);
    expect([p.text, other.text].map((t) => t.slice(0, 5))).toEqual(["Done.", "Done."]);
    expect(esun.logins).toBe(1);
    const first = await owner.credentials();
    expect(first!.version).toBe(1);
    await other.go(muchLater);
    expect(other.text).toContain("Done.");
    expect((await owner.credentials())!.version).toBe(first!.version);
    expect((await openCredentials(env, first!.sealed)).password).toBe("a-better-one");

    // Back after the end finds no files: it starts with the key file
    await p.step("certificate-password");
    expect(p.text).toContain("Choose your key file");
  });

  it("asks again before orders with real money, once", async () => {
    const server = testServer();
    const { env, owner } = server;
    await saveLogin(env);
    await owner.saveSettings({ ...DEFAULT_SETTINGS, orders: "on", confirm: "chat", dailyLimitTwd: 500_000 });
    const p = await signedIn(server, "/setup?at=key");
    await p.press("Next", { ini: ini({ host: "esuntradingapi.esunsec.com.tw", environment: "PRODUCTION" }) });
    await p.press("Next", { password: PASSWORD });
    await p.press("Next", { p12: p12() });
    // Nothing changes before the login does
    expect((await owner.settings()).orders).toBe("on");
    const last = p.form("Next", { "certificate-password": CERT_PASSWORD });
    const [second, muchLater] = [last.clone() as Request, last.clone() as Request];
    const other = p.copy();
    await Promise.all([p.go(last), other.go(second)]);
    for (const x of [p, other]) expect(x.text).toBe("Done. Now connect your assistant. It can't buy or sell anything. Choose your assistant Let it prepare orders too");
    await p.see("Set up", "5 Done, real money after practice");
    expect(await owner.settings()).toEqual(DEFAULT_SETTINGS);
    await expect(preparePlace(env, ORIGIN, accountFor(env), BUY).then((t) => execute(env, accountFor(env), t.id))).resolves.toMatchObject({ status: "refused", limit: "orders_off" });

    await p.follow("Let it prepare orders too");
    expect(p.text).toContain("You approve each order with your PIN.");
    await p.press("20,000 TWD");
    const allowed = await owner.settings();
    expect(allowed).toMatchObject({ orders: "on", confirm: "page", dailyLimitTwd: 20_000 });
    await other.go(muchLater);
    expect(other.text).toContain("It can also prepare orders, up to 20,000 TWD a day.");
    // Another password for the same account asks nothing
    await p.open("/setup?at=new-password");
    await p.press("Next", { password: "a-new-one" });
    expect((await openCredentials(env, (await owner.credentials())!.sealed)).password).toBe("a-new-one");
    expect(await owner.settings()).toEqual(allowed);
  });

  it("never mixes two windows, and forgets the files when it takes too long", async () => {
    let now = Date.now();
    const server = testServer({}, () => now);
    const one = await signedIn(server);
    await one.press("Next", { ini: ini({ account: "11110000001" }) });
    const two = await one.copy().open("/setup?at=key");
    await two.press("Next", { ini: ini({ account: "22220000002" }) });
    await one.press("Next", { password: "for account 1111" });
    expect(await one.see("Set up", "Started over elsewhere")).toContain("Let's start again");
    expect(two.text).toContain("2222");
    await two.press("Next", { password: PASSWORD });

    now += 16 * 60_000;
    await two.press("Next", { p12: p12() });
    expect(two.text).toContain("Let's start again");
    expect(await server.owner.setupParts(two.steps)).toBeNull();
    expect(await server.owner.credentials()).toBeNull();
  });

  it("takes no password typed for another key file, though both came from one page", async () => {
    const server = testServer();
    const p = await signedIn(server);
    const again = p.copy();
    await p.press("Next", { ini: ini({ account: "11110000001" }) });
    // A double press is the same file, and the page in front of them stays good
    await again.copy().press("Next", { ini: ini({ account: "11110000001" }) });
    await p.press("Next", { password: "for account 1111" });
    expect(p.text).toContain("certificate");
    await p.step("password");
    await again.press("Next", { ini: ini({ account: "22220000002" }) });
    await p.press("Next", { password: "for account 1111" });
    expect(p.text).toContain("Let's start again");
    expect(Object.keys((await server.owner.setupParts(again.steps))!)).toEqual(["key"]);

    // Finished steps don't start over from their first page
    await again.press("Next", { password: PASSWORD });
    await again.press("Next", { p12: p12() });
    const first = await p.copy().open("/setup?at=key");
    const key = first.form("Next", { ini: ini() });
    const late = key.clone() as Request;
    await first.go(key);
    await first.press("Next", { password: PASSWORD });
    await first.press("Next", { p12: p12() });
    await first.press("Next", { "certificate-password": CERT_PASSWORD });
    expect(first.text).toContain("Done.");
    await p.go(late);
    expect(p.text).toContain("Choose the file again.");
    expect(await server.owner.setupParts(first.steps)).toBe("used");
    // But the same file on a new page does
    await p.press("Next", { ini: ini() });
    expect(p.address).toMatch(/^\/setup\?at=password&steps=/);
  });

  it("saves what was typed last, not what the last step started with", async () => {
    const server = testServer();
    const { env, esun, owner } = server;
    const p = await signedIn(server);
    await p.press("Next", { ini: ini() });
    await p.press("Next", { password: PASSWORD });
    const id = p.steps;
    const { password } = (await owner.setupParts(id)) as SetupParts;
    await p.step("password");
    await p.press("Next", { password: "mistyped" });
    await p.press("Next", { p12: p12() });
    const vault = env.vaults.get("owner")!;
    const finish = vault.finishSetup.bind(vault);
    vault.finishSetup = async (...args) => {
      vault.finishSetup = finish;
      await vault.keepSetupPart(id, "password", password!, 60_000);
      return finish(...args);
    };
    await p.press("Next", { "certificate-password": CERT_PASSWORD });
    expect(p.text).toContain("The certificate's password");
    expect([await owner.credentials(), esun.logins]).toEqual([null, 0]);
    await p.press("Next", { "certificate-password": CERT_PASSWORD });
    expect((await openCredentials(env, (await owner.credentials())!.sealed)).password).toBe(PASSWORD);
  });

  it("shows no step of a setup that another window began", async () => {
    const server = testServer();
    const one = await signedIn(server);
    const two = one.copy();
    await one.press("Next", { ini: ini({ account: "<your account>" }) });
    await two.press("Next", { ini: ini({ host: "esuntradingapi.esunsec.com.tw", account: "<your account>" }) });
    await one.open(one.address);
    expect(one.text).toContain("Let's start again");
    expect((await two.open(two.address)).text).toContain("Real money");
    expect((await two.open("/setup?at=password")).text).toContain("Let's start again");
  });

  it("drops the files on Cancel", async () => {
    const server = testServer();
    const p = await signedIn(server);
    await p.press("Next", { ini: ini() });
    const { steps } = p;
    await p.press("Cancel");
    expect(p.text).toContain("Settings");
    expect(await server.owner.setupParts(steps)).toBeNull();
  });

  it("says why E.SUN refuses the login, and asks only for what's wrong", async () => {
    const server = testServer();
    const { env, esun, owner } = server;
    const p = await signedIn(server);
    await p.press("Next", { ini: ini() });
    await p.press("Next", { password: "wrong-one" });
    await p.press("Next", { p12: p12() });
    esun.refuse = { message: "login error", code: "AGA0000" };
    await p.press("Next", { "certificate-password": CERT_PASSWORD });
    expect(await p.see("Set up", "6 E.SUN refuses the password")).toContain("didn't accept that password");

    esun.refuse = { message: "Invalid IP", code: "AGA0002" };
    await p.press("Next", { password: PASSWORD });
    const open = await owner.credentials();
    expect((await openCredentials(env, open!.sealed)).password).toBe(PASSWORD);
    expect((await openCredentials(env, open!.sealed)).certificate).not.toBe("");
    expect(open!.info.certExpires).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(await p.see("Set up", "6 The server isn't on the list")).toContain("0.0.0.0/0");

    esun.refuse = { message: "Not Allowed To Login", code: "AGA0010" };
    await p.press("Try again");
    expect(await p.see("Set up", "6 Another refusal")).toContain("The login doesn't work yet Not Allowed To Login (AGA0010). Your files are saved.");
    // Nothing about the password or the files when E.SUN said nothing about them
    esun.refuse = { message: "E.SUN answered HTTP 502" };
    await p.press("Try again");
    expect(p.status).toBe(503);
    expect(await p.see("Set up", "6 E.SUN is out of order")).toBe("We can't check your login right now E.SUN answered HTTP 502. Your login is saved. Try again Not now");
    esun.refuse = null;
    await p.press("Try again");
    expect(p.text).toContain("Done.");
  });
});

describe("a late second click", () => {
  /** Presses once, and again after the first answer came */
  const twice = async (p: Person, button: string, fields: Record<string, string | File> = {}) => {
    // Whoever waits for E.SUN sees that it's under way
    expect(p.html).toMatch(new RegExp(`<button[^>]* data-busy="Logging in…"[^>]*>(?:<span>)?${button}<`));
    const late = p.form(button, fields);
    await p.go(late.clone() as Request);
    const other = await p.copy().go(late);
    expect(other.text).toBe(p.text);
  };

  it("is no second login, whichever button logs in", async () => {
    const server = testServer();
    const { esun } = server;
    esun.refuse = { message: "login error", code: "AGA0000" };
    const p = await signedIn(server);
    await p.press("Next", { ini: ini() });
    await p.press("Next", { password: "wrong-one" });
    await p.press("Next", { p12: p12() });
    await twice(p, "Next", { "certificate-password": CERT_PASSWORD });
    expect(p.text).toContain("didn't accept that password");
    expect(esun.logins).toBe(1);
    await twice(p, "Next", { password: "wrong-again" });
    expect(esun.logins).toBe(2);

    esun.refuse = { message: "E.SUN didn't answer in time" };
    await twice(p, "Next", { password: PASSWORD });
    expect(esun.logins).toBe(3);
    await twice(p, "Try again");
    expect(esun.logins).toBe(4);
    await p.open("/setup?at=login");
    await twice(p, "See if it works");
    expect(esun.logins).toBe(5);
    // A new page is a new try
    await p.press("Try again");
    expect(esun.logins).toBe(6);
  });

  it("is no second try of a refused password, which is tried again only on request", async () => {
    const server = testServer();
    const { env, esun } = server;
    await saveLogin(env);
    esun.refuse = { message: "login error", code: "AGA0000" };
    const p = await signedIn(server, "/setup?at=new-password");
    await p.press("Next", { password: "wrong-one" });
    expect(esun.logins).toBe(1);
    await p.press("Next", { password: "wrong-one" });
    expect(p.text).toContain("didn't accept that password");
    expect(esun.logins).toBe(1);
    await twice(p, "Try the same again");
    expect(p.text).toContain("didn't accept that password");
    expect(esun.logins).toBe(2);
    esun.refuse = null;
    await p.press("Try the same again");
    expect(p.text).toContain("Done.");
    expect(esun.logins).toBe(3);
  });
});

describe("settings", () => {
  const connect = async (env: Parameters<typeof saveCredentials>[0], redirect = CLAUDE) => {
    const p = new Person(env);
    await p.open(await signInLink(p, redirect));
    await p.press("Allow", { pin: PIN });
  };

  it("opens only with the PIN, for 15 minutes, from its own pages", async () => {
    const server = testServer();
    await saveLogin(server.env);
    const p = await new Person(server.env).open("/setup");
    await p.press("Next", { pin: "000000" });
    expect(p.status).toBe(400);
    expect(p.cookie).toBe("");
    expect(await p.see("Settings", "1 Wrong PIN")).toContain("That PIN isn't right");
    const elsewhere = await p.copy().go(p.form("Next", { pin: PIN }, { Origin: "https://evil.example" }));
    expect(elsewhere.cookie).toBe("");
    await elsewhere.see("Settings", "1 From another site");

    await p.press("Next", { pin: PIN });
    expect(await p.see("Settings", "2 List")).toMatch(/E\.SUN login Practice, account 8840•••••78 Orders Off Assistants None yet/);
    await p.follow("Orders");
    const stale = p.form("20,000 TWD");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 16 * 60_000 });
    await p.go(stale);
    expect(await p.see("Settings", "1 Expired")).toContain("It's been a while");
    expect((await server.owner.settings()).orders).toBe("off");
    await p.press("Next", { pin: PIN });
    expect(p.text).toContain("How much in one day");

    // Without the visit's cookie nothing changes
    const stranger = p.copy();
    stranger.cookie = "esun_setup=forged";
    await stranger.press("20,000 TWD");
    expect(stranger.text).toContain("Enter your PIN again");
    expect((await server.owner.settings()).orders).toBe("off");
    expect((await p.go(new Request(`${ORIGIN}/setup`, { method: "DELETE" }))).status).toBe(405);
  });

  it("turns orders on with one answer", async () => {
    const server = testServer();
    await saveLogin(server.env);
    const p = await signedIn(server);
    await p.follow("Orders");
    const asked = await p.see("Orders", "1 How much in one day");
    expect(asked).toContain("You approve each order with your PIN.");
    await p.press("20,000 TWD");
    expect(await p.see("Orders", "2 On")).toContain("Up to 20,000 TWD a day, and 20,000 TWD in one order.");
    expect(await server.owner.settings()).toEqual({ orders: "on", dailyLimitTwd: 20_000, perOrderLimitTwd: 20_000, actionsPerHour: 10, confirm: "page" });
    await p.press("Close settings");
    expect(await p.see("Settings", "9 Finished")).toContain("You can close this page.");
    expect((await p.open("/setup")).text).toContain("Enter your PIN");
  });

  it("changes each limit on its own, within its bounds", async () => {
    const server = testServer();
    const { owner } = server;
    await saveLogin(server.env);
    const p = await signedIn(server);
    await p.follow("Orders");
    await p.follow("Another amount");
    await p.see("Orders", "1 Another amount");
    for (const bad of ["lots", "10,000,001", "-5", "1.5"]) await p.press("Save", { amount: bad });
    expect(await p.see("Orders", "1 Not an amount")).toContain("whole number from 0 to 10,000,000");
    expect((await owner.settings()).orders).toBe("off");
    await p.press("Save", { amount: "300,000" });
    expect(await owner.settings()).toMatchObject({ orders: "on", dailyLimitTwd: 300_000, perOrderLimitTwd: 50_000 });

    await p.follow("Change this");
    expect(await p.see("Orders", "3 List")).toMatch(/in one day 300,000 TWD .*in one order 50,000 TWD .*in an hour 10 .*With your PIN/);
    await p.follow("At most in one order");
    expect(await p.see("Orders", "4 In one order")).not.toContain("500,000");
    await p.follow("Another amount");
    await p.press("Save", { amount: "300001" });
    expect(await p.see("Orders", "4 More than the day")).toContain("That's more than your 300,000 TWD for one day");
    await p.press("Save", { amount: "300000" });
    // Less for the day lowers what one order may be
    await p.follow("At most in one day");
    await p.press("100,000 TWD");
    expect(await owner.settings()).toMatchObject({ dailyLimitTwd: 100_000, perOrderLimitTwd: 100_000 });

    await p.follow("Orders and changes in an hour");
    await p.see("Orders", "4 In one hour");
    await p.follow("Another number");
    await p.press("Save", { amount: "0" });
    expect(p.text).toContain("from 1 to 60");
    await p.open("/setup?at=hour");
    await p.press("5");

    await p.follow("How you approve");
    await p.see("Orders", "4 How to approve", { words: 45 });
    await p.press("In the chat");
    expect(await owner.settings()).toEqual({ orders: "on", dailyLimitTwd: 100_000, perOrderLimitTwd: 100_000, actionsPerHour: 5, confirm: "chat" });

    await p.follow("Turn orders off");
    await p.see("Orders", "4 Turn off");
    await p.press("Turn off");
    expect(await owner.settings()).toMatchObject({ orders: "off", confirm: "chat" });
    // Turning them on again says what's true with the answer kept from before
    await p.follow("Orders");
    expect(await p.see("Orders", "1 With approval in the chat")).toContain("You say yes to each order in the chat.");
  });

  it("turns nothing on from a page that was open when the login changed, or orders were turned off", async () => {
    const server = testServer();
    const { env, owner } = server;
    await saveLogin(env);
    const p = await signedIn(server);
    await p.open("/setup?at=orders");
    const forPractice = p.copy();
    const mistyped = await p.copy().open("/setup?at=day&other");
    const tooMuch = await p.copy().open("/setup?at=order&other");
    await owner.saveSettings({ orders: "on" });
    await p.open("/setup?at=day");
    const whileOn = p.copy();
    const inTheChat = await p.copy().open("/setup?at=confirm");
    await owner.saveSettings({ orders: "off" });
    await whileOn.press("100,000 TWD");
    expect(await owner.settings()).toMatchObject({ orders: "off", dailyLimitTwd: 100_000 });
    expect(whileOn.text).toContain("How much in one day");

    await saveLogin(env, "production");
    await forPractice.press("20,000 TWD");
    expect(forPractice.status).toBe(400);
    expect(await forPractice.see("Orders", "2 The login has changed")).toContain("Another window did that, so nothing was saved here.");
    await inTheChat.press("In the chat");
    expect(inTheChat.text).toContain("login has changed");
    // Not after correcting the amount either
    await mistyped.press("Save", { amount: "lots" });
    expect(mistyped.text).toContain("Type a whole number");
    await tooMuch.press("Save", { amount: "9,000,000" });
    expect(tooMuch.text).toContain("That's more than your");
    for (const page of [mistyped, tooMuch]) expect((await page.press("Save", { amount: "20,000" })).text).toContain("login has changed");
    expect(await owner.settings()).toEqual(DEFAULT_SETTINGS);
    await forPractice.follow("Go on");
    await forPractice.press("20,000 TWD");
    expect(await owner.settings()).toMatchObject({ orders: "on", confirm: "page" });
  });

  it("changes one limit and leaves another window's change to the others", async () => {
    const server = testServer();
    const { env, owner } = server;
    await saveLogin(env);
    const p = await signedIn(server);
    await owner.saveSettings({ orders: "on", dailyLimitTwd: 300_000, perOrderLimitTwd: 100_000 });
    await p.open("/setup?at=hour");
    const vault = env.vaults.get("owner")!;
    const save = vault.saveSettings.bind(vault);
    vault.saveSettings = async (...args) => {
      vault.saveSettings = save;
      await save({ perOrderLimitTwd: 20_000 });
      return save(...args);
    };
    await p.press("5");
    expect(await owner.settings()).toMatchObject({ actionsPerHour: 5, perOrderLimitTwd: 20_000 });
  });

  it("reads the amounts people type", () => {
    const bounds = { min: 0, max: 10_000_000 };
    expect(["100,000", " 100 000 ", "0", "10000000"].map((t) => readAmount(t, bounds))).toEqual([100_000, 100_000, 0, 10_000_000]);
    expect(["", "1e5", "1.5", "-1", "+1", "0x10", "10000001", "100k", "１００"].map((t) => readAmount(t, bounds))).toEqual(Array(9).fill(null));
  });

  it("tests, renews and removes the E.SUN login", async () => {
    const server = testServer();
    const { env, esun, owner } = server;
    await saveLogin(env);
    const p = await signedIn(server);
    await p.follow("E.SUN login");
    expect(await p.see("E.SUN login", "1 Login")).toContain("The certificate ends on 2027-06-30.");
    await p.press("See if it works");
    expect(await p.see("E.SUN login", "2 It works")).toContain("It works");

    await p.open("/setup?at=new-password");
    await p.see("E.SUN login", "2 New password");
    const typed = p.form("Next", { password: "the-new-one" });
    const twice = typed.clone() as Request;
    const { version } = (await owner.credentials())!;
    await Promise.all([p.go(typed), p.copy().go(twice)]);
    expect((await owner.credentials())!.version).toBe(version + 1);
    expect(await openCredentials(env, (await owner.credentials())!.sealed)).toMatchObject({ password: "the-new-one", account: ACCOUNT, certificateCN: "A1" });

    await p.open("/setup?at=login");
    await p.follow("Remove it");
    await p.see("E.SUN login", "2 Remove");
    await p.press("Remove");
    expect(await p.see("E.SUN login", "3 Removed")).toContain("deleted here");
    expect(await owner.credentials()).toBeNull();
    expect(esun.forgotten).toBe(1);
    expect((await p.follow("Back to settings")).text).toContain("Not set up yet");
    await p.open("/setup?at=login");
    expect(p.text).toContain("Choose your key file");
  });

  it("asks for the login again once the server's key changed, and keeps the saved one", async () => {
    const server = testServer();
    const { env, esun, owner } = server;
    await saveLogin(env);
    const saved = await owner.credentials();
    env.TOKEN_ENCRYPTION_KEY = "b".repeat(64);
    const p = await signedIn(server, "/setup?at=login");
    esun.refuse = { message: "The saved login can't be opened", code: LOGIN_UNREADABLE };
    await p.press("See if it works");
    expect(await p.see("E.SUN login", "2 The server's key changed")).toContain("Add your login again");
    await p.open("/setup?at=new-password");
    await p.press("Next", { password: "another" });
    expect(p.text).toContain("Add your login again");
    expect(await owner.credentials()).toEqual(saved);
    await p.follow("Start");
    expect(p.text).toContain("Choose your key file");
  });

  it("tries each password typed on the same page, and nothing once the login is removed", async () => {
    const server = testServer();
    const { env, esun } = server;
    await saveLogin(env);
    const p = await signedIn(server, "/setup?at=login");
    const test = p.form("See if it works");
    await p.go(test.clone() as Request);
    expect(p.text).toContain("It works");
    await p.open("/setup?at=new-password");
    const [same, another] = [p.form("Next", { password: PASSWORD }), p.form("Next", { password: "wrong-one" })];
    await p.go(same);
    expect(p.text).toContain("Done.");
    esun.refuse = { message: "login error", code: "AGA0000" };
    await p.go(another);
    expect(p.text).toContain("didn't accept that password");
    expect(esun.logins).toBe(1);
    const again = p.form("Try the same again");
    // A page that was open before says so, and tries nothing
    await p.go(test);
    expect(p.text).toContain("Your E.SUN login has changed");
    await p.open("/setup?at=remove");
    await p.press("Remove");
    await p.go(again);
    expect(p.text).toContain("Your E.SUN login has changed");
    expect(esun.logins).toBe(1);
    await p.follow("Go on");
    expect(p.text).toContain("Choose your key file");
  });

  it("saves no password for a login it wasn't typed for", async () => {
    const server = testServer();
    const { env, esun, owner } = server;
    await saveLogin(env);
    const p = await signedIn(server, "/setup?at=new-password");
    expect(p.text).toContain("Account 8840•••••78.");
    await saveCredentials(env, { ...(await openCredentials(env, (await owner.credentials())!.sealed)), account: "99990000001", password: "the-other-one" });
    await p.press("Next", { password: "for account 8840" });
    expect(p.status).toBe(400);
    expect(await p.see("E.SUN login", "3 It has changed")).toContain("Another window did that, so nothing was saved here.");
    expect((await openCredentials(env, (await owner.credentials())!.sealed)).password).toBe("the-other-one");
    expect(esun.logins).toBe(0);
    await p.follow("Go on");
    expect(p.text).toContain("Account 9999•••••01.");
    await p.press("Next", { password: "for account 9999" });
    expect((await openCredentials(env, (await owner.credentials())!.sealed)).password).toBe("for account 9999");
  });

  it("asks for no password again when another login was saved while E.SUN was asked", async () => {
    const server = testServer();
    const { env, esun, owner } = server;
    await saveLogin(env);
    const p = await signedIn(server, "/setup?at=new-password");
    const empty = p.copy();
    const session = env.ESUN.get("owner" as never) as unknown as { reconfigure: (press: string, version: number) => Promise<unknown> };
    const { reconfigure } = session;
    session.reconfigure = async (...args) => {
      const answer = await reconfigure(...args);
      await saveCredentials(env, { ...(await openCredentials(env, (await owner.credentials())!.sealed)), account: "99990000001", password: "the-other-one" });
      return answer;
    };
    esun.refuse = { message: "login error", code: "AGA0000" };
    await p.press("Next", { password: "for account 8840" });
    await empty.press("Next", { password: "" });
    for (const page of [p, empty]) expect(page.text).toContain("Your E.SUN login has changed");
    expect((await openCredentials(env, (await owner.credentials())!.sealed)).password).toBe("the-other-one");
    expect(esun.logins).toBe(1);
  });

  it("removes only the login it was asked about", async () => {
    const server = testServer();
    const { env, owner } = server;
    await saveLogin(env);
    const p = await signedIn(server, "/setup?at=remove");
    await saveCredentials(env, { ...(await openCredentials(env, (await owner.credentials())!.sealed)), password: "a-new-one" });
    await p.press("Remove");
    expect(p.text).toContain("login has changed");
    expect(await owner.credentials()).not.toBeNull();
    await p.open("/setup?at=remove");
    const late = p.form("Remove");
    await p.go(late.clone() as Request);
    expect(await owner.credentials()).toBeNull();
    await p.go(late);
    expect(p.text).toContain("login is removed");
  });

  it("lists the assistants and disconnects one", async () => {
    const server = testServer();
    const { env } = server;
    await saveLogin(env);
    const p = await signedIn(server);
    await p.follow("Assistants");
    await p.see("Assistants", "1 None");
    await connect(env);
    await connect(env, "https://chatgpt.com/connector_platform_oauth_redirect");
    await p.open("/setup");
    expect(p.text).toMatch(/Assistants .*Claude/);
    await p.follow("Assistants");
    expect(await p.see("Assistants", "1 List")).toMatch(/Claude Since \d+ \w+ 20\d\d/);
    await p.follow("ChatGPT");
    expect(await p.see("Assistants", "2 Disconnect")).toContain("Disconnect ChatGPT?");
    const twice = p.form("Disconnect");
    await p.press("Disconnect");
    await p.see("Assistants", "3 Disconnected");
    await p.go(twice);
    await p.open("/setup?at=assistants");
    expect(p.text).toContain("Claude");
    expect(p.text).not.toContain("ChatGPT");
    await p.open("/setup?at=assistant&id=gone");
    expect(p.text).toContain("Who can see your account?");
    // With one connected, the end of the steps says what it can do
    expect((await p.open("/setup?at=login")).status).toBe(200);
    await p.open("/setup?at=new-password");
    await p.press("Next", { password: PASSWORD });
    expect(await p.see("Set up", "6 Done, with an assistant")).toContain("Done. Your assistant can see your holdings.");
    await p.follow("Let it prepare orders too");
    expect(p.text).toContain("How much in one day");
  });

  it("offers updates only while they're off", async () => {
    const off = testServer({ UPDATES_OFF: "unknown" });
    await saveLogin(off.env);
    const p = await signedIn(off);
    await p.follow("Updates");
    await p.see("Updates", "1 Turn on");
    expect(p.link("Open GitHub")).toMatch(new RegExp(`^${ORIGIN}/updates/`));
    await p.open(new URL(p.link("Open GitHub")).pathname);
    expect(await p.see("Updates", "2 By hand", { technical: true, words: 60 })).toContain("Commit changes");

    const on = await signedIn(testServer(), "/setup?at=updates");
    expect(on.text).toMatch(/^Settings/);
    expect(on.text).not.toContain("Updates");
  });
});

describe("approving an order", () => {
  const LIMITS: OrderSettings = { ...DEFAULT_SETTINGS, orders: "on", dailyLimitTwd: 500_000, perOrderLimitTwd: 300_000, actionsPerHour: 60 };

  async function desk(environment: "simulation" | "production" = "production", extra: Parameters<typeof testServer>[0] = {}) {
    let ahead = 0;
    const server = testServer(extra, () => Date.now() + ahead);
    if (!demoMode(server.env)) await saveLogin(server.env, environment);
    await server.owner.saveSettings(LIMITS);
    const p = new Person(server.env);
    const path = (url: string) => new URL(url).pathname;
    return {
      ...server,
      p,
      later: (ms: number) => void (ahead += ms),
      sent: () => server.esun.client.calls.filter((c) => ["placeOrder", "modifyPrice", "cancelQuantity"].includes(c)).length,
      place: async (order: Partial<OrderRequest> = {}) => path((await preparePlace(server.env, ORIGIN, accountFor(server.env), { ...BUY, ...order })).approveUrl),
      /** An order already at E.SUN */
      standing: async (order: Partial<OrderRequest> = {}) => {
        const { id } = await preparePlace(server.env, ORIGIN, accountFor(server.env), { ...BUY, ...order });
        return (await execute(server.env, accountFor(server.env), id)).orderNo!;
      },
      change: async (no: string, price: number) => path((await prepareChangePrice(server.env, ORIGIN, accountFor(server.env), no, price)).approveUrl),
      cancel: async (no: string, shares: number | "all" = "all") => path((await prepareCancel(server.env, ORIGIN, accountFor(server.env), no, shares)).approveUrl),
    };
  }

  it("shows the order, then asks for the PIN, then sends that order once", async () => {
    const { p, place, esun, sent } = await desk();
    await p.open(await place());
    const order = await p.see("Approve", "1 Buy");
    expect(order).toMatch(/^Real money Buy 3,000 shares of E\.SUN FHC\? 108,000 TWD At most 36\.00 each, stock 2884 玉山金\. Buy Don't buy/);
    expect(order).toContain("Buy 3,000 shares (3 lots) of 2884 at 36.00 TWD, ROD, cash, regular session");
    expect(p.headers.get("Referrer-Policy")).toBe("same-origin");
    // Nothing a password manager could fill in, and "Buy" only opens the next page
    expect(p.html).not.toMatch(/type="password"/);
    await p.press("Buy");
    expect(await p.see("Approve", "2 PIN")).toContain("Real money Enter your PIN To buy 3,000 shares of E.SUN FHC for 108,000 TWD.");
    expect(p.html.match(/<button/g)).toHaveLength(1);
    expect(p.html).toContain('data-busy="Sending…"');
    expect(sent()).toBe(0);

    await p.press("Buy", { pin: "111111" });
    expect(p.status).toBe(400);
    expect(await p.see("Approve", "2 Wrong PIN")).toContain("That PIN isn't right");
    expect(sent()).toBe(0);
    await p.press("Buy", { pin: PIN });
    expect(await p.see("Approve", "3 Sent")).toContain("Sent to E.SUN");
    expect(esun.client.placed).toMatchObject([{ stockNo: "2884", buySell: "B", odPrice: 36, orgQtyShare: 3000 }]);

    // Back, reload, and the first screen again
    await p.reload();
    expect(await p.see("Approve", "4 Opened again")).toContain("Already sent to E.SUN");
    expect(sent()).toBe(1);
  });

  it("sends nothing from the first screen or without the PIN, whatever is posted", async () => {
    const { p, place, sent, owner } = await desk();
    const at = await place();
    const post = (path: string, body: Record<string, string>, headers: Record<string, string> = { Origin: ORIGIN }) =>
      p.go(new Request(`${ORIGIN}${path}`, { method: "POST", headers: { "CF-Connecting-IP": "203.0.113.9", ...headers }, body: new URLSearchParams(body) }));
    // "Buy" on the first page with the right PIN in the same request, before the wrong tries below lock it
    await post(at, { answer: "yes", pin: PIN });
    expect(p.text).toContain("Enter your PIN");
    // The right PIN, but from another site or from none
    await post(at, { pin: PIN }, { Origin: "https://evil.example" });
    expect(await p.see("Approve", "1 From another site")).toContain("didn't come from this page");
    for (const [body, headers] of [[{ pin: PIN }, {}], [{ answer: "yes" }, {}], [{ answer: "yes" }, { Origin: "https://evil.example" }], [{ answer: "no" }, { Origin: "https://evil.example" }]] as [Record<string, string>, Record<string, string>][]) {
      await post(at, body, headers);
      expect(p.status).toBe(400);
      expect(p.text).toContain("Don't buy");
      expect(p.html).not.toMatch(/type="password"/);
    }
    expect(sent()).toBe(0);
    for (const path of [at, `${at}?step=2`, `${at}?step=done`]) {
      for (const body of [{}, { answer: "yes" }, { pin: "" }, { "certificate-password": PIN }, { username: PIN }] as Record<string, string>[]) await post(path, body);
      // No address opens the PIN page: an assistant could give one, and a password manager might then press "Buy" there
      for (const link of [path, `${path}${path.includes("?") ? "&" : "?"}pin=${PIN}&answer=yes`]) {
        await p.open(link);
        expect(p.text, link).toContain("Don't buy");
        expect(p.html, link).not.toMatch(/type="password"/);
      }
    }
    expect(sent()).toBe(0);
    expect((await owner.budget()).usedTwd).toBe(0);
    // "No" wins over a PIN in the same request
    await post(at, { answer: "no", pin: PIN });
    expect(p.text).toContain("OK, this wasn't bought.");
    expect(sent()).toBe(0);
  });

  it("really refuses the order on \"Don't buy\"", async () => {
    const { p, place, sent } = await desk();
    const at = await place();
    await p.open(at);
    const pin = await p.copy().press("Buy");
    await p.press("Don't buy");
    expect(await p.see("Approve", "3 Not bought")).toContain("OK, this wasn't bought.");
    await pin.press("Buy", { pin: PIN });
    expect(pin.text).toContain("OK, this wasn't bought.");
    expect(sent()).toBe(0);
    expect((await p.open(at)).text).toContain("OK, this wasn't bought.");
  });

  it("doesn't say it wasn't bought when it was sent already", async () => {
    const { p, place, sent } = await desk();
    await p.open(await place());
    const no = p.copy();
    await p.press("Buy");
    await p.press("Buy", { pin: PIN });
    await no.press("Don't buy");
    expect(no.text).toContain("Already sent to E.SUN");
    expect(sent()).toBe(1);
  });

  it("says that only this one wasn't sent when another one like it was, or may have been", async () => {
    const { p, place, esun, sent } = await desk();
    const answer = async (at: string, yes: boolean) => {
      await p.open(at);
      if (!yes) return p.press("Don't buy");
      await p.press("Buy");
      return p.press("Buy", { pin: PIN });
    };
    await answer(await place(), true);
    const second = await place({ price: 35 });
    await answer(second, false);
    const said = "OK, this one wasn't sent. You said yes to another one like it, which was sent. Check your orders in the E.SUN app.";
    expect(await p.see("Approve", "3 Not bought, another one was")).toContain(said);
    expect((await p.open(second)).text).toContain(said);

    esun.client.placeOrder = async () => {
      throw new EsunError("timed out", undefined, true);
    };
    await answer(await place({ shares: 1000 }), true);
    await answer(await place({ shares: 1000 }), false);
    expect(await p.see("Approve", "3 Not bought, another one may have been")).toContain("another one like it, which may have been sent.");
    expect(sent()).toBe(1);
  });

  it("says before the answer when another one like it was sent, or may have been, and asks for nothing more", async () => {
    const { p, place, esun, owner, sent } = await desk();
    const buy = async (at: string) => {
      await p.open(at);
      await p.press("Buy");
      return p.press("Buy", { pin: PIN });
    };
    await p.open(await place());
    await p.press("Don't buy");
    expect((await p.open(await place())).text).not.toContain("another one like it");
    await buy(await place());

    const said = "You said yes to another one like it, which was sent. Check your orders in the E.SUN app first.";
    const again = await place({ price: 35 });
    await p.open(again);
    const asked = await p.see("Approve", "1 Buy, another one was sent");
    expect(asked).toContain(`${said} Buy Don't buy`);
    expect(asked).toContain("The other one: Buy 3,000 shares (3 lots) of 2884 at 36.00 TWD");
    await p.press("Buy");
    expect(await p.see("Approve", "2 PIN, another one was sent")).toContain(said);
    await p.press("Buy", { pin: PIN });
    expect(p.text).toContain("Sent to E.SUN");
    expect(sent()).toBe(2);
    expect((await p.open(await place({ shares: 2000 }))).text).not.toContain("another one like it");

    esun.client.placeOrder = async () => {
      throw new EsunError("timed out", undefined, true);
    };
    await buy(await place({ shares: 1000 }));
    const third = await place({ shares: 1000 });
    expect((await p.open(third)).text).toContain("another one like it, which may have been sent. Check your orders");
    owner.answeredTickets = (async () => {
      throw new Error("Network connection lost.");
    }) as never;
    expect((await p.open(third)).text).toMatch(/^Real money Buy 1,000 shares/);
    expect(p.text).not.toContain("another one like it");
  });

  it("sends once on a double press, and both get the same answer", async () => {
    const { p, place, esun, sent } = await desk();
    const send = esun.client.placeOrder.bind(esun.client);
    let sending = () => {};
    esun.client.placeOrder = async (...args: Parameters<typeof send>) => {
      sending();
      await new Promise((r) => setTimeout(r, 30));
      return send(...args);
    };
    for (const [i, when] of ["at the same moment", "while the first is being sent"].entries()) {
      const started = new Promise<void>((r) => (sending = r));
      await p.open(await place({ price: 26 + i }));
      await p.press("Buy");
      const second = p.copy();
      const no = await p.copy().open(p.address.split("?")[0]!);
      const press = (who: Person) => who.press("Buy", { pin: PIN });
      await Promise.all([press(p), (i ? started : Promise.resolve()).then(() => press(second)), started.then(() => no.press("Don't buy"))]);
      for (const who of [p, second, no]) expect(who.text, when).toMatch(/^(?:Sent|Already sent) to E\.SUN/);
      expect(sent()).toBe(i + 1);
    }
  });

  it("sends nothing once it expired or the E.SUN key changed, even from an open PIN page", async () => {
    const { env, p, place, later, sent } = await desk();
    await p.open(await place());
    await p.press("Buy");
    later(TICKET_TTL_MS + 1000);
    await p.press("Buy", { pin: PIN });
    expect(p.status).toBe(404);
    expect(await p.see("Approve", "Expired")).toContain("This order has expired It wasn't sent.");

    await p.open(await place({ price: 35 }));
    await p.press("Buy");
    await saveLogin(env);
    await p.press("Buy", { pin: PIN });
    expect(p.status).toBe(404);
    expect(await p.see("Approve", "Gone")).toContain("This order isn't here any more");
    expect(sent()).toBe(0);
    for (const at of ["/approve/nope", `/approve/${"x".repeat(22)}`]) expect((await p.open(at)).status).toBe(404);
  });

  it("sends the order that was shown, not a later one", async () => {
    const { p, place, esun } = await desk();
    await p.open(await place());
    await p.press("Buy");
    await place({ shares: 9000, price: 30 });
    await p.press("Buy", { pin: PIN });
    expect(esun.client.placed).toMatchObject([{ odPrice: 36, orgQtyShare: 3000 }]);
  });

  it("asks the same way to sell, change a price and cancel", async () => {
    const { p, place, standing, change, cancel, esun } = await desk("simulation");
    await p.open(await place({ side: "sell" }));
    expect(await p.see("Approve", "1 Sell")).toContain("Practice, no real money Sell 3,000 shares of E.SUN FHC? 108,000 TWD At least 36.00 each, stock 2884 玉山金.");
    await p.press("Don't sell");
    expect(p.text).toContain("OK, this wasn't sold.");

    const no = await standing();
    const at = await change(no, 36.5);
    await p.open(at);
    expect(await p.see("Approve", "1 Change the price")).toContain("Change the price to 36.50? 109,500 TWD To buy 3,000 shares of E.SUN FHC. The price is 36.00 now, stock 2884 玉山金.");
    await p.press("Keep 36.00");
    expect(p.text).toContain("the price stays 36.00");
    await p.open(await change(no, 36.5));
    await p.press("Change it");
    expect(await p.see("Approve", "2 PIN to change")).toContain("To change the price from 36.00 to 36.50, for 3,000 shares of E.SUN FHC.");
    await p.press("Change it", { pin: PIN });
    expect(await p.see("Approve", "3 Sent, practice")).toContain("Practice, no real money Sent to E.SUN");
    expect(esun.client.placed[0]!.odPrice).toBe(36.5);

    await p.open(await cancel(no, 1000));
    expect(await p.see("Approve", "1 Cancel a part")).toContain("Cancel part of your order? 1,000 of 3,000 shares They're waiting to be bought at 36.50 each, stock 2884.");
    await p.press("Cancel that part");
    expect(p.text).toContain("To cancel 1,000 of 3,000 shares in your order to buy stock 2884.");
    await p.press("Cancel that part", { pin: PIN });
    expect(esun.client.placed[0]!.celQtyShare).toBe(1000);
    await p.open(await cancel(no));
    expect(await p.see("Approve", "1 Cancel")).toContain("Cancel your order? 2,000 shares");
    await p.press("Keep it");
    expect(p.text).toContain("your order stays");
    await p.open(await cancel(no));
    await p.press("Cancel the order");
    await p.press("Cancel the order", { pin: PIN });
    expect(esun.client.placed[0]!.celQtyShare).toBe(3000);
  });

  it.each([
    [{ trade: "margin" }, "Paid with money you borrow (融資)."],
    [{ trade: "margin", side: "sell" }, "Sells shares bought with borrowed money (融資)."],
    [{ trade: "short", side: "sell" }, "Sells shares you borrow and must buy back (融券)."],
    [{ trade: "short" }, "Gives back shares you borrowed (融券)."],
    [{ trade: "day_trade_sell", side: "sell" }, "You must buy them back today (當沖)."],
    [{ session: "after_hours_odd", shares: 10 }, "as an odd lot (盤後零股)."],
    [{ session: "emerging" }, "no daily price limits (興櫃)."],
    [{ timeInForce: "IOC" }, "What doesn't trade at once is cancelled (IOC)."],
    [{ timeInForce: "FOK" }, "All of it at once, or nothing (FOK)."],
  ] as [Partial<OrderRequest>, string][])("points out what's unusual on both screens: %o", async (order, note) => {
    const { p, place } = await desk();
    await p.open(await place(order));
    expect(await p.see("Unusual orders", note)).toContain(note);
    expect(p.html).toContain('class="warn"');
    await p.press(order.side === "sell" ? "Sell" : "Buy");
    expect(await p.see("Unusual orders", `PIN: ${note}`)).toContain(note);
  });

  it("says that an order after the close trades at the closing price, and the most that can come to", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 21, 6, 5) });
    const { p, place, standing, cancel, owner } = await desk();
    await owner.saveSettings({ perOrderLimitTwd: 200_000, dailyLimitTwd: 200_000 });
    const order = { session: "after_hours", price: undefined } as const;
    await p.open(await place(order));
    const note = "at the day's closing price (盤後定價).";
    expect(await p.see("Unusual orders", note)).toContain(note);
    expect(p.text).toContain("At most 91,350 TWD At the day's closing price, at most 30.45 each,");
    await p.press("Buy");
    expect(await p.see("Unusual orders", `PIN: ${note}`)).toContain(note);
    expect(p.text).toContain("for at most 91,350 TWD.");
    await p.open(await cancel(await standing(order)));
    expect(p.text).toContain(note);
    expect(p.text).not.toContain("0.00");
  });

  it("fits a page with everything unusual at once, and has nothing to point out on a plain order", async () => {
    const { p, place } = await desk();
    await p.open(await place({ trade: "short", side: "sell", timeInForce: "FOK" }));
    await p.see("Unusual orders", "Two at once");
    await p.open(await place());
    expect(p.html).not.toContain('class="warn"');
    await p.open(await place({ shares: 1, session: "intraday_odd", symbol: "1101" }));
    expect(p.text).toContain("Buy 1 share of stock 1101? 36 TWD At most 36.00 each, stock 1101.");
  });

  it("says what E.SUN and the limits have against it", async () => {
    const { p, place, esun, owner, sent } = await desk();
    const answer = async (at: string) => {
      await p.open(at);
      await p.press("Buy");
      return p.press("Buy", { pin: PIN });
    };
    esun.client.placeOrder = async () => {
      throw new EsunError("Not enough money to buy", "AGR0021");
    };
    await answer(await place());
    expect(await p.see("Approve", "3 Refused by E.SUN")).toContain("It wasn't accepted It didn't go through: Not enough money to buy (AGR0021). It changed nothing at E.SUN.");

    esun.client.placeOrder = async () => {
      throw new EsunError("timed out", undefined, true);
    };
    const lost = await place();
    await answer(lost);
    expect(await p.see("Approve", "3 Unknown")).toContain("We don't know if it was sent Check your orders in the E.SUN app before you try again.");
    await p.open(lost);
    expect(p.text).toContain("We don't know if it was sent");

    const over = await place();
    await owner.saveSettings({ ...LIMITS, perOrderLimitTwd: 1000 });
    await answer(over);
    expect(await p.see("Approve", "3 Over a limit")).toContain("It wasn't sent This order is about 108,000 TWD; the limit for one order is 1,000 TWD.");
    expect(p.link("Change your limits")).toBe("/setup?at=orders");
    await owner.saveSettings({ ...LIMITS, orders: "off" });
    await answer(await place({ price: 35 }));
    expect(await p.see("Approve", "3 Orders are off")).toContain("It wasn't sent Orders are turned off");
    expect(sent()).toBe(0);
  });

  it("knows nothing while the order is being sent, and says so", async () => {
    const { p, place, owner } = await desk();
    const at = await place();
    await owner.takeTicket(at.slice("/approve/".length));
    await p.open(at);
    expect(await p.see("Approve", "3 Being sent")).toContain("We don't know if it was sent");
  });

  it("locks out after wrong PINs, with the order still waiting", async () => {
    const { p, place, sent } = await desk();
    await p.open(await place());
    await p.press("Buy");
    for (let i = 0; i < 6; i++) await p.press("Buy", { pin: "111111" });
    expect(await p.see("Approve", "2 Too many wrong PINs")).toContain("Too many wrong PINs");
    await p.press("Buy", { pin: PIN });
    expect(sent()).toBe(0);
  });

  it("keeps a made-up order made up", async () => {
    const { p, place, sent } = await desk("simulation", { ESUN_DEMO: "1" });
    await p.open(await place());
    expect(await p.see("Approve", "1 Demo")).toContain("Demo, no real money");
    await p.press("Buy");
    await p.press("Buy", { pin: PIN });
    expect(p.text).toContain("Demo, no real money");
    expect(sent()).toBe(0);
  });

  it("tells the assistant that the person said no", async () => {
    const { env, place } = await desk();
    const id = (await place()).slice("/approve/".length);
    expect(await decline(env, id)).toMatchObject({ status: "declined" });
    expect(await decline(env, id)).toMatchObject({ status: "declined" });
    expect(await execute(env, accountFor(env), id)).toMatchObject({ status: "declined" });
  });
});
