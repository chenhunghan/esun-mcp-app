/** A pressed button until the next page comes (`BUSY_SCRIPT`), in a browser. */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { page as pageOf, takesLong } from "../../src/html.js";
import { OFFLINE, accessible } from "./chromium.js";

let server: Server;
let origin: string;
let browser: Browser;

/** The longest words that the pages have for it */
const w = { send: "Next", busy: "Logging in…", still: "Still logging in. Keep this page open.", cancel: "Cancel", oneMoment: "One moment…", done: "It works" };

/** A form with a button that takes long, and one with a button that doesn't and goes at any time. Their answer comes from `/done`, and never from `/held`. */
function answer(url: URL): Response {
  if (url.pathname === "/done") return pageOf({ title: w.done });
  const action = url.searchParams.get("to") ?? "/held";
  const body = `<form method="post" action="${action}"><div class="end"><button class="go"${takesLong(w.busy, w.still)}>${w.send}</button></div></form>
<form method="post" action="/done" data-anytime><button class="quiet">${w.cancel}</button></form>`;
  return pageOf({ title: "Enter your PIN", body });
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", origin);
    if (url.pathname === "/held") return;
    const page = answer(url);
    // Browsers keep no page that says "no-store" for their Back button, or only some do
    if (url.searchParams.has("keep")) page.headers.delete("Cache-Control");
    void page.text().then((html) => res.writeHead(page.status, Object.fromEntries(page.headers)).end(html));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch(OFFLINE);
});
afterAll(async () => {
  await browser?.close();
  server.closeAllConnections();
  server.close();
});

/** Tells the page that a form was sent, without sending it: a browser asks nothing of a page whose answer is on its way. */
const sent = (page: Page, button: string) =>
  page.evaluate(`{ const submitter = document.querySelector("${button}"); submitter.focus(); submitter.form.dispatchEvent(new SubmitEvent("submit", { submitter, bubbles: true, cancelable: true })); }`);

/** What a screen reader finds: each thing's role and name. */
async function heard(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const { nodes } = await cdp.send("Accessibility.getFullAXTree");
  await cdp.detach();
  return nodes.filter((n) => !n.ignored).map((n) => ({ role: n.role?.value as string, name: n.name?.value as string, is: Object.fromEntries((n.properties ?? []).map((p) => [p.name, p.value.value as unknown])) }));
}
/** How many times it says this. */
const says = async (page: Page, words: string) => (await heard(page)).filter((n) => n.role === "StaticText" && n.name === words).length;

/** Opens a page whose time stands still until the test moves it: by itself, Playwright's clock goes on. */
const stopped = async (page: Page, url: string) => {
  await page.clock.install({ time: 0 });
  await page.goto(url);
  await page.clock.pauseAt(3_600_000);
};

/** The contrast between a button's words and the button, as WCAG counts it. */
const CONTRAST = `(() => {
  const light = (color) => { const [r, g, b] = color.match(/[\\d.]+/g).map((c) => c / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05; };
  const words = document.querySelector(".busy");
  const [a, b] = [light(getComputedStyle(words).color), light(getComputedStyle(words.parentElement).backgroundColor)];
  return Math.max(a, b) / Math.min(a, b);
})()`;

