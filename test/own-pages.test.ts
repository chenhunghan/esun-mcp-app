import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accountFor } from "../src/backend.js";
import { openCredentials } from "../src/credentials.js";
import type { DecodedCertificate } from "../src/esun/pkcs12.js";
import { app } from "../src/local/app.js";
import { keyLock } from "../src/local/key-lock.js";
import { preparePlace } from "../src/orders.js";
import { DEFAULT_SETTINGS } from "../src/vault.js";
import { ORIGIN } from "./support/env.js";
import { Person, testServer } from "./support/person.js";

vi.mock("../src/market.js", async (original) => ({ ...(await original<object>()), stockToday: async () => ({ name: "玉山金", nameEn: "E.SUN FHC", band: null }) }));
/** What the next certificate says instead of the one in the file */
let instead: Partial<DecodedCertificate> | undefined;
vi.mock("../src/esun/pkcs12.js", async (original) => {
  const real = await original<typeof import("../src/esun/pkcs12.js")>();
  return { ...real, decodePkcs12: async (file: Uint8Array, password: string) => ({ ...(await real.decodePkcs12(file, instead ? CERTIFICATE : password)), ...instead }) };
});

const PIN = "246810";
const PASSWORD = "esun-login-password";
const CERTIFICATE = "certpass";
const ACCOUNT = "88400001178";
const ini = (account = ACCOUNT) => new File([`[Core]\nEntry = https://esuntradingapi-simulation.esunsec.com.tw/api/v1\n[Api]\nKey = the-api-key\nSecret = the-api-secret\n[User]\nAccount = ${account}\n`], "config.ini");
const p12 = () => new File([readFileSync("test/fixtures/esun/cert1/legacy.p12")], "R123456789.p12");

beforeEach(() => {
  instead = undefined;
  vi.stubGlobal("fetch", () => {
    throw new Error("The tests must not reach another service");
  });
});
afterEach(() => vi.unstubAllGlobals());

/** The server on the owner's own computer, before a PIN is chosen. */
function computer(extra: Parameters<typeof testServer>[0] = {}) {
  const server = testServer({ OWNER_PIN: "", OWN_COMPUTER: { ...keyLock, reset: "npx -y esun-mcp-app reset" }, ...extra });
  const { env } = server;
  const pages = app.pages({ env, origin: ORIGIN }, async (pin) => {
    if (env.OWNER_PIN) return false;
    env.OWNER_PIN = pin;
    return true;
  });
  const person = () => new Person(env, pages);
  return {
    ...server,
    person,
    async chosen() {
      return (await person().open("/setup")).press("Next", { "new-pin": PIN, again: PIN });
    },
    /** With the E.SUN login saved */
    async ready() {
      const p = await this.chosen();
      await p.press("Next", { ini: ini() });
      await p.press("Next", { password: PASSWORD });
      return p.press("Next", { p12: p12(), "certificate-password": CERTIFICATE });
    },
  };
}

describe("the first visit on the owner's own computer", () => {
  it("goes one step at a time to each assistant", async () => {
    const p = await computer().person().open("/");
    expect(await p.see("Own computer: first visit", "1 Which assistant")).toContain("Which assistant do you use?");
    for (const [name, copied] of [
      ["Claude Desktop", '"args": ["-y", "esun-mcp-app"]'],
      ["Claude Code", "claude mcp add --scope user esun -- npx -y esun-mcp-app"],
      ["Codex", "codex mcp add esun -- npx -y esun-mcp-app"],
      ["Another one", "npx -y esun-mcp-app"],
    ] as const) {
      await p.open("/");
      await p.follow(name);
      expect(await p.see("Own computer: first visit", `2 Copy for ${name}`)).toContain(copied);
      await p.follow("Copy");
      await p.see("Own computer: first visit", `3 Add to ${name}`);
      expect(p.link("Next")).toBe("/setup");
    }
  });

  it("offers a configuration that Claude Desktop can read", async () => {
    const p = await computer().person().open("/?for=desktop");
    const text = /data-copy="([^"]+)"/.exec(p.html)![1]!.replaceAll("&quot;", '"');
    expect(JSON.parse(text)).toEqual({ mcpServers: { esun: { command: "npx", args: ["-y", "esun-mcp-app"] } } });
  });
});

