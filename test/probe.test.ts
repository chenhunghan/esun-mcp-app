import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  checkEnvironment,
  parseProbeArgs,
  patternOf,
  Prompter,
  redact,
  scrubText,
  sealReport,
  testOverride,
  UsageError,
  type Report,
  type Shape,
} from "../scripts/probe.js";
import { requests } from "./support/esun-vectors.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url).href);
const FIXTURES = join(ROOT, "test/fixtures/esun");

const ini = (entry: string, environment = "SIMULATION") =>
  `[Core]\nEntry = ${entry}\nEnvironment = ${environment}\n\n[Cert]\nPath = cert.p12\n\n[Api]\nKey = fakekey\nSecret = fakesecret\n\n[User]\nAccount = A123456789\n`;
const SIM = "https://esuntradingapi-simulation.esunsec.com.tw/api/v1";
const PROD = "https://esuntradingapi.esunsec.com.tw/api/v1";

const wsInputs = readFileSync(join(FIXTURES, "ws.jsonl"), "utf8")
  .trim()
  .split("\n")
  .map((l) => (JSON.parse(l) as { input: string }).input);

function fixtureDocuments(): unknown[] {
  const docs: unknown[] = [];
  const tryJson = (s: string) => {
    try {
      docs.push(JSON.parse(s));
    } catch {
      // Non-JSON bodies carry no fields to describe
    }
  };
  for (const r of requests) {
    tryJson(r.response.body);
    if (r.bodyUtf8) tryJson(r.bodyUtf8);
  }
  for (const v of Object.values(JSON.parse(readFileSync(join(FIXTURES, "responses.json"), "utf8")) as Record<string, { json?: unknown }>)) docs.push(v.json);
  for (const input of wsInputs) {
    tryJson(input);
    const d = (JSON.parse(input) as { data: unknown }).data;
    const value = Array.isArray(d) ? d[1] : (d as { $value: string }).$value;
    if (typeof value === "string") tryJson(value);
  }
  return docs;
}

function leaves(v: unknown, out: { strings: Set<string>; numbers: Set<number>; keys: Set<string> }) {
  if (typeof v === "string") out.strings.add(v);
  else if (typeof v === "number") out.numbers.add(v);
  else if (Array.isArray(v)) v.forEach((x) => leaves(x, out));
  else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      out.keys.add(k);
      leaves(x, out);
    }
  }
  return out;
}

const collect = (v: unknown) => leaves(v, { strings: new Set(), numbers: new Set(), keys: new Set() });

/** Types and pattern classes: no value can match this */
const VOCABULARY =
  /^(null|bool|int|float|negative|non-finite|too-deep|…more|str:(empty|blank|digits\(\d+\)( [\w-]+)?|negative-integer|decimal|negative-decimal|date yyyy-MM-dd|date yyyy\/MM\/dd|datetime [\w:.±+-]+|time HH:mm\[:ss\]|ipv4|ipv6|jwt-like|json|cjk|cjk-mixed|other|(upper|lower|alpha|alnum|token-like)\(\d+\)))$/;
/** Codes and messages in the fixtures that redaction keeps on purpose (one frame carries "ACK" as its ErrMsg) */
const ALLOWED_KEPT = new Set(["0000", "OK", "", "X404", "not in fake server", "ACK"]);
const SHAPE_KEYS = new Set(["[]", "of", "{}", "keys", "values", "anyOf"]);

function checkShape(shape: Shape, inputKeys: Set<string>) {
  const walk = (s: Shape) => {
    if (typeof s === "number") return;
    if (typeof s === "string") {
      for (const part of s.split(" | ")) {
        const kept = / = (.*)$/.exec(part);
        if (kept) {
          expect(VOCABULARY.test(part.slice(0, kept.index)), part).toBe(true);
          const value = kept[1]!.startsWith('"') ? (JSON.parse(kept[1]!) as string) : kept[1]!;
          expect(ALLOWED_KEPT.has(value), `kept value ${value}`).toBe(true);
        } else {
          expect(VOCABULARY.test(part), part).toBe(true);
        }
      }
      return;
    }
    if (Array.isArray(s)) return s.forEach(walk);
    for (const [k, v] of Object.entries(s)) {
      expect(SHAPE_KEYS.has(k) || inputKeys.has(k.replace(/\?$/, "")), `key ${k}`).toBe(true);
      walk(v);
    }
  };
  walk(shape);
}

