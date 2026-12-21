/**
 * First contact with E.SUN's API using the owner's own key: every read, the
 * login token's reuse, the market-data token exchange, optionally the order
 * stream and one simulated order with its cancel. It writes a report that says
 * how E.SUN's answers are shaped and whether our client accepts them, with no
 * account data in it: see `redact`.
 *
 *   npm run probe -- --ini <config.ini> --p12 <cert.p12> [--order <symbol>@<price>] [--stream <seconds>] [--out <report.json>]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { readKeyFile } from "../src/credentials.js";
import { EsunApi, type LoginResult } from "../src/esun/api.js";
import { EsunError } from "../src/esun/client.js";
import * as convert from "../src/esun/convert.js";
import { decodePkcs12, Pkcs12Error, type DecodedCertificate } from "../src/esun/pkcs12.js";
import { describeOrder, openShares, toOrderObject, toOrderRef, type OrderRequest } from "../src/esun/rules.js";
import { cancelPlaintext, importSigningKey, newOrderPlaintext, orderTime, signPlaintext } from "../src/esun/sign.js";
import type { OrderObject, OrderResult, TransactionRange } from "../src/esun/types.js";

export const SIMULATION_HOST = "esuntradingapi-simulation.esunsec.com.tw";
const FUGLE_BASE = "https://api.fugle.tw/marketdata";
const QUOTE_SYMBOL = "2884";
/** Honoured by this probe only: sends every request to a local fake server instead of E.SUN and Fugle. */
export const TEST_BASE_ENV = "ESUN_PROBE_TEST_BASE";
const MAX_STREAM_SECONDS = 600;
const TOKEN_RECHECK_AFTER_MS = 90_000;
const MAX_FRAMES_KEPT = 200;

export const USAGE = `Usage: npm run probe -- --ini <config.ini> --p12 <cert.p12> [options]

  --ini <file>              E.SUN's key file (config.ini)
  --p12 <file>              the account's certificate (.p12)
  --order <symbol>@<price>  place one simulated order (buy 1 lot, ROD, cash, limit price), then cancel it
  --stream <seconds>        listen to the order stream this long (0-${MAX_STREAM_SECONDS}, default 0 = skip)
  --out <file>              where to write the report (default probe-report.json)
  --production-reads-only   allow a production key, for reads only
  --help                    show this

Passwords are asked for on the terminal, never taken as arguments.`;

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export interface ProbeArgs {
  ini: string;
  p12: string;
  order: { symbol: string; price: number } | null;
  stream: number;
  out: string;
  productionReadsOnly: boolean;
  help: boolean;
}

const SECRET_FLAG = /^--?[^=]*(pass|pwd|pw\b|secret|pin|token|key\b)/i;

export function parseProbeArgs(argv: readonly string[]): ProbeArgs {
  if (argv.some((a) => SECRET_FLAG.test(a))) {
    throw new UsageError("Passwords and keys are never taken on the command line (they would stay in your shell history). The probe asks for them.");
  }
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        ini: { type: "string" },
        p12: { type: "string" },
        order: { type: "string" },
        stream: { type: "string" },
        out: { type: "string" },
        "production-reads-only": { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch {
    // parseArgs quotes the offending argument, which might be a password typed in the wrong place
    throw new UsageError("Unknown option or stray argument (not repeated here, in case it was a password).");
  }
  const help = values.help === true;
  const productionReadsOnly = values["production-reads-only"] === true;
  const str = (k: string) => (typeof values[k] === "string" ? (values[k] as string) : undefined);
  if (help) return { ini: "", p12: "", order: null, stream: 0, out: "probe-report.json", productionReadsOnly, help };
  const ini = str("ini");
  const p12 = str("p12");
  if (!ini || !p12) throw new UsageError("Both --ini and --p12 are required.");
  let order: ProbeArgs["order"] = null;
  const o = str("order");
  if (o !== undefined) {
    const m = /^([0-9A-Za-z]{4,6})@(\d+(?:\.\d{1,2})?)$/.exec(o.trim());
    if (!m) throw new UsageError("--order takes <symbol>@<price>, e.g. 2884@30.5.");
    order = { symbol: m[1]!.toUpperCase(), price: Number(m[2]) };
    if (productionReadsOnly) throw new UsageError("--order can't be combined with --production-reads-only.");
  }
  let stream = 0;
  const s = str("stream");
  if (s !== undefined) {
    if (!/^\d+$/.test(s) || Number(s) > MAX_STREAM_SECONDS) throw new UsageError(`--stream takes whole seconds from 0 to ${MAX_STREAM_SECONDS}.`);
    stream = Number(s);
  }
  return { ini, p12, order, stream, out: str("out") ?? "probe-report.json", productionReadsOnly, help };
}

export interface Environment {
  keyFile: ReturnType<typeof readKeyFile>;
  host: string;
  environment: "simulation" | "production";
  readsOnly: boolean;
}

/** Simulation only, unless the owner asked for production reads; never orders outside simulation. */
export function checkEnvironment(iniText: string, args: Pick<ProbeArgs, "order" | "productionReadsOnly">): Environment {
  const keyFile = readKeyFile(iniText);
  const host = new URL(keyFile.entry).hostname;
  const simulation = keyFile.environment === "simulation" && host === SIMULATION_HOST;
  if (!simulation && !args.productionReadsOnly) {
    throw new UsageError(`This key file is for E.SUN's production system (${host}). The probe runs against simulation only, unless you add --production-reads-only.`);
  }
  if (args.order && (!simulation || args.productionReadsOnly)) throw new UsageError("--order is only allowed with a simulation key.");
  return { keyFile, host, environment: simulation ? "simulation" : "production", readsOnly: args.productionReadsOnly || !simulation };
}

/** The test seam's base URL; anything but a loopback address is refused, so it can't send a real key elsewhere. */
export function testOverride(value: string | undefined): string | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new UsageError(`${TEST_BASE_ENV} isn't a URL.`);
  }
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    throw new UsageError(`${TEST_BASE_ENV} may only point at a local test server (http://127.0.0.1:<port>).`);
  }
  return url.origin;
}

/** A JSON description of a value with every value replaced by its type and pattern class. */
export type Shape = string | number | Shape[] | { [key: string]: Shape };

/** Text kept (scrubbed) under these keys: E.SUN's codes and its generic error/ret messages. */
const KEPT_TEXT = new Set(["retcode", "retmsg", "errcode", "errmsg", "code", "message", "msg", "error", "errorcode", "errormessage", "statuscode"]);
const FIELD_NAME = /^[$A-Za-z_][$\w]{0,47}$/;
const MAX_DEPTH = 24;
const MAX_KEPT_VARIANTS = 8;