describe("choosing the PIN", () => {
  it("takes it twice the same, then goes straight on", async () => {
    const { env, person } = computer();
    const p = await person().open("/setup");
    expect(await p.see("Own computer: PIN", "1 Choose")).toContain("You need it to change anything here later.");
    await p.press("Next", { "new-pin": "12345", again: "12345" });
    expect(p.status).toBe(400);
    expect(await p.see("Own computer: PIN", "1 Too short")).toContain("That's too short. Use at least 6 characters.");
    await p.press("Next", { "new-pin": PIN, again: "246811" });
    expect(await p.see("Own computer: PIN", "1 Not the same")).toContain("Those two weren't the same.");
    const elsewhere = await p.copy().go(p.form("Next", { "new-pin": "999999", again: "999999" }, { Origin: "https://evil.example" }));
    expect(await elsewhere.see("Own computer: PIN", "1 From another site")).toContain("didn't come from this page");
    expect([env.OWNER_PIN, p.cookie, elsewhere.cookie]).toEqual(["", "", ""]);

    await p.press("Next", { "new-pin": PIN, again: PIN });
    expect(env.OWNER_PIN).toBe(PIN);
    expect(p.text).toContain("Choose your key file");
    expect(p.seen.join()).not.toMatch(new RegExp(`${PIN}|Secure`));
  });

  it("tells whoever comes second that theirs wasn't saved, and lets them into nothing", async () => {
    const { env, person } = computer();
    const [first, second] = [await person().open("/setup"), await person().open("/setup")];
    await Promise.all([first.press("Next", { "new-pin": PIN, again: PIN }), second.press("Next", { "new-pin": "999999", again: "999999" })]);
    expect(env.OWNER_PIN).toBe(PIN);
    expect(first.text).toContain("Choose your key file");
    expect(second.status).toBe(409);
    const said = await second.see("Own computer: PIN", "2 Another one came first");
    expect(said).toContain("There's a PIN already What you typed now wasn't saved.");
    expect(said).toContain("npx -y esun-mcp-app reset");
    expect(second.cookie).toBe("");
    await second.follow("Next");
    expect(second.text).toContain("Enter your PIN");
    // Also one that comes much later, with the PIN there is: choosing never signs anyone in
    const late = await person().go(new Request(`${ORIGIN}/setup`, { method: "POST", headers: { Origin: ORIGIN }, body: new URLSearchParams({ "new-pin": PIN, again: PIN }) }));
    expect([late.status, late.cookie]).toEqual([409, ""]);
  });

  it("names the command to start over when it's forgotten", async () => {
    const c = computer();
    await c.chosen();
    const p = await c.person().open("/setup");
    const asked = await p.see("Own computer: PIN", "3 Enter it later");
    expect(asked).toContain("npx -y esun-mcp-app reset");
    expect(asked).not.toContain("Cloudflare");
  });
});

