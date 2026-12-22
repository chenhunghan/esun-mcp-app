import { describe, expect, it } from "vitest";
import { EsunApi } from "../src/esun/api.js";
import { EsunError } from "../src/esun/client.js";
import { requestSignature } from "../src/esun/sign.js";
import { headers, requests, type CapturedRequest } from "./support/esun-vectors.js";

const ENTRY = "https://esuntradingapi-simulation.esunsec.com.tw/api/v1";

interface Sent {
  url: string;
  method: string;
  headers: [string, string][];
  body: string | null;
}

function api(answer: (s: Sent) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    const s: Sent = {
      url: String(url),
      method: init.method ?? "GET",
      headers: init.headers as [string, string][],
      body: init.body ? new TextDecoder().decode(init.body as Uint8Array) : null,
    };
    sent.push(s);
    return answer(s);
  }) as typeof globalThis.fetch;
  return { sent, api: new EsunApi({ entry: ENTRY, apiKey: "fakekey", apiSecret: "fakesecret", fetch }) };
}

const captured = (path: string) => requests.find((r) => r.path === path) as CapturedRequest;
/** What the SDK sent, less what the HTTP stack adds */
const sdkHeaderNames = (r: CapturedRequest) => Object.keys(headers(r)).filter((k) => !["content-length", "accept", "host"].includes(k));

describe("E.SUN API client", () => {
  it("logs in as the SDK does", async () => {
    const { api: a, sent } = api(() => new Response(captured("/api/v1/User/Login").response.body));
    expect(await a.login("A123456789", "fakepw")).toEqual({ token: "TOK123", ip: "1.2.3.4", nationalID: "A123456789", acct: "", units: { "9999": 100 } });
    expect(sent[0]!.url).toBe(`${ENTRY}/User/Login`);
    expect(sent[0]!.headers.map(([k]) => k)).toEqual(sdkHeaderNames(captured("/api/v1/User/Login")));
    expect(JSON.parse(sent[0]!.body!)).toEqual({ account: "A123456789", password: "fakepw" });
  });

  it("signs reads with the SDK's headers, in its order", async () => {
    const { api: a, sent } = api(() => new Response(captured("/api/v1/inventory/inventories").response.body));
    await a.get("TOK123", "/inventory/inventories");
    const h = Object.fromEntries(sent[0]!.headers);
    expect(sent[0]!.headers.map(([k]) => k)).toEqual(sdkHeaderNames(captured("/api/v1/inventory/inventories")));
    expect(h.authorization).toBe("Bearer TOK123");
    expect(h.signature).toBe(await requestSignature("fakekey", "fakesecret", h.timestamp!, h.nonce!, "/inventory/inventories", ""));
    for (const k of ["vendor", "platform", "sdk_type", "sdktype", "sdk_version", "sdkversion"]) expect(h[k], k).toBe(headers(captured("/api/v1/inventory/inventories"))[k]);
  });

  it("signs the path without its query", async () => {
    const { api: a, sent } = api(() => new Response('{"data":{"matsums":[]}}'));
    await a.get("TOK123", "/inventory/transactions?queryType=2");
    const h = Object.fromEntries(sent[0]!.headers);
    expect(h.signature).toBe(await requestSignature("fakekey", "fakesecret", h.timestamp!, h.nonce!, "/inventory/transactions", ""));
  });

  it("sends signed posts with only the SDK's content_type header", async () => {
    const order = requests.find((r) => r.path === "/api/v1/trade/order")!;
    const { api: a, sent } = api(() => new Response(order.response.body));
    await a.post("TOK123", "/trade/order", { memo: "", plaintext: "P", signature: "S" });
    expect(sent[0]!.headers.map(([k]) => k)).toEqual(sdkHeaderNames(order));
    expect(sent[0]!.headers.some(([k]) => k.toLowerCase() === "content-type")).toBe(false);
  });

  it("reports E.SUN's error code", async () => {
    const { api: a } = api(() => Response.json({ error: { code: "A00006", message: "date format error" } }, { status: 400 }));
    const err = await a.get("T", "/x").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EsunError);
    expect(err).toMatchObject({ code: "A00006", message: "date format error", maybeSent: false, status: 400 });
  });

  it("says a write may have gone through when the answer is lost", async () => {
    const down = api(() => Promise.reject(new TypeError("network")));
    expect(await down.api.post("T", "/trade/order", {}).catch((e: unknown) => e)).toMatchObject({ maybeSent: true });
    expect(await down.api.get("T", "/trade/orderResult").catch((e: unknown) => e)).toMatchObject({ maybeSent: false });
    const gateway = api(() => new Response("bad gateway", { status: 502 }));
    expect(await gateway.api.post("T", "/trade/order", {}).catch((e: unknown) => e)).toMatchObject({ maybeSent: true, status: 502 });
    const garbled = api(() => new Response("<html>"));
    expect(await garbled.api.post("T", "/trade/order", {}).catch((e: unknown) => e)).toMatchObject({ maybeSent: true });
  });

  it("knows a refusal before the order was looked at isn't a send", async () => {
    const { api: a } = api(() => new Response("", { status: 401 }));
    expect(await a.post("T", "/trade/order", {}).catch((e: unknown) => e)).toMatchObject({ maybeSent: false, status: 401 });
  });

  it("refuses a login answer without a token", async () => {
    const { api: a } = api(() => Response.json({ data: { nationalID: "A1" } }));
    await expect(a.login("A", "p")).rejects.toMatchObject({ code: "A00004" });
  });
});