function digitHint(s: string): string {
  const n = (a: number, b: number) => Number(s.slice(a, b));
  const date = (o: number) => /^(19|20)/.test(s.slice(o, o + 4)) && n(o + 4, o + 6) >= 1 && n(o + 4, o + 6) <= 12 && n(o + 6, o + 8) >= 1 && n(o + 6, o + 8) <= 31;
  const time = (o: number) => n(o, o + 2) < 24 && n(o + 2, o + 4) < 60 && n(o + 4, o + 6) < 60;
  if (s.length === 8 && date(0)) return " yyyyMMdd-like";
  if (s.length === 9 && time(0)) return " HHmmssSSS-like";
  if (s.length === 6 && time(0)) return " HHmmss-like";
  if (s.length === 14 && date(0) && time(8)) return " yyyyMMddHHmmss-like";
  if (s.length === 17 && date(0) && time(8)) return " yyyyMMddHHmmssSSS-like";
  if (s.length === 10 && /^1[5-9]/.test(s)) return " unix-seconds-like";
  if (s.length === 13 && /^1[5-9]/.test(s)) return " unix-ms-like";
  return "";
}

function isJson(s: string): boolean {
  try {
    JSON.parse(s);
    return true;
  } catch {
    return false;
  }
}

const CJK = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const ALL_CJK = /^[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef\s]+$/;

/** The pattern class of a string; never the string or any part of it. */
export function patternOf(s: string): string {
  if (s === "") return "empty";
  if (!s.trim()) return "blank";
  if (/^\d+$/.test(s)) return `digits(${s.length})${digitHint(s)}`;
  if (/^-\d+$/.test(s)) return "negative-integer";
  if (/^\+?\d+\.\d+$/.test(s)) return "decimal";
  if (/^-\d+\.\d+$/.test(s)) return "negative-decimal";
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return "date yyyy-MM-dd";
  if (/^\d{4}\/\d{1,2}\/\d{1,2}$/.test(s)) return "date yyyy/MM/dd";
  const dt = /^\d{4}-\d{2}-\d{2}([T ])\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/.exec(s);
  if (dt) return `datetime yyyy-MM-dd${dt[1] === "T" ? "T" : " "}HH:mm${dt[2] ? ":ss" : ""}${dt[3] ? `.${"f".repeat(dt[3].length - 1)}` : ""}${dt[4] === "Z" ? "Z" : dt[4] ? "±hh:mm" : ""}`;
  if (/^\d{1,2}:\d{2}(:\d{2})?(\.\d+)?$/.test(s)) return "time HH:mm[:ss]";
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) return "ipv4";
  if (/^[0-9a-f]{0,4}(:[0-9a-f]{0,4}){2,7}$/i.test(s)) return "ipv6";
  if (/^[\w-]{8,}\.[\w-]{8,}\.[\w-]+$/.test(s)) return "jwt-like";
  if (/^[A-Z]+$/.test(s)) return `upper(${s.length})`;
  if (/^[a-z]+$/.test(s)) return `lower(${s.length})`;
  if (/^[A-Za-z]+$/.test(s)) return `alpha(${s.length})`;
  if (/^[A-Za-z0-9]+$/.test(s)) return `alnum(${s.length})`;
  if (/^[\w+/=.~-]{16,}$/.test(s)) return `token-like(${s.length})`;
  if ((s.startsWith("{") || s.startsWith("[")) && isJson(s)) return "json";
  if (CJK.test(s)) return ALL_CJK.test(s) ? "cjk" : "cjk-mixed";
  return "other";
}

/**
 * Free text from E.SUN made safe to keep: known secrets, IPv4 addresses,
 * e-mail addresses, long tokens and digit runs of 6 or more removed, control
 * characters flattened, at most 200 characters.
 */
export function scrubText(text: string, secrets: readonly string[] = []): string {
  let s = String(text);
  for (const secret of [...secrets].filter((x) => typeof x === "string" && x.length >= 3).sort((a, b) => b.length - a.length)) {
    s = s.split(secret).join("[redacted]");
  }
  s = s
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\b(bearer)\s+\S+/gi, "$1 [redacted]")
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "[email]")
    .replace(/\d{1,3}(\.\d{1,3}){3}/g, "[ip]")
    .replace(/[\w+/=.~-]{24,}/g, "[token]")
    .replace(/\d{6,}/g, "[digits]");
  return s.length > 200 ? `${s.slice(0, 199)}…` : s;
}

interface Acc {
  leaves: Set<string>;
  array?: { min: number; max: number; of?: Acc };
  object?: { count: number; fields: Map<string, { count: number; acc: Acc }> };
  map?: { min: number; max: number; keys: Set<string>; values?: Acc };
}

const newAcc = (): Acc => ({ leaves: new Set() });

function leafOf(value: unknown, key: string | undefined, secrets: readonly string[]): string {
  const kept = key !== undefined && KEPT_TEXT.has(key.toLowerCase());
  if (value === null) return "null";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "number") {
    const kind = !Number.isFinite(value) ? "non-finite" : value < 0 ? "negative" : Number.isInteger(value) ? "int" : "float";
    return kept && Number.isInteger(value) ? `${kind} = ${value}` : kind;
  }
  if (typeof value === "string") {
    const base = `str:${patternOf(value)}`;
    return kept ? `${base} = ${JSON.stringify(scrubText(value, secrets))}` : base;
  }
  return typeof value;
}

function addTo(acc: Acc, value: unknown, key: string | undefined, secrets: readonly string[], depth: number): void {
  if (depth > MAX_DEPTH) {
    acc.leaves.add("too-deep");
    return;
  }
  if (Array.isArray(value)) {
    const a = (acc.array ??= { min: value.length, max: value.length });
    a.min = Math.min(a.min, value.length);
    a.max = Math.max(a.max, value.length);
    // Array elements keep the array's key, so a list of codes stays kept text
    for (const item of value) addTo((a.of ??= newAcc()), item, key, secrets, depth + 1);
    return;
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value);
    // Keys that aren't field names (stock codes, IDs, numbers) are data: count them instead of naming them
    if (entries.some(([k]) => !FIELD_NAME.test(k) || /\d{5,}/.test(k) || secrets.includes(k))) {
      const m = (acc.map ??= { min: entries.length, max: entries.length, keys: new Set() });
      m.min = Math.min(m.min, entries.length);
      m.max = Math.max(m.max, entries.length);
      for (const [k, v] of entries) {
        m.keys.add(`str:${patternOf(k)}`);
        addTo((m.values ??= newAcc()), v, undefined, secrets, depth + 1);
      }
      return;
    }
    const o = (acc.object ??= { count: 0, fields: new Map() });
    o.count++;
    for (const [k, v] of entries) {
      let f = o.fields.get(k);
      if (!f) o.fields.set(k, (f = { count: 0, acc: newAcc() }));
      f.count++;
      addTo(f.acc, v, k, secrets, depth + 1);
    }
    return;
  }
  const leaf = leafOf(value, key, secrets);
  const keptVariants = [...acc.leaves].filter((l) => l.includes(" = ")).length;
  if (leaf.includes(" = ") && !acc.leaves.has(leaf) && keptVariants >= MAX_KEPT_VARIANTS) acc.leaves.add("…more");
  else acc.leaves.add(leaf);
}