describe("a pressed button", () => {
  it.each(["light", "dark"] as const)("says that its answer is on its way, for everyone, when it's %s", async (colorScheme) => {
    const context = await browser.newContext({ colorScheme, reducedMotion: "no-preference" });
    const page = await context.newPage();
    const moving = () => page.evaluate("document.getAnimations().length");
    await page.goto(`${origin}/`);
    const button = page.locator("button.go");
    const size = await button.boundingBox();
    expect(await says(page, w.busy)).toBe(0);

    await sent(page, "button.go");
    expect(await page.locator(".busy").innerText()).toBe(w.busy);
    expect(await page.evaluate(`getComputedStyle(document.querySelector(".was")).opacity`)).toBe("0");
    expect(await button.boundingBox()).toEqual(size);
    expect(await page.evaluate("document.activeElement.className")).toBe("go");
    expect(await page.evaluate(CONTRAST)).toBeGreaterThan(4.5);
    // Read out once, from a status that was there before; the button keeps its name
    expect(await says(page, w.busy)).toBe(1);
    expect(await heard(page)).toContainEqual({ role: "button", name: w.send, is: expect.objectContaining({ disabled: true, focused: true }) });
    expect(await heard(page)).toContainEqual({ role: "status", name: "", is: expect.objectContaining({ live: "polite", atomic: true }) });

    // Something turns, unless the person wants nothing to move
    expect(await moving()).toBe(1);
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect(await moving()).toBe(0);

    // Last, as it takes a while: after 8 seconds the page says more
    await accessible(page);
    await context.close();
  });

  it("says after 8 seconds that it's still going on", async () => {
    const page = await browser.newPage();
    await stopped(page, `${origin}/`);
    await sent(page, "button.go");
    await page.clock.runFor(7_999);
    expect(await says(page, w.still)).toBe(0);
    await page.clock.runFor(1);
    expect(await says(page, w.still)).toBe(1);
    expect(await says(page, w.busy)).toBe(0);
    expect((await page.getByText(w.still).boundingBox())!.width).toBeGreaterThan(100);
    expect(await page.locator(".busy").innerText()).toBe(w.busy);
    // The check itself needs time to go on
    await page.clock.resume();
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await accessible(page);
    }
    await page.close();
  });

  it("has room for its words on a small phone with text twice as large", async () => {
    const page = await browser.newPage({ viewport: { width: 320, height: 640 } });
    await page.goto(`${origin}/`);
    // Fonts differ between systems: this is a wide one
    await page.evaluate(`document.documentElement.style.fontSize = "200%"; document.body.style.fontFamily = "Verdana, 'DejaVu Sans'"`);
    const size = await page.locator("button.go").boundingBox();
    await sent(page, "button.go");
    expect(await page.locator("button.go").boundingBox()).toEqual(size);
    expect(await page.evaluate(`(({ scrollWidth, clientWidth, scrollHeight, clientHeight }) => [scrollWidth - clientWidth, scrollHeight - clientHeight])(document.querySelector(".busy"))`)).toEqual([0, 0]);
    await page.close();
  });

  it("has words for every other button too", async () => {
    const page = await browser.newPage();
    await page.goto(`${origin}/`);
    await sent(page, "button.quiet");
    expect(await page.locator(".busy").innerText()).toBe(w.oneMoment);
    await accessible(page);
    await page.close();
  });
});

describe("a button like any other", () => {
  const normal = async (page: Page) => {
    await page.locator("button.go:not([aria-disabled])").waitFor();
    expect(await page.locator("button.go").innerHTML()).toBe(w.send);
    expect(await page.getByRole("status").allTextContents()).toEqual(["", ""]);
  };

  it("says nothing later, once it's back", async () => {
    const page = await browser.newPage();
    await stopped(page, `${origin}/`);
    await sent(page, "button.go");
    await page.evaluate(`dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))`);
    await normal(page);
    await page.clock.runFor(9_000);
    await normal(page);
    await page.close();
  });

  it("comes back when the person stops the page", async () => {
    const page = await browser.newPage();
    const cdp = await page.context().newCDPSession(page);
    await page.goto(`${origin}/`);
    const held = page.waitForRequest(`${origin}/held`);
    await page.locator("button.go").click({ noWaitAfter: true });
    await held;
    await cdp.send("Page.stopLoading");
    await normal(page);
    await page.close();
  });

  it.each([["never by itself in a browser that tells when it's stopped", false], ["after 30 seconds in one that doesn't", true]])("comes back %s", async (_, older) => {
    const page = await browser.newPage();
    if (older) await page.addInitScript({ content: `Object.defineProperty(window, "navigation", { value: undefined })` });
    await stopped(page, `${origin}/`);
    await sent(page, "button.go");
    await page.clock.runFor(29_999);
    expect(await page.locator("button.go[aria-disabled]").count()).toBe(1);
    await page.clock.runFor(1);
    if (older) await normal(page);
    else expect(await page.locator("button.go[aria-disabled]").count()).toBe(1);
    await page.close();
  });

  it("comes back when the browser shows the page again as it was left", async () => {
    // Only the whole Chromium keeps pages, and Playwright turns that off
    const whole = await chromium.launch({ ...OFFLINE, channel: "chromium", ignoreDefaultArgs: ["--disable-back-forward-cache"] });
    try {
      const page = await whole.newPage();
      await page.addInitScript({ content: `addEventListener("pageshow", (event) => { window.kept = event.persisted; })` });
      await page.goto(`${origin}/?keep&to=/done?keep`);
      await page.locator("button.go").click();
      await page.getByRole("heading", { name: w.done }).waitFor();
      // Playwright's own goBack waits for a page to load, and this one doesn't
      await page.evaluate("history.back()");
      await page.waitForFunction("window.kept");
      await normal(page);
    } finally {
      await whole.close();
    }
  });
});