describe("redact", () => {
  const docs = fixtureDocuments();

  it("covers every captured fixture", () => {
    expect(docs.length).toBeGreaterThan(30);
  });

  it("says nothing about a fixture but field names, types, patterns and allowed codes", () => {
    for (const doc of docs) {
      const input = collect(doc);
      const shape = redact(doc);
      checkShape(shape, input.keys);
      const text = JSON.stringify(shape);
      const names = [...input.keys].join(" ");
      for (const v of input.strings) {
        // Short values ("B", "0") and field-name lookalikes ("memo") can't be told apart from the vocabulary
        if (v.length < 3 || ALLOWED_KEPT.has(v) || names.includes(v)) continue;
        expect(text.includes(v), `leaked ${v}`).toBe(false);
      }
      for (const n of input.numbers) if (Math.abs(n) >= 1000) expect(text.includes(String(n)), `leaked ${n}`).toBe(false);
    }
  });

  it("never leaks the captured secrets, wherever they sit", () => {
    const all = JSON.stringify(docs.map((d) => redact(d)));
    for (const secret of ["TOK123", "1.2.3.4", "A123456789", "fakekey", "fakepw", "PROV1", "PAY1", "MDTOKEN", "A0001", "30543", "100000", "1735600000"]) {
      expect(all).not.toContain(secret);
    }
  });

  it("describes the login answer without its values", () => {
    const login = JSON.parse(requests[0]!.response.body) as unknown;
    expect(redact(login)).toEqual({
      data: { token: "str:alnum(6)", ip: "str:ipv4", nationalID: "str:alnum(10)", volumeUnitNot1000Mapping: { "{}": 1, keys: "str:digits(4)", values: "int" } },
    });
  });

  it("summarises arrays by length and the union of their elements, marking fields that aren't always there", () => {
    expect(redact({ list: [{ a: "20241231", b: 1 }, { a: "", c: -2.5 }] })).toEqual({
      list: { "[]": 2, of: { a: "str:digits(8) yyyyMMdd-like | str:empty", "b?": "int", "c?": "negative" } },
    });
    expect(redact([[1], [1, 2, 3]])).toEqual({ "[]": 2, of: { "[]": "1-3", of: "int" } });
    expect(redact({ x: [] })).toEqual({ x: { "[]": 0 } });
    expect(redact({ v: 1, w: "a" }).toString()).not.toContain("a\"");
  });

  it("keeps codes and messages, scrubbed", () => {
    const shape = redact({ data: { retcode: "0000", retmsg: "OK" }, error: { code: "E1234", message: `Account 1234567 of A123456789 from 10.0.0.1 refused ${"x".repeat(300)}` } }, ["A123456789"]);
    const s = JSON.stringify(shape);
    expect(s).toContain('= \\"0000\\"');
    expect(s).toContain("E1234");
    expect(s).not.toContain("1234567");
    expect(s).not.toContain("A123456789");
    expect(s).not.toContain("10.0.0.1");
    const message = (shape as { error: { message: string } }).error.message;
    expect(message.length).toBeLessThan(240);
  });

  it("turns objects keyed by data into counted maps", () => {
    expect(redact({ A123456789: { qty: 1 }, B987654321: { qty: 2 } })).toEqual({ "{}": 2, keys: "str:alnum(10)", values: { qty: "int" } });
    expect(redact({ name: "x" }, ["name"])).toEqual({ "{}": 1, keys: "str:lower(4)", values: "str:lower(1)" });
  });

  it("gives mixed kinds as anyOf", () => {
    expect(redact([1, "a", { b: true }, [null]])).toEqual({ "[]": 4, of: { anyOf: ["int | str:lower(1)", { "[]": 1, of: "null" }, { b: "bool" }] } });
  });
});

describe("patternOf", () => {
  it.each([
    ["", "empty"],
    ["  ", "blank"],
    ["20241231", "digits(8) yyyyMMdd-like"],
    ["093015123", "digits(9) HHmmssSSS-like"],
    ["30.50", "decimal"],
    ["-30543", "negative-integer"],
    ["2024-12-31", "date yyyy-MM-dd"],
    ["2024-12-31T09:30:15.123+08:00", "datetime yyyy-MM-ddTHH:mm:ss.fff±hh:mm"],
    ["1.2.3.4", "ipv4"],
    ["B", "upper(1)"],
    ["A0001", "alnum(5)"],
    ["玉山證券", "cjk"],
    ["玉山 OK", "cjk-mixed"],
    ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abc", "jwt-like"],
    ['{"a":1}', "json"],
    ["hello world", "other"],
  ])("%j → %s", (input, expected) => {
    expect(patternOf(input)).toBe(expected);
  });
});