const range = (min: number, max: number): Shape => (min === max ? min : `${min}-${max}`);

function serialise(acc: Acc): Shape {
  const parts: Shape[] = [];
  if (acc.leaves.size) parts.push([...acc.leaves].sort().join(" | "));
  if (acc.array) parts.push({ "[]": range(acc.array.min, acc.array.max), ...(acc.array.of && { of: serialise(acc.array.of) }) });
  if (acc.object) {
    const out: Record<string, Shape> = {};
    for (const [k, f] of acc.object.fields) out[f.count < acc.object.count ? `${k}?` : k] = serialise(f.acc);
    parts.push(out);
  }
  if (acc.map) {
    parts.push({ "{}": range(acc.map.min, acc.map.max), keys: [...acc.map.keys].sort().join(" | "), ...(acc.map.values && { values: serialise(acc.map.values) }) });
  }
  return parts.length === 1 ? parts[0]! : { anyOf: parts };
}

/**
 * The shape of a JSON value with nothing of its content: field names, JSON
 * types, string pattern classes, number kinds (int/float/negative), array
 * lengths with the union shape of their elements, and for objects keyed by
 * data (stock codes, IDs) only the count and key patterns. The one exception
 * is text under code/message keys (retcode, errmsg, error.message, ...),
 * kept through scrubText. Known secrets are scrubbed from it too.
 */
export function redact(value: unknown, secrets: readonly string[] = []): Shape {
  const acc = newAcc();
  addTo(acc, value, undefined, secrets, 0);
  return serialise(acc);
}

/** Lines from stdin: hidden (raw mode) on a terminal, plain lines when piped (which is how tests answer). */
export class Prompter {
  private buffered = "";
  private ended = false;

  constructor(
    private input: NodeJS.ReadStream = process.stdin,
    private output: NodeJS.WriteStream = process.stderr,
  ) {
    input.on("end", () => {
      this.ended = true;
    });
  }

  /** null when the input ended or the person pressed Ctrl-C / Ctrl-D */
  ask(prompt: string, hidden: boolean): Promise<string | null> {
    this.output.write(prompt);
    const raw = hidden && this.input.isTTY === true;
    if (raw) this.input.setRawMode(true);
    return new Promise((done) => {
      let line = "";
      const finish = (value: string | null) => {
        this.input.off("data", onData);
        this.input.off("end", onEnd);
        if (raw) {
          this.input.setRawMode(false);
          this.output.write("\n");
        }
        this.input.pause();
        done(value);
      };
      const consume = (): boolean => {
        while (this.buffered) {
          const ch = this.buffered[0]!;
          this.buffered = this.buffered.slice(1);
          if (raw && (ch === "\u0003" || (ch === "\u0004" && !line))) return (finish(null), true);
          if (ch === "\n" || (raw && ch === "\r")) return (finish(line.replace(/\r$/, "")), true);
          if (raw && (ch === "\u007f" || ch === "\b")) line = line.slice(0, -1);
          else line += ch;
        }
        return false;
      };
      const onData = (chunk: Buffer | string) => {
        this.buffered += chunk.toString();
        consume();
      };
      const onEnd = () => finish(line ? line.replace(/\r$/, "") : null);
      if (consume()) return;
      if (this.ended) return onEnd();
      this.input.on("data", onData);
      this.input.on("end", onEnd);
      this.input.resume();
    });
  }
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

interface Exchange {
  status: number;
  ms: number;
  body: string;
  contentType: string;
}

/** Wraps fetch to keep the last raw answer, which the API client itself doesn't hand back. */
class Recorder {
  last: Exchange | null = null;
  constructor(private inner: FetchLike) {}

  readonly fetch: FetchLike = async (input, init) => {
    this.last = null;
    const t0 = performance.now();
    const res = await this.inner(input, init);
    const body = await res
      .clone()
      .text()
      .catch(() => "");
    this.last = { status: res.status, ms: Math.round(performance.now() - t0), body, contentType: res.headers.get("content-type") ?? "" };
    return res;
  };

