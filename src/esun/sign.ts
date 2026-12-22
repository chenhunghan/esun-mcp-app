/**
 * The two signatures E.SUN's API checks, as the official SDK 2.2.0 makes them.
 * Every call but login carries an HMAC-SHA256 of apiKey + timestamp + nonce +
 * path (no query) + body, keyed with the API secret. Orders also carry a CMS
 * SignedData over a 19-field "plaintext", signed with the account's
 * certificate; RSA PKCS#1 v1.5 is deterministic, so these match the SDK's
 * bytes exactly.
 */
import { children, explicit0, int, nul, octets, oid, raw, readTlv, seq, set } from "./der.js";
import type { OrderObject, OrderRef } from "./types.js";

const enc = new TextEncoder();
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

export function makeNonce(length = 10): string {
  const out: string[] = [];
  const buf = new Uint8Array(32);
  while (out.length < length) {
    crypto.getRandomValues(buf);
    // 248 = 4 × 62: dropping larger bytes keeps every character equally likely
    for (const b of buf) if (b < 248 && out.length < length) out.push(ALNUM[b % 62]!);
  }
  return out.join("");
}

export async function requestSignature(apiKey: string, apiSecret: string, timestamp: string, nonce: string, path: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(apiSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(apiKey + timestamp + nonce + path + body)));
  return Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** yyyyMMddHHmmssSSS in Taiwan time: the SDK uses the host's zone, and its users are in UTC+8. */
export function orderTime(now: number): string {
  const t = new Date(now + 8 * 3_600_000);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${t.getUTCFullYear()}${p(t.getUTCMonth() + 1)}${p(t.getUTCDate())}${p(t.getUTCHours())}${p(t.getUTCMinutes())}${p(t.getUTCSeconds())}${p(t.getUTCMilliseconds(), 3)}`;
}

/** What the login answer adds to every signed order */
export interface OrderSender {
  acct: string;
  ip: string;
}

/** The fields are joined with "_" unescaped, so none may contain one. */
function join(from: OrderSender, order: string[], time: string): string {
  const fields = [from.acct, ...order, time, from.ip];
  if (fields.some((f) => f.includes("_"))) throw new Error("An order field contains '_'");
  return ["FAJ", "S", ...fields].join("_");
}

export function newOrderPlaintext(o: OrderObject, time: string, from: OrderSender): string {
  return join(from, ["0", "0", "N", o.apCode, o.trade, o.buySell, o.stockNo, o.quantity, "0", o.priceFlag, o.price, "0", o.bsFlag, "0"], time);
}

/** cancel: units to cancel (lots, or shares for odd lots); 0 cancels the whole order */
export function cancelPlaintext(o: OrderRef, cancel: number, time: string, from: OrderSender): string {
  return join(from, [o.workDate, o.ordStatus, cancel === 0 ? "D" : "C", o.apCode, o.trade, o.buySell, o.stockNo, String(o.orgQty), String(cancel), o.priceFlag, String(o.odPrice), "0", o.bsFlag, o.ordNo], time);
}

/** A new limit price, or a new price flag with the order's price kept */
export function changePricePlaintext(o: OrderRef, change: { price: number } | { priceFlag: string }, time: string, from: OrderSender): string {
  const flag = "priceFlag" in change ? change.priceFlag : o.priceFlag;
  // String(31) is "31", matching the SDK's Rust f64 formatting
  const price = "price" in change ? String(change.price) : String(o.odPrice);
  return join(from, [o.workDate, o.ordStatus, "P", o.apCode, o.trade, o.buySell, o.stockNo, String(o.orgQty), "0", flag, String(o.odPrice), price, o.bsFlag, o.ordNo], time);
}

function utf16le(s: string): Uint8Array {
  const out = new Uint8Array(s.length * 2);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    out[2 * i] = c & 0xff;
    out[2 * i + 1] = c >> 8;
  }
  return out;
}

function issuerAndSerial(certificate: Uint8Array): { issuer: Uint8Array; serial: Uint8Array } {
  const tbs = children(certificate, readTlv(certificate, 0))[0];
  if (!tbs) throw new Error("Not a certificate");
  const f = children(certificate, tbs);
  const i = f[0]?.tag === 0xa0 ? 1 : 0;
  const serial = f[i];
  const issuer = f[i + 2];
  if (!serial || !issuer) throw new Error("Not a certificate");
  return { serial: raw(certificate, serial), issuer: raw(certificate, issuer) };
}

export function importSigningKey(pkcs8: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("pkcs8", pkcs8, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-1" }, false, ["sign"]);
}

/**
 * Base64 DER ContentInfo: SignedData v1, SHA-1 (with NULL parameters), the
 * UTF-16LE plaintext attached, the signer's certificate only, one SignerInfo
 * with no signed attributes. openssl cms omits the NULLs, so it can't stand in.
 */
export async function signPlaintext(plaintext: string, key: CryptoKey, certificate: Uint8Array): Promise<string> {
  const content = utf16le(plaintext);
  const signature = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, content));
  const { issuer, serial } = issuerAndSerial(certificate);
  const sha1 = seq(oid("1.3.14.3.2.26"), nul());
  const signerInfo = seq(int(1), seq(issuer, serial), sha1, seq(oid("1.2.840.113549.1.1.1"), nul()), octets(signature));
  const signedData = seq(int(1), set(sha1), seq(oid("1.2.840.113549.1.7.1"), explicit0(octets(content))), explicit0(certificate), set(signerInfo));
  return toBase64(seq(oid("1.2.840.113549.1.7.2"), explicit0(signedData)));
}

export function toBase64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

export function fromBase64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