describe("scrubText", () => {
  it("removes secrets, addresses, long digit runs and tokens, and caps the length", () => {
    const out = scrubText("Bearer abc.def token TOK123 user me@example.com ip 203.0.113.9 acct 98765432 key eyJhbGciOiJIUzI1NiJ9xxxxxxxxxx\n", ["TOK123"]);
    expect(out).not.toMatch(/TOK123|me@example|203\.0|98765432|eyJhbG|abc\.def|\n/);
    expect(scrubText("x".repeat(500)).length).toBeLessThanOrEqual(200);
    expect(scrubText("E.SUN: order 12345 refused")).toBe("E.SUN: order 12345 refused");
  });

  it("seals a report that somehow holds a secret", () => {
    const report = { notes: [], fatal: "boom TOK123456" } as unknown as Report;
    const sealed = sealReport(report, ["TOK123456"]);
    expect(sealed).not.toContain("TOK123456");
    expect(sealed).toContain("probe bug");
  });
});

describe("environment guard", () => {
  it("runs a simulation key", () => {
    const env = checkEnvironment(ini(SIM), { order: { symbol: "2884", price: 30.5 }, productionReadsOnly: false });
    expect(env).toMatchObject({ environment: "simulation", readsOnly: false, host: "esuntradingapi-simulation.esunsec.com.tw" });
  });

  it("refuses a production key unless asked for reads only, and never with an order", () => {
    expect(() => checkEnvironment(ini(PROD, "PRODUCTION"), { order: null, productionReadsOnly: false })).toThrow(UsageError);
    expect(checkEnvironment(ini(PROD, "PRODUCTION"), { order: null, productionReadsOnly: true })).toMatchObject({ environment: "production", readsOnly: true });
    expect(() => checkEnvironment(ini(PROD, "PRODUCTION"), { order: { symbol: "2884", price: 30.5 }, productionReadsOnly: true })).toThrow(UsageError);
    // Labelled simulation but pointing at production
    expect(() => checkEnvironment(ini(PROD, "SIMULATION"), { order: null, productionReadsOnly: false })).toThrow(UsageError);
  });

  it("refuses hosts that aren't E.SUN's", () => {
    expect(() => checkEnvironment(ini("https://evil.example/api/v1"), { order: null, productionReadsOnly: true })).toThrow(/E.SUN's API addresses/);
    expect(() => checkEnvironment(ini("http://esuntradingapi-simulation.esunsec.com.tw/api/v1"), { order: null, productionReadsOnly: false })).toThrow();
  });

  it("lets the test seam point only at this machine", () => {
    expect(testOverride(undefined)).toBeNull();
    expect(testOverride("http://127.0.0.1:1234")).toBe("http://127.0.0.1:1234");
    expect(() => testOverride("https://example.com")).toThrow(UsageError);
    expect(() => testOverride("http://10.0.0.1:80")).toThrow(UsageError);
  });
});

describe("arguments", () => {
  const base = ["--ini", "c.ini", "--p12", "c.p12"];

  it.each([["--password", "hunter2"], ["--password=hunter2"], ["--cert-pass", "hunter2"], ["--pw=hunter2"], ["--secret", "hunter2"], ["--api-key", "hunter2"]])(
    "refuses %s",
    (...flag) => {
      expect(() => parseProbeArgs([...base, ...flag])).toThrow(/never taken on the command line/);
    },
  );

  it("doesn't echo a stray argument, which might be a password", () => {
    for (const extra of [["hunter2"], ["-p", "hunter2"], ["--bogus=hunter2"]]) {
      let message = "";
      try {
        parseProbeArgs([...base, ...extra]);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toMatch(/not repeated/);
      expect(message).not.toContain("hunter2");
    }
  });

  it("parses the options", () => {
    expect(parseProbeArgs([...base, "--order", "2884@30.5", "--stream", "60", "--out", "r.json"])).toEqual({
      ini: "c.ini",
      p12: "c.p12",
      order: { symbol: "2884", price: 30.5 },
      stream: 60,
      out: "r.json",
      productionReadsOnly: false,
      help: false,
    });
    expect(() => parseProbeArgs([...base, "--stream", "601"])).toThrow(UsageError);
    expect(() => parseProbeArgs([...base, "--order", "2884"])).toThrow(UsageError);
    expect(() => parseProbeArgs([...base, "--order", "2884@30", "--production-reads-only"])).toThrow(UsageError);
    expect(() => parseProbeArgs(["--ini", "c.ini"])).toThrow(/--p12/);
  });
});

describe("Prompter", () => {
  it("reads answers line by line from a pipe, across chunks", async () => {
    const input = new PassThrough() as unknown as NodeJS.ReadStream;
    const output = new PassThrough() as unknown as NodeJS.WriteStream;
    const p = new Prompter(input, output);
    (input as unknown as PassThrough).write("pw1\nce");
    expect(await p.ask("a: ", true)).toBe("pw1");
    const second = p.ask("b: ", true);
    (input as unknown as PassThrough).write("rt\r\nyes\n");
    expect(await second).toBe("cert");
    expect(await p.ask("c: ", false)).toBe("yes");
    (input as unknown as PassThrough).end();
    expect(await p.ask("d: ", false)).toBeNull();
  });
});

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

/** Serves the captured answers, plus a WebSocket that sends the captured frames. */
function fakeServer(): Promise<{ server: Server; base: string; seen: Seen[] }> {
  const answers = new Map<string, { status: number; body: string }>();
  for (const r of requests) answers.set(`${r.method} ${r.path.replace("/marketda/", "/marketdata/")}`, r.response);
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      const path = req.url!.split("?")[0]!;
      if (path === "/marketdata/v1.0/stock/intraday/quote/2884") {
        const ok = req.headers["x-sdk-token"] === "MDTOKEN";
        res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
        res.end(ok ? JSON.stringify({ date: "2024-12-31", symbol: "2884", lastPrice: 30.5, total: { tradeVolume: 12345 } }) : '{"message":"Unauthorized"}');
        return;
      }
      const answer = answers.get(`${req.method} ${path}`);
      res.writeHead(answer?.status ?? 404, { "content-type": "application/json" });
      res.end(answer?.body ?? '{"error":{"code":"T404","message":"no fixture"}}');
    });
  });
  server.on("upgrade", (req, socket) => {
    if (!req.url!.startsWith("/api/v1/ws?token=TOK123")) return socket.destroy();
    const accept = createHash("sha1")
      .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    for (const text of wsInputs) {
      const payload = Buffer.from(text);
      const head = payload.length < 126 ? Buffer.from([0x81, payload.length]) : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff]);
      socket.write(Buffer.concat([head, payload]));
    }
    socket.on("data", (b: Buffer) => {
      // A close frame from the client: answer it and hang up
      if ((b[0]! & 0x0f) === 8) socket.end(Buffer.from([0x88, 2, 0x03, 0xe8]));
    });
    socket.on("error", () => undefined);
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok({ server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen })));
}