  take(): Exchange | null {
    const l = this.last;
    this.last = null;
    return l;
  }
}

export interface Step {
  label: string;
  endpoint: string;
  ok: boolean;
  status: number | null;
  ms: number | null;
  contentType?: string;
  code?: string;
  error?: string;
  maybeSent?: boolean;
  shape?: Shape;
  converter?: string;
}

interface CertReport {
  decoded: boolean;
  error?: string;
  daysUntilExpiry?: number;
  keyImports?: boolean;
  cnStartsWithNationalId?: "yes" | "no" | "unknown";
}

interface Frame {
  atMs: number;
  type: "text" | "binary";
  bytes?: number;
  json: boolean;
  shape?: Shape;
  valueShape?: Shape;
  converter: string;
}

interface StreamReport {
  seconds: number;
  opened: boolean;
  openMs?: number;
  error?: string;
  errorEvents: number;
  framesTotal: number;
  frames: Frame[];
  longestSilenceMs?: number;
  close?: { code: number; reason: string; wasClean: boolean; by: "server" | "probe"; atMs: number };
  keepAlive: string;
}

interface OrderReport {
  validated: boolean;
  confirmed?: boolean;
  error?: string;
  signedWithIp?: boolean;
  placed?: Step;
  retCodeZero?: boolean;
  lookup?: Step;
  found?: "by order number" | "by matching fields" | "no";
  cancelConfirmed?: boolean;
  cancel?: Step;
  cancelRetCodeZero?: boolean;
  after?: Step;
  stillOpenAfterCancel?: boolean | "unknown";
}

export interface Report {
  probe: 1;
  generatedAt: string;
  node: string;
  environment: "simulation" | "production";
  readsOnly: boolean;
  testOverride: boolean;
  certificate: CertReport;
  login: Step & { unitsTableSize?: number; ipPresent?: boolean };
  reads: Step[];
  clockSkewSeconds?: number;
  tokenRecheck?: Step & { secondsAfterLogin: number };
  marketData?: { grant: Step; exchange?: Step; quote?: Step; tokenReceived: boolean };
  stream?: StreamReport;
  order?: OrderReport;
  fatal?: string;
  notes: string[];
}

export interface ProbeOptions {
  env: Environment;
  args: ProbeArgs;
  p12: Uint8Array;
  password: string;
  certPassword: string;
  /** Collects every secret as it becomes known, so any text can be scrubbed of them */
  secrets: string[];
  prompter: Pick<Prompter, "ask">;
  log: (line: string) => void;
  /** E.SUN's API base and Fugle's market-data base; the test seam replaces both */
  entry: string;
  fugleBase: string;
  /** 0 in tests: no rate-limit spacing, no token re-check pause */
  paceScale: number;
  fetch?: FetchLike;
}

/** E.SUN's published limits per endpoint group, with margin; every call here is spaced at least MIN_GAP_MS. */
const GROUP_GAP_MS: Record<string, number> = {
  login: 7_000,
  inventory: 5_500,
  orders: 5_500,
  transactions: 5_500,
  settlements: 21_000,
  balance: 181_000,
  write: 2_000,
};
const MIN_GAP_MS = 1_200;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

class Pacer {
  private last = new Map<string, number>();
  private lastAny = -Infinity;
  constructor(
    private scale: number,
    private log: (line: string) => void,
  ) {}

