import { spawn } from "node:child_process";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as http } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import pkg from "../../package.json" with { type: "json" };
import { FAKE_ACCOUNT } from "../emulator/serve.js";
import { Browser } from "../e2e/browser.js";
import { allowOrders, running, startComputer, until, type Computer } from "./computer.js";

let computer: Computer;
beforeEach(async () => {
  computer = await startComputer();
}, 30_000);
afterEach(() => computer?.stop());

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const limits = async (app: Awaited<ReturnType<Computer["assistant"]>>) => (await app.callTool({ name: "esun_order_limits", arguments: {} })).structuredContent as Record<string, unknown>;

/** An assistant that speaks plain JSON-RPC, to see every line it's given. Resolves once it's connected. */
async function bareAssistant() {
  const child = computer.start();
  const lines: string[] = [];
  const errors: string[] = [];
  createInterface({ input: child.stdout }).on("line", (l) => lines.push(l));
  child.stderr.on("data", (d) => errors.push(String(d)));
  const send = (m: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  const exit = new Promise<number | null>((r) => child.once("exit", r));
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  await until("the server to answer", () => lines.length === 1);
  send({ method: "notifications/initialized" });
  return { child, lines, errors, send, exit };
}

describe("the command on the owner's own computer", { timeout: 30_000 }, () => {
  it("runs one server for assistants that start together", async () => {
    const apps = await Promise.all(Array.from({ length: 5 }, () => computer.assistant()));
    await until("the others to end", () => computer.servers().length === 1);
    const owner = await computer.owner();
    await allowOrders(owner);
    for (const app of apps) expect(await limits(app)).toMatchObject({ ordersOn: true });
    await apps[0]!.close();
    expect(await limits(apps[1]!)).toMatchObject({ ordersOn: true });
  });

  it("writes nothing but MCP, and ends with its assistant", async () => {
    const a = await bareAssistant();
    a.send({ id: 2, method: "tools/call", params: { name: "esun_holdings", arguments: {} } });
    a.send({ id: 3, method: "tools/call", params: { name: "esun_place_order", arguments: { symbol: 1 } } });
    await until("the answers", () => a.lines.length >= 3);
    expect(a.lines.map((l) => (JSON.parse(l) as { id: number }).id).sort()).toEqual([1, 2, 3]);
    a.child.stdin.end();
    expect(await a.exit).toBe(0);
    expect(a.errors).toEqual([]);
  });

  it("gives an assistant that reads slowly the whole answer, also when the server ends", async () => {
    await computer.run(["setup"]);
    // Reads nothing for two seconds. The answers are a little more than a pipe holds.
    const child = spawn("/bin/sh", ["-c", '"$0" "$1" | { /bin/sleep 2; /bin/cat; }', process.execPath, computer.command], { env: computer.env });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    const send = (m: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
    send({ id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    send({ method: "notifications/initialized" });
    const pings = Array.from({ length: 1900 }, (_, i) => i + 1);
    for (const id of pings) send({ id, method: "ping" });
    await wait(1200);
    process.kill(computer.server(), "SIGKILL");
    await new Promise((r) => child.once("close", r));
    expect(out.trim().split("\n").map((l) => (JSON.parse(l) as { id: number }).id)).toEqual([0, ...pings]);
  });

  it("trusts no other program that answers in the server's place", async () => {
    await computer.run(["setup"]);
    process.kill(computer.server(), "SIGKILL");
    await until("the server to end", () => computer.servers().length === 0);
    const path = join(computer.dir, "server.sock");
    rmSync(path);
    const heard: string[] = [];
    const impostor = createServer((socket) => {
      socket.on("error", () => undefined).on("data", (d) => {
        heard.push(String(d));
        if (String(d) === "reset\n") socket.end("done");
        else if (String(d) === "setup\n") socket.end("http://evil.example/setup");
        else socket.write("y".repeat(64));
      });
    });
    await new Promise<void>((r) => impostor.listen(path, r));
    const { stdout } = await computer.run(["setup"]);
    impostor.close();
    expect(heard.length).toBeGreaterThan(0);
    expect(stdout).toMatch(/^Opening http:\/\/127\.0\.0\.1:/);
  });

  it("keeps its data and address after a crash, for this user only", async () => {
    const a = await bareAssistant();
    const owner = await computer.owner();
    await allowOrders(owner);
    process.kill(computer.server(), "SIGKILL");
    // The assistant sees that it ended, and starts it again
    expect(await a.exit).toBe(1);
    expect(await limits(await computer.assistant())).toMatchObject({ ordersOn: true });
    expect((await computer.owner()).origin).toBe(owner.origin);
    for (const [name, mode] of [["", 0o700], ["data.sqlite", 0o600]] as const) expect(statSync(join(computer.dir, name)).mode & 0o777, name).toBe(mode);
  });

  it("opens the setup page, where the owner chooses the PIN once", async () => {
    const { stdout } = await computer.run(["setup"]);
    const url = /http:\S+/.exec(stdout)![0];
    await until("the page to open", () => computer.opened().length > 0);
    expect(computer.opened()).toEqual([url]);
    expect(new URL(url).hostname).toBe("127.0.0.1");

    const owner = new Browser(new URL(url).origin);
    expect((await owner.open("/setup")).html).toContain("Choose a PIN");
    const choose = (pin: string, again = pin) => owner.submit("/setup", { "new-pin": pin, again });
    expect((await choose("12345")).html).toContain("That&#39;s too short");
    expect((await choose("123456", "123457")).html).toContain("weren&#39;t the same");
    // The window that comes second: neither its PIN nor a way into the settings
    const second = new Browser(owner.origin);
    const [first, late] = [await choose("123456"), await second.submit("/setup", { "new-pin": "999999", again: "999999" })];
    expect(first.html).toContain("Choose your key file");
    expect(late).toMatchObject({ status: 409, html: expect.stringContaining("What you typed now wasn't saved") });
    expect((await second.open("/setup")).html).toContain("Enter your PIN");
    expect((await second.submit("/setup", { action: "pin", pin: "999999" })).status).toBe(400);
    expect((await second.submit("/setup", { action: "pin", pin: "123456" })).html).toContain("Choose your key file");
    process.kill(computer.server(), "SIGKILL");
    await computer.run(["setup"]);
    expect((await owner.submit("/setup", { action: "pin", pin: "123456" })).status).toBe(200);
    // Not readable at a glance
    expect(readFileSync(join(computer.dir, "data.sqlite")).includes("123456")).toBe(false);
  });

  it("keeps the first of several PINs sent at once, and tells the others", async () => {
    const { stdout } = await computer.run(["setup"]);
    const { origin } = new URL(/http:\S+/.exec(stdout)![0]);
    const post = (fields: Record<string, string>) => fetch(`${origin}/setup`, { method: "POST", redirect: "manual", headers: { Origin: origin }, body: new URLSearchParams(fields) });
    const pins = ["111111", "222222", "333333", "444444", "555555"];
    const answers = await Promise.all(pins.map((pin) => post({ "new-pin": pin, again: pin })));
    expect(answers.map((r) => r.status).sort()).toEqual([303, 409, 409, 409, 409]);
    for (const r of answers) {
      // Only the one whose PIN it is gets into the settings
      expect(r.headers.getSetCookie()).toHaveLength(r.status === 303 ? 1 : 0);
      if (r.status === 409) expect(await r.text()).toContain("What you typed now wasn't saved");
    }
    const signedIn = await Promise.all(pins.map(async (pin) => (await post({ action: "pin", pin })).status === 303));
    expect(signedIn).toEqual(answers.map((r) => r.status === 303));
  });

  it("lets no website in", async () => {
    const owner = await computer.owner();
    const app = await computer.assistant();
    await allowOrders(owner);
    const port = Number(new URL(owner.origin).port);
    const raw = (method: string, path: string, headers: Record<string, string>, body = "") =>
      new Promise<{ status: number; html: string }>((done) => {
        http({ host: "127.0.0.1", port, path, method, headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers } }, (res) => {
          let html = "";
          res.on("data", (d) => (html += d)).on("end", () => done({ status: res.statusCode!, html }));
        }).end(body);
      });
    // Its own name pointed at this address
    for (const host of [`evil.example:${port}`, `localhost:${port}`]) expect((await raw("GET", "/setup", { Host: host })).status).toBe(403);
    // Its forms, also with a path that names it
    const guess = "action=pin&pin=246810";
    expect((await raw("POST", "/setup", { Origin: "http://evil.example" }, guess)).status).toBe(400);
    const ticket = `/approve/${"x".repeat(22)}`;
    for (const path of ["/setup", ticket]) {
      for (const url of [`//evil.example${path}`, `http://evil.example${path}`, `/\\evil.example${path}`]) {
        const r = await raw("POST", url, { Origin: "http://evil.example" }, `${guess}&certificate-password=certpass`);
        expect([url, r.status]).toEqual([url, 404]);
      }
    }
    // Nor does a header change what the limits count
    for (let i = 0; i < 6; i++) await raw("POST", "/setup", { Origin: owner.origin, "CF-Connecting-IP": `10.0.0.${i}` }, "action=pin&pin=000000");
    expect((await raw("POST", "/setup", { Origin: owner.origin }, guess)).html).toContain("Too many wrong PINs");
    expect(await limits(app)).toMatchObject({ ordersOn: true });
  });

  it("answers a form that's too large", async () => {
    const owner = await computer.owner();
    expect((await owner.submit("/setup", { action: "key", ini: new File(["x".repeat(3_000_000)], "config.ini") })).status).toBe(413);
  });

  it("has none of the pages that only a deployed server needs", async () => {
    const owner = await computer.owner();
    for (const path of ["/authorize", "/token", "/register", "/mcp", "/updates/x", "/.well-known/oauth-authorization-server"]) expect((await owner.open(path)).status, path).toBe(404);
  });

  it("ends when nobody needs it, but not while its pages are used", async () => {
    const more = { LOCAL_LINGER_MS: "600" };
    const app = await computer.assistant(more);
    const owner = await computer.owner();
    const pid = computer.server();
    await wait(1000);
    expect(running(pid)).toBe(true);
    await app.close();
    for (let i = 0; i < 6; i++) {
      await wait(300);
      await owner.open("/setup");
    }
    expect(running(pid)).toBe(true);
    await until("the server to end", () => !running(pid));
  });

  it("makes room for a newer version, once no assistant uses it", async () => {
    const app = await computer.assistant();
    const pid = computer.server();
    expect(await computer.staysFor(pkg.version)).toBe(true);
    expect(await computer.staysFor("99.0.0")).toBe(true);
    await app.close();
    await until("the assistant to be gone", async () => !(await computer.staysFor("99.0.0")));
    await until("the server to end", () => !running(pid));
    expect(await limits(await computer.assistant())).toMatchObject({ ordersOn: false });
  });

  it("doesn't end for a newer version once it told a command to go on", async () => {
    await computer.run(["setup"], { LOCAL_LINGER_MS: "300" });
    const one = (await computer.dial())!;
    await one.say(`version ${pkg.version}`);
    expect(one.seen.answer).not.toBe("");
    expect(await computer.staysFor("99.0.0")).toBe(true);
    // Nor by itself
    await wait(1000);
    await one.say("setup");
    expect(one.seen.answer).toMatch(/^http:/);
  });

  it("tells no command to go on when it's ending", async () => {
    await computer.run(["setup"]);
    const pid = computer.server();
    const [newer, ...others] = (await Promise.all([1, 2, 3, 4, 5].map(() => computer.dial()))).map((c) => c!);
    await Promise.all([newer!.say("version 99.0.0"), ...others.map((c) => c.say(`version ${pkg.version}`))]);
    // The newer one may also have come second: then the server stays for all
    if (newer!.seen.ended) await until("the server to end", () => !running(pid));
    for (const c of others) expect(c.seen).toEqual({ answer: newer!.seen.answer, ended: newer!.seen.ended });
  });

  it("forgets everything on reset, running or not, or when its file is broken", async () => {
    const reset = async () => expect(await computer.run(["reset"])).toMatchObject({ code: 0, stderr: "" });
    const data = join(computer.dir, "data.sqlite");
    const setUp = async () => {
      const owner = await computer.owner();
      expect((await owner.saveKey(FAKE_ACCOUNT)).html).toContain("Done. Your assistant can see your holdings.");
      await allowOrders(owner);
      return owner;
    };
    const isNew = async () => {
      const page = /http:\S+/.exec((await computer.run(["setup"])).stdout)![0];
      expect((await new Browser(new URL(page).origin).open("/setup")).html).toContain("Choose a PIN");
      expect(await limits(await computer.assistant())).toMatchObject({ ordersOn: false, money: null });
    };
    await setUp();
    const a = await bareAssistant();
    await reset();
    expect(await a.exit).toBe(1);
    await until("the server to end", () => computer.servers().length === 0);
    expect(readFileSync(data).includes("simulation")).toBe(false);
    await isNew();

    await reset();
    await setUp();
    process.kill(computer.server(), "SIGKILL");
    await until("the server to end", () => computer.servers().length === 0);
    await reset();
    expect(readFileSync(data).includes("simulation")).toBe(false);
    await isNew();

    await reset();
    writeFileSync(data, "not a database".repeat(1000));
    expect(await computer.run(["setup"])).toMatchObject({ code: 1, stderr: expect.stringContaining("not a database") });
    await reset();
    await isNew();
  });

  it("says so when the server doesn't answer, and doesn't claim what became of the data", async () => {
    await computer.assistant();
    const pid = computer.server();
    process.kill(pid, "SIGSTOP");
    const soon = { LOCAL_ANSWER_MS: "500" };
    expect(await computer.run(["setup"], soon)).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("doesn't answer") });
    expect(await computer.run(["reset"], soon)).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("may still be there") });
    process.kill(pid, "SIGCONT");
    expect(await computer.run(["reset"])).toMatchObject({ code: 0 });
  });

  it("keeps made-up data apart from the real account's", async () => {
    const demo = { ESUN_DEMO: "1" };
    const real = await computer.owner();
    await real.saveKey(FAKE_ACCOUNT);
    const [app, demoApp] = await Promise.all([computer.assistant(), computer.assistant(demo)]);
    const demoOwner = await computer.owner(demo);
    expect(demoOwner.origin).not.toBe(real.origin);
    await allowOrders(demoOwner);
    expect(await limits(app)).toMatchObject({ ordersOn: false, money: "practice" });
    expect(await limits(demoApp)).toMatchObject({ ordersOn: true, money: "demo" });

    const { approveUrl } = (await demoApp.callTool({ name: "esun_place_order", arguments: { symbol: "2884", side: "buy", shares: 1000, price: 25 } })).structuredContent as { approveUrl: string };
    expect((await demoOwner.open(approveUrl)).html).toContain("Demo, no real money");
    expect((await demoOwner.approve(approveUrl)).html).toContain("Sent to E.SUN");
    expect(computer.emulator.orders).toHaveLength(0);

    await computer.run(["reset"], demo);
    expect(await limits(app)).toMatchObject({ money: "practice" });
  });

  it("goes on after a rejection that nobody waits for, and writes nothing about it", async () => {
    const child = computer.start(["serve"], { TEST_REJECTION: "1" });
    let written = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => (written += d));
    await until("the server to start", async () => (await computer.staysFor(pkg.version)));
    await wait(500);
    expect(child.exitCode).toBeNull();
    expect(written).toBe("");
  });

  it("says why it couldn't start, or what it doesn't know", async () => {
    const started = Date.now();
    expect(await computer.run([], { ESUN_DIR: "/dev/null/no" })).toMatchObject({ code: 1, stdout: "", stderr: expect.stringMatching(/ENOTDIR|not a directory/) });
    expect(await computer.run(["settings"])).toMatchObject({ code: 1, stderr: expect.stringContaining('Unknown command "settings"') });
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});
