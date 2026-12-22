import { readFileSync } from "node:fs";

/** Requests the official SDK sent to a fake server, and what the SDK returned (all values fake). */
export interface CapturedRequest {
  method: string;
  path: string;
  rawHeaders: string[];
  bodyUtf8: string;
  response: { status: number; body: string };
}
export interface SdkResult {
  call: string;
  args: unknown[];
  ok: boolean;
  out: string;
}

const lines = (f: string) => readFileSync(`test/fixtures/esun/${f}`, "utf8").trim().split("\n").map((l) => JSON.parse(l) as unknown);

export const requests = lines("requests.jsonl") as CapturedRequest[];
/** Orders the SDK signed after a login answer with an account number (acct), as the real E.SUN sends */
export const accountOrders = lines("account-orders.jsonl") as CapturedRequest[];
export const sdkResults = lines("sdk-results.jsonl") as SdkResult[];

export function headers(r: CapturedRequest): Record<string, string> {
  const h: Record<string, string> = {};
  for (let i = 0; i < r.rawHeaders.length; i += 2) h[r.rawHeaders[i]!] = r.rawHeaders[i + 1]!;
  return h;
}

export function pemToDer(file: string): Uint8Array {
  const b64 = readFileSync(`test/fixtures/esun/cert1/${file}`, "utf8").replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

export const BASE = "/api/v1";