function runCli(args: string[], stdin: string, env: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((ok) => {
    const child = spawn(process.execPath, ["--import", "./scripts/ts-loader.mjs", "scripts/probe.ts", ...args], { cwd: ROOT, env: { ...process.env, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("close", (code) => ok({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

describe("probe end to end against a fake E.SUN", () => {
  let fake: Awaited<ReturnType<typeof fakeServer>>;
  const dir = mkdtempSync(join(tmpdir(), "probe-test-"));
  const iniPath = join(dir, "config.ini");
  const out = join(dir, "report.json");
  let run: Awaited<ReturnType<typeof runCli>>;
  let report: Report;

  beforeAll(async () => {
    fake = await fakeServer();
    writeFileSync(iniPath, ini(SIM));
    run = await runCli(
      ["--ini", iniPath, "--p12", join(FIXTURES, "cert1/legacy.p12"), "--order", "2884@30.5", "--stream", "1", "--out", out],
      "fakepw\ncertpass\n",
      { ESUN_PROBE_TEST_BASE: fake.base },
    );
    report = JSON.parse(readFileSync(out, "utf8")) as Report;
  }, 60_000);

  afterAll(() => {
    fake.server.closeAllConnections();
    fake.server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("finishes, warns loudly about the test server, and prints a summary", () => {
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toContain("ESUN_PROBE_TEST_BASE is set");
    expect(run.stdout).toContain("E.SUN probe summary (simulation, TEST SERVER)");
    expect(run.stderr).toContain("E.SUN login password: ");
  });

  it("reports every step", () => {
    expect(report).toMatchObject({ environment: "simulation", readsOnly: false, testOverride: true });
    expect(report.certificate).toMatchObject({ decoded: true, keyImports: true, cnStartsWithNationalId: "yes" });
    expect(report.certificate.daysUntilExpiry).toBeGreaterThan(0);
    expect(report.login).toMatchObject({ ok: true, status: 200, unitsTableSize: 1, ipPresent: true });
    expect(report.reads.map((r) => r.label)).toEqual([
      "inventories",
      "orderResult",
      "transactions 0d",
      "settlements",
      "orderResultHistory 30 days",
      "BankBalance",
      "transactions 3d",
      "TradeStatus",
      "MarketTime",
      "transactions 1m",
      "machineTime",
      "KeyInfo",
    ]);
    for (const r of report.reads) {
      expect(r, r.label).toMatchObject({ ok: true, status: 200 });
      expect(r.converter, r.label).toBe(["machineTime", "KeyInfo"].includes(r.label) ? "none (no converter)" : "ok");
    }
    expect(report.reads.find((r) => r.label === "BankBalance")!.shape).toEqual({
      data: { availableBalance: "int", exchangeBalance: "int", stockPreSaveAmount: "int", isLatestData: "bool", updatedAt: "int" },
    });
    expect(report.marketData).toMatchObject({ tokenReceived: true, grant: { ok: true }, exchange: { ok: true }, quote: { ok: true, status: 200 } });
    expect(report.tokenRecheck).toMatchObject({ ok: true, status: 200 });
  });

  it("reports the stream frames by shape and converter result", () => {
    const s = report.stream!;
    expect(s).toMatchObject({ opened: true, framesTotal: wsInputs.length, close: { code: 1000, by: "probe" } });
    expect(s.frames[0]).toMatchObject({ type: "text", json: true, converter: "ok (ACK)", shape: { data: { $type: "str:lower(1)", $value: "str:json" } } });
    expect(s.frames.some((f) => f.converter.startsWith("ResponseShapeError") || f.converter.includes("W00001"))).toBe(true);
  });

  it("places the order signed with E.SUN's IP, finds it and cancels it, each once", () => {
    expect(report.order).toMatchObject({ validated: true, signedWithIp: true, retCodeZero: true, found: "by order number", cancelRetCodeZero: true });
    expect(report.order!.placed).toMatchObject({ ok: true, status: 200, converter: "ok" });
    const orders = fake.seen.filter((r) => r.url === "/api/v1/trade/order");
    const cancels = fake.seen.filter((r) => r.url === "/api/v1/trade/modifyVolume");
    expect(orders).toHaveLength(1);
    expect(cancels).toHaveLength(1);
    const placed = JSON.parse(orders[0]!.body) as { plaintext: string; signature: string };
    expect(placed.plaintext).toMatch(/^FAJ_S__0_0_N_1_0_B_2884_1_0_0_30\.5_0_R_0_\d{17}_1\.2\.3\.4$/);
    expect(placed.signature.length).toBeGreaterThan(100);
    expect((JSON.parse(cancels[0]!.body) as { plaintext: string }).plaintext).toMatch(/^FAJ_S__20241231_2_D_1_0_B_2884_2_0_0_30\.5_0_R_A0001_\d{17}_1\.2\.3\.4$/);
  });

  it("puts no account data, token, IP, amount or order number in the report or the summary", () => {
    // Without its own time: at 30.5 seconds past the minute that reads like a price below
    const text = readFileSync(out, "utf8").replace(/"generatedAt": "[\d:.TZ-]+"/, "");
    expect(text).not.toContain("generatedAt");
    const summary = run.stdout.slice(run.stdout.indexOf("E.SUN probe summary"));
    for (const secret of ["TOK123", "1.2.3.4", "A123456789", "fakekey", "fakesecret", "fakepw", "certpass", "PROV1", "PAY1", "MDTOKEN", "A0001", "30.5", "2884", "30543"]) {
      expect(text, secret).not.toContain(secret);
      expect(summary, secret).not.toContain(secret);
    }
    for (const secret of ["TOK123", "fakepw", "certpass", "fakesecret", "MDTOKEN"]) {
      expect(run.stdout + run.stderr, secret).not.toContain(secret);
    }
    // Every value-like leaf of every fixture answer stays out of the report
    const fixtureValues = collect(fixtureDocuments());
    const names = [...fixtureValues.keys].join(" ");
    for (const v of fixtureValues.strings) {
      if (v.length < 4 || ALLOWED_KEPT.has(v) || names.includes(v) || ["ws://", "simulation"].includes(v)) continue;
      expect(text.includes(v), `report leaked ${v}`).toBe(false);
    }
  });
});
