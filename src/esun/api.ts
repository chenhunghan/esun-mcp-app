/**
 * E.SUN's trading API over fetch, with the headers and signatures the official
 * SDK 2.2.0 sends. Stateless: the caller keeps the login token.
 */
import { EsunError } from "./client.js";
import { makeNonce, requestSignature } from "./sign.js";

export interface ApiOptions {
  /** The key file's entry, e.g. https://esuntradingapi.esunsec.com.tw/api/v1 */
  entry: string;
  apiKey: string;
  apiSecret: string;
  fetch?: typeof fetch;
  now?: () => number;
  nonce?: () => string;
}

export interface LoginResult {
  token: string;
  /** E.SUN's view of the caller's address; it goes into every signed order */
  ip: string;
  nationalID: string;
  /** The account number as E.SUN writes it; every signed order names it, and is refused without it (AW00001) */
  acct: string;
  /** Shares per lot for the stocks that don't trade in 1000s */
  units: Record<string, number>;
}

const SDK_VERSION = "2.2.0";
const READ_TIMEOUT_MS = 15_000;
const WRITE_TIMEOUT_MS = 20_000;
const enc = new TextEncoder();

/** "marketdata" for the market-data token, as E.SUN's market-data SDK sends it */
type SdkType = "trade" | "marketdata";

function sdkHeaders(type: SdkType = "trade"): [string, string][] {
  // Both spellings, as the SDK sends them
  return [
    ["vendor", "FG"],
    ["platform", "javascript"],
    ["sdk_type", type],
    ["sdktype", type],
    ["sdk_version", SDK_VERSION],
    ["sdkversion", SDK_VERSION],
  ];
}

export class EsunApi {
  private entry: string;
  private fetch: typeof fetch;
  private now: () => number;
  private nonce: () => string;

  constructor(private o: ApiOptions) {
    this.entry = o.entry.replace(/\/+$/, "");
    this.fetch = o.fetch ?? fetch.bind(globalThis);
    this.now = o.now ?? Date.now;
    this.nonce = o.nonce ?? makeNonce;
  }

  async login(account: string, password: string): Promise<LoginResult> {
    const res = await this.send("POST", "/User/Login", [["key", this.o.apiKey], ...sdkHeaders(), ["content-type", "application/json"]], JSON.stringify({ account, password }), false);
    const d = (res as { data?: Record<string, unknown> } | null)?.data;
    if (!d || typeof d.token !== "string" || !d.token || typeof d.nationalID !== "string") throw new EsunError("E.SUN's login answer wasn't understood", "A00004");
    const units: Record<string, number> = {};
    if (d.volumeUnitNot1000Mapping && typeof d.volumeUnitNot1000Mapping === "object") {
      for (const [k, v] of Object.entries(d.volumeUnitNot1000Mapping)) if (Number.isInteger(v) && (v as number) > 0) units[k] = v as number;
    }
    return { token: d.token, ip: typeof d.ip === "string" ? d.ip : "", nationalID: d.nationalID, acct: typeof d.acct === "string" ? d.acct : "", units };
  }

  /** A signed GET; `path` may carry a query string, which isn't signed. */
  get(token: string, path: string): Promise<unknown> {
    return this.signed(token, "GET", path, "");
  }

  /** A signed POST. Errors after the request may have arrived say so (maybeSent). */
  post(token: string, path: string, body: unknown, type: SdkType = "trade"): Promise<unknown> {
    return this.signed(token, "POST", path, JSON.stringify(body), type);
  }

  private async signed(token: string, method: "GET" | "POST", path: string, body: string, type: SdkType = "trade"): Promise<unknown> {
    const timestamp = String(Math.floor(this.now() / 1000));
    const nonce = this.nonce();
    const signature = await requestSignature(this.o.apiKey, this.o.apiSecret, timestamp, nonce, path.split("?")[0]!, body);
    const headers: [string, string][] = [
      // The SDK sends this underscore name on signed POSTs, and no Content-Type
      ...(method === "POST" ? [["content_type", "application/json"] as [string, string]] : []),
      ["key", this.o.apiKey],
      ["signature", signature],
      ["timestamp", timestamp],
      ["nonce", nonce],
      ...sdkHeaders(type),
      ["authorization", `Bearer ${token}`],
    ];
    return this.send(method, path, headers, method === "POST" ? body : null, method === "POST");
  }

  private async send(method: string, path: string, headers: [string, string][], body: string | null, write: boolean): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetch(`${this.entry}${path}`, {
        method,
        headers,
        // Bytes, so fetch adds no Content-Type of its own
        body: body === null ? null : enc.encode(body),
        redirect: "manual",
        signal: AbortSignal.timeout(write ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS),
      });
    } catch (err) {
      const timedOut = err instanceof DOMException && err.name === "TimeoutError";
      // A write whose answer never came may still have been carried out
      throw new EsunError(timedOut ? "E.SUN didn't answer in time" : "Couldn't reach E.SUN", undefined, write, undefined);
    }
    // Null when it broke off
    const text = await res.text().catch(() => null);
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = undefined;
    }
    if (!res.ok) {
      const error = (json as { error?: { code?: unknown; message?: unknown } } | null | undefined)?.error;
      if (error && (typeof error.code === "string" || typeof error.code === "number")) {
        throw new EsunError(typeof error.message === "string" && error.message ? error.message : "E.SUN refused the request", String(error.code), false, res.status);
      }
      // No error body: a gateway failure in front of E.SUN may come after the order was taken
      throw new EsunError(`E.SUN answered HTTP ${res.status}`, undefined, write && res.status >= 500, res.status, text === "");
    }
    if (json === undefined || json === null) throw new EsunError("E.SUN's answer wasn't understood", "A00001", write, res.status);
    return json;
  }
}