describe("the E.SUN login on the owner's own computer", () => {
  it("takes the certificate together with its password, and keeps neither", async () => {
    const c = computer();
    const p = await c.chosen();
    await p.see("Own computer: set up", "1 Key file");
    await p.follow("I don't have it yet");
    const files = await p.see("Own computer: set up", "1 Where to get it", { words: 45 });
    expect(files).toContain("your internet address");
    expect(files).not.toContain("0.0.0.0");
    await p.follow("I have them");
    await p.press("Next", { ini: ini() });
    expect(await p.see("Own computer: set up", "2 E.SUN password")).toContain("stay on this computer");
    await p.press("Next", { password: PASSWORD });
    expect(await p.see("Own computer: set up", "3 Certificate")).toContain("the password you chose for it. A long one is safer.");
    expect(p.html).toContain('data-busy="Logging in…"');
    await p.press("Next", { p12: new File(["not DER"], "photo.p12"), "certificate-password": CERTIFICATE });
    expect(await p.see("Own computer: set up", "3 Wrong file")).toContain("isn't a certificate");
    await p.press("Next", { p12: p12(), "certificate-password": "" });
    expect(await p.see("Own computer: set up", "3 No password")).toContain("Type the certificate's password.");
    await p.press("Next", { p12: p12(), "certificate-password": "nope" });
    expect(await p.see("Own computer: set up", "3 Wrong password")).toContain("That password isn't right.");
    // Nothing of the certificate waits in the server between two tries
    expect(Object.keys((await c.owner.setupParts(p.steps)) as object).sort()).toEqual(["key", "password"]);

    await p.press("Next", { p12: p12(), "certificate-password": CERTIFICATE });
    expect(await p.see("Own computer: set up", "4 Done")).toContain("Done. Your assistant can see your holdings. It can't buy or sell anything.");
    const saved = await openCredentials(c.env, (await c.owner.credentials())!.sealed);
    expect(saved.keyPkcs8).toBeUndefined();
    expect(await keyLock.openKey(saved.lockedKey!, CERTIFICATE)).not.toBeNull();
    expect(p.seen.join()).not.toMatch(new RegExp([PASSWORD, CERTIFICATE, "the-api-secret"].join("|")));
  });

  it.each([
    ["login password", { password: PASSWORD, subjectCN: "X" }],
    ["PIN", { password: PIN, subjectCN: "X" }],
    ["account number", { password: ACCOUNT, subjectCN: "X" }],
    ["ID number", { password: "a123456789", subjectCN: "A123456789-00-00" }],
  ])("refuses a certificate password that's also the %s", async (what, { password, subjectCN }) => {
    const c = computer();
    const p = await c.chosen();
    await p.press("Next", { ini: ini() });
    await p.press("Next", { password: PASSWORD });
    instead = { subjectCN };
    await p.press("Next", { p12: p12(), "certificate-password": password });
    expect(p.status).toBe(400);
    expect(await p.see("Own computer: set up", `3 Also the ${what}`, { words: 50 })).toContain("Get the certificate with another password. This one is also your login password, PIN, account or ID number, which are kept here.");
    expect(await c.owner.credentials()).toBeNull();
    // The same certificate with a password of its own is fine
    await p.press("Next", { p12: p12(), "certificate-password": "one of its own" });
    expect(p.text).toContain("Done.");
  });

  it("asks for this computer's internet address when E.SUN doesn't let it in", async () => {
    const c = computer();
    c.esun.refuse = { message: "IP not allowed", code: "AGA0002" };
    const p = await c.ready();
    const said = await p.see("Own computer: set up", "4 Not on the list");
    expect(said).toContain("E.SUN doesn't let this computer in yet");
    expect(said).toContain("its internet address");
    expect(said).not.toContain("0.0.0.0");
  });

  it("takes no new login password that's the certificate's", async () => {
    const c = computer();
    const p = await c.ready();
    await p.open("/setup?at=new-password");
    await p.press("Next", { password: CERTIFICATE });
    expect(await p.see("Own computer: login", "2 New password is the certificate's", { words: 50 })).toContain("Not saved: it's also your certificate's password");
    for (let i = 0; i < 5; i++) await p.open("/setup?at=new-password").then((x) => x.press("Next", { password: `another ${i}` }));
    await p.open("/setup?at=new-password");
    await p.press("Next", { password: "another 6" });
    expect(await p.see("Own computer: login", "2 Too many new passwords")).toContain("Too many passwords. Nothing was saved.");
    expect((await openCredentials(c.env, (await c.owner.credentials())!.sealed)).password).not.toBe(CERTIFICATE);
  });
});

describe("the settings on the owner's own computer", () => {
  it("say what orders risk there before they're turned on, and offer no confirming in the chat", async () => {
    const c = computer();
    const p = await c.ready();
    await p.follow("Let it prepare orders too");
    const risk = await p.see("Own computer: orders", "1 Do you trust this computer", { words: 45 });
    expect(risk).toContain("You approve each order with your certificate's password.");
    expect(risk).toContain("a harmful program running as you could change this server or watch you type.");
    expect((await c.owner.settings()).orders).toBe("off");
    await p.follow("Yes, go on");
    await p.see("Own computer: orders", "2 How much in one day");
    await p.press("100,000 TWD");
    expect(await p.see("Own computer: orders", "3 On")).toContain("You approve each order with your certificate's password.");
    await p.follow("Change this");
    expect(await p.see("Own computer: orders", "4 List")).not.toContain("How you approve");
    await p.open("/setup?at=confirm");
    expect(p.address).toBe("/setup?at=orders");
  });

  it("list no assistants, but how to add one", async () => {
    const c = computer();
    const p = await c.ready();
    await p.press("Close settings");
    expect(p.text).toContain("You can close this page.");
    await p.open("/setup");
    await p.press("Next", { pin: PIN });
    const list = await p.see("Own computer: settings", "1 List");
    expect(list).not.toMatch(/Assistants|Updates/);
    expect(p.link("Add an assistant")).toBe("/");
    await p.press("Close settings");
    expect((await p.open("/setup")).text).toContain("Enter your PIN");
  });
});

