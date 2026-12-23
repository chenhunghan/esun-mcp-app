/** The busy button on the pages where it matters most what a second press does, with the server behind them and E.SUN made up. */
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { accountFor } from "../../src/backend.js";
import { saveCredentials } from "../../src/credentials.js";
import worker from "../../src/index.js";
import { preparePlace } from "../../src/orders.js";
import { DEFAULT_SETTINGS } from "../../src/vault.js";
import { holdNext, testServer } from "../support/person.js";
import { OFFLINE } from "./chromium.js";

const PIN = "246810";
let browser: Browser;
let http: Server | undefined;

beforeAll(async () => void (browser = await chromium.launch(OFFLINE)));
afterAll(() => browser?.close());
afterEach(() => {
  http?.closeAllConnections();
  http?.close();
});

/** The deployed server, and what the browser sent to it. */
async function visit() {
  const server = testServer();
  const posts: string[] = [];
  http = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", async () => {
      const body = Buffer.concat(chunks);
      if (req.method === "POST") posts.push(body.toString());
      const request = new Request(`http://${req.headers.host}${req.url}`, {
        method: req.method!,
        headers: { ...(req.headers as Record<string, string>), "CF-Connecting-IP": "203.0.113.7" },
        ...(body.length && { body }),
      });
      const answer = await worker.fetch(request as never, server.env as never, { waitUntil: () => undefined, passThroughOnException: () => undefined, props: {} } as never);
      res.writeHead(answer.status, Object.fromEntries(answer.headers)).end(Buffer.from(await answer.arrayBuffer()));
    });
  });
  await new Promise<void>((listening) => http!.listen(0, "127.0.0.1", listening));
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  return { ...server, page, posts, origin: `http://127.0.0.1:${(http.address() as AddressInfo).port}` };
}

const heading = (page: Page, name: string) => page.getByRole("heading", { level: 1, name }).waitFor();
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
/** A browser tells tests nothing about a page whose answer is on its way, so they press where the button was. */
const pressAt = (page: Page, { x, y, width, height }: { x: number; y: number; width: number; height: number }) => page.mouse.click(x + width / 2, y + height / 2);

it("sends an order once, however often it's pressed, and gives the button back after Back and Stop", async () => {
  const { env, esun, owner, origin, page, posts } = await visit();
  const login = { entry: "https://esuntradingapi-simulation.esunsec.com.tw/api/v1", environment: "simulation", apiKey: "k", apiSecret: "s", account: "88400001178", password: "p", keyPkcs8: "AAAA", certificate: "AAAA", certificateCN: "A1" } as const;
  await saveCredentials(env, login, "2027-06-30");
  await owner.saveSettings({ ...DEFAULT_SETTINGS, orders: "on", dailyLimitTwd: 500_000, perOrderLimitTwd: 300_000 });
  const { approveUrl } = await preparePlace(env, origin, accountFor(env), { symbol: "2884", side: "buy", shares: 3000, price: 36, session: "regular", timeInForce: "ROD", trade: "cash" });

  await page.goto(approveUrl);
  await button(page, "Buy").click();
  await heading(page, "Enter your PIN");
  await page.goBack();
  await heading(page, "Buy 3,000 shares of stock 2884?");
  await button(page, "Buy").click();
  await heading(page, "Enter your PIN");

  await page.getByLabel("Your PIN").fill(PIN);
  const devtools = await page.context().newCDPSession(page);
  const { asked, answer } = holdNext(esun.client, "placeOrder");
  const buy = (await button(page, "Buy").boundingBox())!;
  await button(page, "Buy").click({ noWaitAfter: true });
  await asked;
  await pressAt(page, buy);
  await devtools.send("Page.stopLoading");
  await page.locator("button.go:not([aria-disabled])").waitFor();
  expect(posts.filter((p) => p.includes("pin="))).toHaveLength(1);

  // Nobody can tell from here whether it was sent: the next press gets the first one's answer
  await button(page, "Buy").click({ noWaitAfter: true });
  await expect.poll(() => posts.filter((p) => p.includes("pin=")).length).toBe(2);
  answer();
  await heading(page, "Already sent to E.SUN");
  expect(esun.client.calls.filter((c) => c === "placeOrder")).toHaveLength(1);
  await page.close();
});

it("lets Cancel through while E.SUN is still answering the login", async () => {
  const { env, origin, page, posts } = await visit();
  const file = (name: string, buffer: Buffer) => ({ name, mimeType: "application/octet-stream", buffer });
  await page.goto(`${origin}/setup`);
  await page.getByLabel("Your PIN").fill(PIN);
  await button(page, "Next").click();
  const ini = "[Core]\nEntry = https://esuntradingapi-simulation.esunsec.com.tw/api/v1\nEnvironment = SIMULATION\n[Cert]\nPath = \n[Api]\nKey = k\nSecret = s\n[User]\nAccount = 88400001178\n";
  await page.getByLabel("Key file").setInputFiles(file("config.simulation.ini", Buffer.from(ini)));
  await button(page, "Next").click();
  await page.getByLabel("Password").fill("esun-login-password");
  await button(page, "Next").click();
  await page.getByLabel("Certificate").setInputFiles(file("cert.p12", readFileSync("test/fixtures/esun/cert1/legacy.p12")));
  await button(page, "Next").click();
  await page.getByLabel("Password").fill("certpass");

  const cancel = (await button(page, "Cancel").boundingBox())!;
  const { asked, answer } = holdNext(env.ESUN.get(env.ESUN.idFromName("owner")), "reconfigure");
  await button(page, "Next").click({ noWaitAfter: true });
  await asked;
  await pressAt(page, cancel);
  await expect.poll(() => posts.at(-1)).toContain("action=cancel");
  answer();
  await heading(page, "Settings");
  await page.close();
});