  async wait(group: string): Promise<void> {
    const now = Date.now();
    const wait = Math.max(0, this.lastAny + MIN_GAP_MS * this.scale - now, (this.last.get(group) ?? -Infinity) + (GROUP_GAP_MS[group] ?? 0) * this.scale - now);
    if (wait > 3_000) this.log(`  (waiting ${Math.ceil(wait / 1000)} s for E.SUN's rate limits)`);
    if (wait > 0) await sleep(wait);
    this.last.set(group, Date.now());
    this.lastAny = Date.now();
  }
}

function bodyShape(body: string, secrets: readonly string[]): Shape {
  if (!body) return "empty body";
  try {
    return redact(JSON.parse(body), secrets);
  } catch {
    return `not JSON (${body.length} bytes)`;
  }
}

function errorFields(err: unknown, secrets: readonly string[]): Pick<Step, "code" | "error" | "maybeSent"> {
  if (err instanceof EsunError) {
    return { ...(err.code && { code: scrubText(err.code, secrets) }), error: scrubText(err.message, secrets), ...(err.maybeSent && { maybeSent: true }) };
  }
  if (err instanceof Error) {
    const cause = (err as { cause?: { code?: unknown } }).cause?.code;
    return { error: scrubText(`${err.name}: ${err.message}${typeof cause === "string" ? ` (${cause})` : ""}`, secrets) };
  }
  return { error: "non-Error thrown" };
}

const dataOf = (j: unknown) => (j as { data?: unknown } | null)?.data;

function taiwanDate(now: number, daysBack = 0): string {
  const t = new Date(now + 8 * 3_600_000 - daysBack * 86_400_000);
  return t.toISOString().slice(0, 10);
}

interface ReadDef {
  label: string;
  group: string;
  path: () => string;
  convert?: (data: unknown, unitOf: (s: string) => number) => unknown;
}

const transactionsRead = (range: TransactionRange): ReadDef => ({
  label: `transactions ${range}`,
  group: "transactions",
  path: () => `/inventory/transactions?${convert.transactionsQuery(range, Date.now())}`,
  convert: (d) => convert.transactions(d),
});

/** Interleaved so the endpoints that share a rate limit are spread out. */
const READS: ReadDef[] = [
  { label: "inventories", group: "inventory", path: () => "/inventory/inventories", convert: (d) => convert.inventories(d) },
  { label: "orderResult", group: "orders", path: () => "/trade/orderResult", convert: (d, u) => convert.orderResults(d, u) },
  transactionsRead("0d"),
  { label: "settlements", group: "settlements", path: () => "/inventory/settlements", convert: (d) => convert.settlements(d) },
  {
    label: "orderResultHistory 30 days",
    group: "orders",
    path: () => `/trade/orderResultHistory?market=0&queryStarted=${taiwanDate(Date.now(), 30)}&queryEnded=${taiwanDate(Date.now())}`,
    convert: (d, u) => convert.orderResultHistory(d, u),
  },
  { label: "BankBalance", group: "balance", path: () => "/user/BankBalance", convert: (d) => convert.balance(d) },
  transactionsRead("3d"),
  { label: "TradeStatus", group: "status", path: () => "/user/TradeStatus", convert: (d) => convert.tradeStatus(d) },
  { label: "MarketTime", group: "status", path: () => "/util/MarketTime", convert: (d) => convert.marketStatus(d) },
  transactionsRead("1m"),
  { label: "machineTime", group: "status", path: () => "/util/machineTime" },
  { label: "KeyInfo", group: "status", path: () => "/user/KeyInfo" },
];

/** Never throws: an unexpected failure ends the run with `fatal` set, and the report so far is kept. */
export async function runProbe(o: ProbeOptions): Promise<Report> {
  const { env, secrets } = o;
  secrets.push(env.keyFile.apiKey, env.keyFile.apiSecret, env.keyFile.account, o.password, o.certPassword);
  const report: Report = {
    probe: 1,
    generatedAt: new Date().toISOString(),
    node: process.version,
    environment: env.environment,
    readsOnly: env.readsOnly,
    testOverride: o.entry !== env.keyFile.entry.replace(/\/+$/, ""),
    certificate: { decoded: false },
    login: { label: "login", endpoint: "POST /User/Login", ok: false, status: null, ms: null },
    reads: [],
    notes: [],
  };
  try {
    await probeSteps(o, report);
  } catch (err) {
    report.fatal = err instanceof Error ? scrubText(`${err.name}: ${err.message}`, secrets) : "unexpected failure";
    o.log(`Stopped: ${report.fatal}`);
  }
  return report;
}

async function probeSteps(o: ProbeOptions, report: Report): Promise<void> {
  const { env, args, secrets, log } = o;
  const { keyFile } = env;
  const rec = new Recorder(o.fetch ?? ((input, init) => fetch(input, init)));
  const api = new EsunApi({ entry: o.entry, apiKey: keyFile.apiKey, apiSecret: keyFile.apiSecret, fetch: rec.fetch as typeof fetch });
  const pacer = new Pacer(o.paceScale, log);

  /** One request through the recorder, as a report step; the value only stays in memory. */
  const step = async <T>(label: string, endpoint: string, run: () => Promise<T>): Promise<{ step: Step; value?: T }> => {
    rec.take();
    const t0 = performance.now();
    try {
      const value = await run();
      const x = rec.take();
      return { step: { label, endpoint, ok: true, status: x?.status ?? null, ms: x?.ms ?? Math.round(performance.now() - t0), ...(x && { contentType: scrubText(x.contentType, secrets), shape: bodyShape(x.body, secrets) }) }, value };
    } catch (err) {
      const x = rec.take();
      return {
        step: {
          label,
          endpoint,
          ok: false,
          status: x?.status ?? (err instanceof EsunError ? (err.status ?? null) : null),
          ms: x?.ms ?? Math.round(performance.now() - t0),
          ...(x && { contentType: scrubText(x.contentType, secrets), shape: bodyShape(x.body, secrets) }),
          ...errorFields(err, secrets),
        },
      };
    }
  };
  const converterCheck = (fn: () => unknown): string => {
    try {
      fn();
      return "ok";
    } catch (err) {
      return scrubText(err instanceof Error ? `${err.name}: ${err.message}` : "non-Error thrown", secrets);
    }
  };
  const show = (s: Step) => log(`  ${s.label.padEnd(28)} ${statusLine(s)}`);

  log("Certificate");
  let cert: DecodedCertificate | null = null;
  let signingKey: CryptoKey | null = null;
  try {
    cert = await decodePkcs12(o.p12, o.certPassword || o.password);
    secrets.push(cert.subjectCN, cert.serialHex);
    report.certificate = { decoded: true, daysUntilExpiry: Math.floor((cert.notAfter - Date.now()) / 86_400_000) };
    try {
      signingKey = await importSigningKey(cert.pkcs8);
      report.certificate.keyImports = true;
    } catch {
      report.certificate.keyImports = false;
    }
  } catch (err) {
    report.certificate = { decoded: false, error: err instanceof Pkcs12Error ? `${err.reason}: ${scrubText(err.message, secrets)}` : "unexpected error" };
  }
  log(`  ${report.certificate.decoded ? `decoded, expires in ${report.certificate.daysUntilExpiry} days` : `not decoded (${report.certificate.error})`}`);

  log("Login");
  await pacer.wait("login");
  const loginStep = await step("login", "POST /User/Login", () => api.login(keyFile.account, o.password));
  const login: LoginResult | undefined = loginStep.value;
  report.login = loginStep.step;
  const loggedInAt = Date.now();
  if (login) {
    secrets.push(login.token, login.ip, login.nationalID);
    report.login.unitsTableSize = Object.keys(login.units).length;
    report.login.ipPresent = login.ip !== "";
    if (cert) report.certificate.cnStartsWithNationalId = cert.subjectCN.startsWith(login.nationalID) ? "yes" : "no";
  } else if (cert) {
    report.certificate.cnStartsWithNationalId = "unknown";
  }
  show(report.login);
  if (!login) {
    report.notes.push("Login failed, so nothing else was tried.");
    return;
  }
  const unitOf = (s: string) => login.units[s] ?? 1000;

  log("Reads");
  for (const r of READS) {
    await pacer.wait(r.group);
    const path = r.path();
    const { step: s, value } = await step(r.label, `GET ${path.split("?")[0]}`, () => api.get(login.token, path));
    if (s.ok) s.converter = r.convert ? converterCheck(() => r.convert!(dataOf(value), unitOf)) : "none (no converter)";
    if (r.label === "machineTime" && s.ok) {
      const t = (dataOf(value) as { time?: unknown } | undefined)?.time;
      const at = typeof t === "string" ? Date.parse(t) : NaN;
      if (Number.isFinite(at)) report.clockSkewSeconds = Math.round((at - Date.now()) / 1000);
    }
    report.reads.push(s);
    show(s);
  }

  log("Market data");
  report.marketData = await marketData(o, api, login.token, rec, step, pacer, show);

  let stream: StreamHandle | null = null;
  if (args.stream > 0) {
    log(`Order stream (listening ${args.stream} s)`);
    stream = openStream(`${o.entry.replace(/^http/, "ws")}/ws?token=${encodeURIComponent(login.token)}`, args.stream, secrets);
    await stream.opened;
  }

  if (args.order && !env.readsOnly) {
    log("Simulated order");
    report.order = await orderFlow(o, api, login, unitOf, cert, signingKey, step, converterCheck, pacer, show);
  }

  if (stream) {
    report.stream = await stream.finish();
    log(`  ${report.stream.opened ? `${report.stream.framesTotal} frame(s), closed ${report.stream.close?.code ?? "?"} by ${report.stream.close?.by ?? "?"}` : `didn't open (${report.stream.error ?? "unknown"})`}`);
  }

  log("Token re-check");
  const waitMs = Math.max(0, TOKEN_RECHECK_AFTER_MS * o.paceScale - (Date.now() - loggedInAt));
  if (waitMs > 0) log(`  (waiting ${Math.ceil(waitMs / 1000)} s, to use the token again ${TOKEN_RECHECK_AFTER_MS / 1000} s after login)`);
  await sleep(waitMs);
  await pacer.wait("status");
  const again = await step("machineTime again", "GET /util/machineTime", () => api.get(login.token, "/util/machineTime"));
  report.tokenRecheck = { ...again.step, secondsAfterLogin: Math.round((Date.now() - loggedInAt) / 1000) };
  show(report.tokenRecheck);

  report.notes.push("Read endpoints are called once each (transactions once per range); values are described by type and pattern only.");
}

type StepFn = <T>(label: string, endpoint: string, run: () => Promise<T>) => Promise<{ step: Step; value?: T }>;

async function marketData(o: ProbeOptions, api: EsunApi, token: string, rec: Recorder, step: StepFn, pacer: Pacer, show: (s: Step) => void): Promise<NonNullable<Report["marketData"]>> {
  const { secrets } = o;
  await pacer.wait("marketdata");
  // E.SUN signs a grant with this login; Fugle exchanges the grant for a market-data token
  const grant = await step("market-data grant", "POST /RealtimeUsage/SdkToken", () => api.post(token, "/RealtimeUsage/SdkToken", {}, "marketdata"));
  show(grant.step);
  const g = grant.value as { provider?: unknown; payload?: unknown } | null | undefined;
  if (typeof g?.provider !== "string" || typeof g.payload !== "string") {
    if (grant.step.ok) grant.step.converter = "no provider/payload strings";
    return { grant: grant.step, tokenReceived: false };
  }
  grant.step.converter = "ok";
  secrets.push(g.provider, g.payload);
  const exchange = await step("fugle token exchange", "POST fugle /v1.0/auth/sdk-token", async () => {
    const res = await rec.fetch(`${o.fugleBase}/v1.0/auth/sdk-token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: g.provider, payload: g.payload }),
      signal: AbortSignal.timeout(15_000),
    });
    const answer = (await res.json().catch(() => null)) as { token?: unknown } | null;
    if (!res.ok) throw new EsunError(`Fugle answered HTTP ${res.status}`, undefined, false, res.status);
    return answer;
  });
  show(exchange.step);
  const mdToken = exchange.value?.token;
  if (typeof mdToken !== "string" || !mdToken) {
    if (exchange.step.ok) exchange.step.converter = "no token string";
    return { grant: grant.step, exchange: exchange.step, tokenReceived: false };
  }
  exchange.step.converter = "ok";
  secrets.push(mdToken);
  // Fugle's REST API takes this token in X-SDK-TOKEN
  const quote = await step("fugle intraday quote", "GET fugle /v1.0/stock/intraday/quote/{symbol}", async () => {
    const res = await rec.fetch(`${o.fugleBase}/v1.0/stock/intraday/quote/${QUOTE_SYMBOL}`, { headers: { "X-SDK-TOKEN": mdToken }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new EsunError(`Fugle answered HTTP ${res.status}`, undefined, false, res.status);
    return null;
  });
  show(quote.step);
  return { grant: grant.step, exchange: exchange.step, quote: quote.step, tokenReceived: true };
}

async function orderFlow(
  o: ProbeOptions,
  api: EsunApi,
  login: LoginResult,
  unitOf: (s: string) => number,
  cert: DecodedCertificate | null,
  key: CryptoKey | null,
  step: StepFn,
  converterCheck: (fn: () => unknown) => string,
  pacer: Pacer,
  show: (s: Step) => void,
): Promise<OrderReport> {
  const { args, secrets, log } = o;
  const { symbol, price } = args.order!;
  const unit = unitOf(symbol);
  const req: OrderRequest = { symbol, side: "buy", shares: unit, price, session: "regular", timeInForce: "ROD", trade: "cash" };
  let order: OrderObject;
  try {
    order = toOrderObject(req, unit);
  } catch (err) {
    log(`  Not a valid order: ${err instanceof Error ? err.message : "unknown"}`);
    return { validated: false, error: err instanceof Error ? err.name : "invalid" };
  }
  const r: OrderReport = { validated: true };
  if (!cert || !key) {
    log("  Skipped: the certificate couldn't be used to sign.");
    return { ...r, error: "no usable certificate" };
  }
  if (!cert.subjectCN.startsWith(login.nationalID)) {
    log("  Skipped: the certificate belongs to another ID than this E.SUN account (A00003).");
    return { ...r, error: "A00003: certificate CN doesn't start with the account's national ID" };
  }
  log(`  ${describeOrder(req, unit)}`);
  log("  This is E.SUN's simulation system: simulated orders never fill. It will be sent once, never retried.");
  const yes = await o.prompter.ask("  Type yes to place it: ", false);
  r.confirmed = yes?.trim() === "yes";
  if (!r.confirmed) {
    log("  Not placed.");
    return r;
  }
  r.signedWithIp = login.ip !== "";
  const plaintext = newOrderPlaintext(order, orderTime(Date.now()), login.ip);
  const signature = await signPlaintext(plaintext, key, cert.certificate);
  await pacer.wait("write");
  const placed = await step("place order", "POST /trade/order", () => api.post(login.token, "/trade/order", { memo: "", plaintext, signature }));
  r.placed = placed.step;
  show(placed.step);
  if (!placed.step.ok) {
    if (placed.step.maybeSent) log("  The answer was lost after sending: check E.SUN's app for this order and cancel it there.");
    return r;
  }
  let ordNo = "";
  placed.step.converter = converterCheck(() => {
    const p = convert.placeOrderResponse(dataOf(placed.value));
    ordNo = p.ordNo;
    r.retCodeZero = /^0+$/.test(p.retCode);
  });
  if (ordNo) secrets.push(ordNo);
  if (r.retCodeZero === false) {
    log("  E.SUN answered with a non-zero code (in the report). Nothing to cancel unless the order shows up in E.SUN's app.");
  }

  const findOrder = (list: OrderResult[]): [OrderResult | undefined, OrderReport["found"]] => {
    const byNo = ordNo ? list.find((x) => x.ordNo === ordNo) : undefined;
    if (byNo) return [byNo, "by order number"];
    const same = list.filter((x) => x.stockNo === order.stockNo && x.buySell === "B" && x.apCode === "1" && Math.abs(x.odPrice - price) < 1e-9 && openShares(x) > 0);
    return same.length ? [same[same.length - 1], "by matching fields"] : [undefined, "no"];
  };
  const readOrders = async (label: string) => {
    await sleep(2_000 * o.paceScale);
    await pacer.wait("orders");
    const s = await step(label, "GET /trade/orderResult", () => api.get(login.token, "/trade/orderResult"));
    let list: OrderResult[] = [];
    if (s.step.ok) s.step.converter = converterCheck(() => (list = convert.orderResults(dataOf(s.value), unitOf)));
    show(s.step);
    return { step: s.step, list };
  };

  const lookup = await readOrders("orderResult after order");
  r.lookup = lookup.step;
  const [found, how] = findOrder(lookup.list);
  r.found = how;
  if (!found) {
    log("  The order wasn't found in today's orders: if it shows up in E.SUN's app, cancel it there.");
    return r;
  }
  secrets.push(found.ordNo, found.preOrdNo);
  let ref;
  try {
    ref = toOrderRef(found);
  } catch (err) {
    log(`  Can't build the cancel: ${err instanceof Error ? scrubText(err.message, secrets) : "unknown"}. Cancel it in E.SUN's app.`);
    return { ...r, error: "toOrderRef refused the order" };
  }
  log("  Found it. Cancel it now (modifyVolume with 0, which cancels all that's left)?");
  const yes2 = await o.prompter.ask("  Type yes to cancel it: ", false);
  r.cancelConfirmed = yes2?.trim() === "yes";
  if (!r.cancelConfirmed) {
    log("  Not cancelled: it stays open in simulation until the end of the day.");
    return r;
  }
  const cancelText = cancelPlaintext(ref, 0, orderTime(Date.now()), login.ip);
  const cancelSig = await signPlaintext(cancelText, key, cert.certificate);
  await pacer.wait("write");
  const cancel = await step("cancel order", "POST /trade/modifyVolume", () => api.post(login.token, "/trade/modifyVolume", { plaintext: cancelText, signature: cancelSig }));
  r.cancel = cancel.step;
  if (cancel.step.ok) {
    cancel.step.converter = converterCheck(() => {
      r.cancelRetCodeZero = /^0+$/.test(convert.replaceOrderResponse(dataOf(cancel.value)).retCode);
    });
  }
  show(cancel.step);
  if (!cancel.step.ok) return r;

  const after = await readOrders("orderResult after cancel");
  r.after = after.step;
  const [again] = findOrder(after.list);
  const same = again ?? after.list.find((x) => x.ordNo === found.ordNo);
  r.stillOpenAfterCancel = same ? openShares(same) > 0 : "unknown";
  return r;
}

interface StreamHandle {
  opened: Promise<void>;
  finish(): Promise<StreamReport>;
}

interface WsLike {
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { code: number; reason: string; wasClean: boolean }) => void) | null;
  close(code?: number): void;
  readyState: number;
}

function openStream(url: string, seconds: number, secrets: readonly string[]): StreamHandle {
  const started = Date.now();
  const at = () => Date.now() - started;
  const report: StreamReport = {
    seconds,
    opened: false,
    errorEvents: 0,
    framesTotal: 0,
    frames: [],
    keepAlive: "Node's WebSocket answers pings itself and doesn't expose ping/pong control frames; text frames that look like keep-alives would be listed under frames.",
  };
  const Ws = (globalThis as unknown as { WebSocket?: new (url: string) => WsLike }).WebSocket;
  if (!Ws) {
    report.error = "this Node has no global WebSocket";
    return { opened: Promise.resolve(), finish: async () => report };
  }
  let lastFrameAt = 0;
  let closedBy: "server" | "probe" = "server";
  let resolveOpen!: () => void;
  const opened = new Promise<void>((r) => (resolveOpen = r));
  let resolveClosed!: () => void;
  const closed = new Promise<void>((r) => (resolveClosed = r));
  let ws: WsLike;
  try {
    ws = new Ws(url);
  } catch (err) {
    report.error = scrubText(err instanceof Error ? err.message : "couldn't open", secrets);
    return { opened: Promise.resolve(), finish: async () => report };
  }
  const openTimer = setTimeout(resolveOpen, 15_000);
  ws.onopen = () => {
    report.opened = true;
    report.openMs = at();
    lastFrameAt = at();
    clearTimeout(openTimer);
    resolveOpen();
  };
  ws.onerror = () => {
    report.errorEvents++;
  };
  ws.onclose = (ev) => {
    report.close = { code: ev.code, reason: scrubText(ev.reason ?? "", secrets), wasClean: ev.wasClean, by: closedBy, atMs: at() };
    clearTimeout(openTimer);
    resolveOpen();
    resolveClosed();
  };
  ws.onmessage = (ev) => {
    const now = at();
    report.longestSilenceMs = Math.max(report.longestSilenceMs ?? 0, now - lastFrameAt);
    lastFrameAt = now;
    report.framesTotal++;
    if (report.frames.length >= MAX_FRAMES_KEPT) return;
    if (typeof ev.data !== "string") {
      const size = (ev.data as { size?: number; byteLength?: number }).size ?? (ev.data as { byteLength?: number }).byteLength;
      report.frames.push({ atMs: now, type: "binary", ...(size !== undefined && { bytes: size }), json: false, converter: "not text" });
      return;
    }
    const text = ev.data;
    const frame: Frame = { atMs: now, type: "text", json: false, converter: "" };
    try {
      const parsed = JSON.parse(text) as { data?: unknown };
      frame.json = true;
      frame.shape = redact(parsed, secrets);
      const d = parsed?.data;
      const value = Array.isArray(d) ? d[1] : (d as { $value?: unknown } | undefined)?.$value;
      if (typeof value === "string") {
        try {
          frame.valueShape = redact(JSON.parse(value), secrets);
        } catch {
          frame.valueShape = `str:${patternOf(value)}`;
        }
      }
    } catch {
      frame.shape = `not JSON: str:${patternOf(text)}`;
    }
    try {
      const m = convert.wsMessage(text);
      frame.converter = `ok (${m.kind === "ACK" || m.kind === "MAT" ? m.kind : "other kind"})`;
    } catch (err) {
      frame.converter = scrubText(err instanceof Error ? `${err.name}: ${err.message}` : "error", secrets);
    }
    report.frames.push(frame);
  };
  return {
    opened,
    async finish() {
      const remaining = seconds * 1000 - at();
      if (remaining > 0 && ws.readyState <= 1) await Promise.race([sleep(remaining), closed]);
      if (ws.readyState <= 1) {
        closedBy = "probe";
        ws.close(1000);
        await Promise.race([closed, sleep(5_000)]);
      }
      if (report.opened && !report.close) report.close = { code: 0, reason: "no close event within 5 s", wasClean: false, by: "probe", atMs: at() };
      return report;
    },
  };
}

function statusLine(s: Step): string {
  const parts = [s.ok ? "ok " : "ERR", s.status !== null ? `HTTP ${s.status}` : "no answer", s.ms !== null ? `${s.ms} ms` : ""];
  if (s.code) parts.push(`code ${s.code}`);
  if (s.error && !s.ok) parts.push(s.error);
  if (s.converter) parts.push(`converter: ${s.converter}`);
  return parts.filter(Boolean).join("  ");
}

export function summary(r: Report): string {
  const lines: string[] = [];
  const add = (label: string, text: string) => lines.push(`${label.padEnd(30)} ${text}`);
  lines.push(`E.SUN probe summary (${r.environment}${r.readsOnly ? ", reads only" : ""}${r.testOverride ? ", TEST SERVER" : ""})`);
  const c = r.certificate;
  add("certificate", c.decoded ? `decoded, key ${c.keyImports ? "usable" : "NOT usable"}, CN starts with ID: ${c.cnStartsWithNationalId ?? "?"}, expires in ${c.daysUntilExpiry} days` : `NOT decoded (${c.error})`);
  add("login", `${statusLine(r.login)}${r.login.ok ? `  units table: ${r.login.unitsTableSize}  ip: ${r.login.ipPresent ? "present" : "absent"}` : ""}`);
  for (const s of r.reads) add(s.label, statusLine(s));
  if (r.clockSkewSeconds !== undefined) add("clock skew vs E.SUN", `${r.clockSkewSeconds} s`);
  if (r.marketData) {
    add("market-data grant", statusLine(r.marketData.grant));
    if (r.marketData.exchange) add("fugle token exchange", statusLine(r.marketData.exchange));
    if (r.marketData.quote) add("fugle intraday quote", statusLine(r.marketData.quote));
  }
  if (r.stream) {
    const s = r.stream;
    const kinds = s.frames.map((f) => f.converter).reduce<Record<string, number>>((m, k) => ((m[k] = (m[k] ?? 0) + 1), m), {});
    add(
      "order stream",
      s.opened
        ? `opened in ${s.openMs} ms, ${s.framesTotal} frame(s)${s.framesTotal ? ` [${Object.entries(kinds).map(([k, n]) => `${n}× ${k}`).join("; ")}]` : ""}, close ${s.close?.code} by ${s.close?.by}`
        : `NOT opened (${s.error ?? `close ${s.close?.code ?? "?"}`})`,
    );
  }
  if (r.order) {
    const o = r.order;
    if (!o.validated) add("order", `not valid (${o.error})`);
    else if (o.confirmed === false) add("order", "declined at the prompt");
    else if (o.error && !o.placed) add("order", `skipped (${o.error})`);
    else {
      if (o.placed) add("order placed", `${statusLine(o.placed)}${o.retCodeZero !== undefined ? `  retcode zero: ${o.retCodeZero}` : ""}`);
      if (o.found) add("order found in orderResult", o.found);
      if (o.cancelConfirmed === false) add("cancel", "declined at the prompt");
      if (o.cancel) add("cancel", `${statusLine(o.cancel)}${o.cancelRetCodeZero !== undefined ? `  retcode zero: ${o.cancelRetCodeZero}` : ""}`);
      if (o.stillOpenAfterCancel !== undefined) add("still open after cancel", String(o.stillOpenAfterCancel));
    }
  }
  if (r.tokenRecheck) add(`token after ${r.tokenRecheck.secondsAfterLogin} s`, statusLine(r.tokenRecheck));
  if (r.fatal) add("STOPPED", r.fatal);
  return lines.join("\n");
}

/** Last line of defence: no known secret may appear anywhere in the written report. */
export function sealReport(report: Report, secrets: readonly string[]): string {
  const text = JSON.stringify(report, null, 2);
  const leaks = secrets.filter((s) => typeof s === "string" && s.length >= 4 && text.includes(s));
  if (!leaks.length) return text;
  const clean = JSON.parse(JSON.stringify(report, (_k, v: unknown) => (typeof v === "string" ? scrubText(v, secrets) : v))) as Report;
  clean.notes.push(`${leaks.length} secret(s) were found in the report and replaced; please tell us, it's a probe bug.`);
  return JSON.stringify(clean, null, 2);
}

async function main(): Promise<number> {
  const secrets: string[] = [];
  const say = (line: string) => process.stdout.write(`${line}\n`);
  const fail = (err: unknown) => {
    process.stderr.write(`${err instanceof Error ? `${err.name}: ${scrubText(err.message, secrets)}` : "unexpected failure"}\n`);
  };
  process.on("uncaughtException", (err: unknown) => {
    fail(err);
    process.exit(1);
  });
  process.on("unhandledRejection", (err: unknown) => {
    fail(err);
    process.exit(1);
  });

  let args: ProbeArgs;
  let env: Environment;
  let testBase: string | null;
  let iniText: string;
  let p12: Uint8Array;
  try {
    args = parseProbeArgs(process.argv.slice(2));
    if (args.help) {
      say(USAGE);
      return 0;
    }
    testBase = testOverride(process.env[TEST_BASE_ENV]);
    iniText = readFileSync(args.ini, "utf8");
    p12 = new Uint8Array(readFileSync(args.p12));
    env = checkEnvironment(iniText, args);
    if (args.order) toOrderObject({ symbol: args.order.symbol, side: "buy", shares: 1000, price: args.order.price, session: "regular", timeInForce: "ROD", trade: "cash" }, 1000);
  } catch (err) {
    const known = err instanceof UsageError || (err instanceof Error && ["KeyFileError", "OrderRuleError"].includes(err.name));
    if (known) process.stderr.write(`${(err as Error).message}\n\n${USAGE}\n`);
    else if ((err as { code?: string }).code === "ENOENT") process.stderr.write("File not found: check the --ini and --p12 paths.\n");
    else fail(err);
    return 2;
  }

  if (testBase) {
    say("!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!");
    say(`!!! ${TEST_BASE_ENV} is set: every request goes to ${testBase},`);
    say("!!! NOT to E.SUN or Fugle. This is for the probe's own tests only.");
    say("!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!");
  }
  say(`Environment: ${env.environment} (${env.host})${env.readsOnly ? ", reads only" : ""}`);
  if (args.order) say("A simulated order will be shown for confirmation before anything is sent.");

  const prompter = new Prompter();
  const password = await prompter.ask("E.SUN login password: ", true);
  if (!password) {
    process.stderr.write("No password given; stopped.\n");
    return 2;
  }
  secrets.push(password);
  const certPassword = await prompter.ask("Certificate password (Enter = same as the login password): ", true);
  if (certPassword === null) {
    process.stderr.write("Stopped.\n");
    return 2;
  }
  if (certPassword) secrets.push(certPassword);

  const entryPath = new URL(env.keyFile.entry).pathname.replace(/\/+$/, "");
  const report = await runProbe({
    env,
    args,
    p12,
    password,
    certPassword,
    secrets,
    prompter,
    log: say,
    entry: testBase ? `${testBase}${entryPath}` : env.keyFile.entry.replace(/\/+$/, ""),
    fugleBase: testBase ? `${testBase}/marketdata` : FUGLE_BASE,
    paceScale: testBase ? 0 : 1,
  });
  const out = resolve(args.out);
  writeFileSync(out, `${sealReport(report, secrets)}\n`, { mode: 0o600 });
  say("");
  say(summary(report));
  say("");
  say(`Report written to ${out}. It holds shapes and codes only, no account data: please read it before sending it to us.`);
  return report.fatal ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(
    (code) => process.exit(code),
    () => {
      process.stderr.write("unexpected failure\n");
      process.exit(1);
    },
  );
}