describe("approving on the owner's own computer", () => {
  const BUY = { symbol: "2884", side: "buy", shares: 3000, price: 36, session: "regular", timeInForce: "ROD", trade: "cash" } as const;
  async function desk(extra: Parameters<typeof testServer>[0] = {}) {
    const c = computer(extra);
    if (extra.ESUN_DEMO) await c.chosen();
    else await c.ready();
    await c.owner.saveSettings({ ...DEFAULT_SETTINGS, orders: "on", dailyLimitTwd: 500_000, perOrderLimitTwd: 300_000 });
    const { approveUrl } = await preparePlace(c.env, ORIGIN, accountFor(c.env), BUY);
    return { ...c, p: await c.person().open(new URL(approveUrl).pathname), sent: () => c.esun.client.calls.filter((x) => x === "placeOrder").length };
  }

  it("shows the order, then asks for the certificate's password and never for the PIN", async () => {
    const { p, sent } = await desk();
    await p.see("Own computer: approve", "1 Buy");
    expect(p.html).not.toMatch(/type="password"/);
    await p.press("Buy");
    const asked = await p.see("Own computer: approve", "2 Certificate's password");
    expect(asked).toContain("Practice, no real money Your certificate's password To buy 3,000 shares of E.SUN FHC for 108,000 TWD.");
    // A password manager offers what it saved under this name, so not the PIN
    expect(p.html).toMatch(/autocomplete="username"[^>]*value="E\.SUN certificate"|value="E\.SUN certificate"[^>]*autocomplete="username"/);
    expect(p.html).not.toContain("PIN for E.SUN");
    for (const wrong of [PIN, PASSWORD]) await p.press("Buy", { "certificate-password": wrong });
    expect(p.status).toBe(400);
    expect(await p.see("Own computer: approve", "2 Wrong password")).toContain("That isn't the certificate's password. Nothing was sent.");
    expect(sent()).toBe(0);
    await p.press("Buy", { "certificate-password": CERTIFICATE });
    expect(p.text).toContain("Sent to E.SUN");
    await p.reload();
    expect(p.text).toContain("Already sent to E.SUN");
    expect(sent()).toBe(1);
  });

  it("sends nothing for the PIN, whatever is posted, or after too many tries", async () => {
    const { p, sent, person } = await desk();
    const at = p.address;
    const post = (path: string, body: Record<string, string>) => person().go(new Request(`${ORIGIN}${path}`, { method: "POST", headers: { Origin: ORIGIN, "CF-Connecting-IP": "203.0.113.7" }, body: new URLSearchParams(body) }));
    expect((await post(at, { answer: "yes", "certificate-password": CERTIFICATE })).text).toContain("Your certificate's password");
    expect(sent()).toBe(0);
    for (const path of [at, `${at}?step=2`]) {
      for (const body of [{}, { pin: PIN }, { username: CERTIFICATE }, { answer: "yes", pin: PIN }] as Record<string, string>[]) {
        await post(path, body);
      }
    }
    await p.press("Buy");
    await p.press("Buy", { "certificate-password": CERTIFICATE });
    expect(await p.see("Own computer: approve", "2 Too many wrong passwords")).toContain("Too many wrong passwords. Nothing was sent.");
    expect(sent()).toBe(0);
    await p.open(at);
    await p.press("Don't buy");
    expect(p.text).toContain("OK, nothing was bought.");
  });

  it("asks for the PIN in demo mode, which has no certificate", async () => {
    const { p } = await desk({ ESUN_DEMO: "1" });
    await p.press("Buy");
    expect(await p.see("Own computer: approve", "2 In demo mode")).toContain("Demo, no real money Enter your PIN");
    await p.press("Buy", { pin: PIN });
    expect(p.text).toContain("Sent to E.SUN");
  });
});
