import { describe, expect, it } from "vitest";
import { cancelPlaintext, changePricePlaintext, importSigningKey, makeNonce, newOrderPlaintext, orderTime, requestSignature, signPlaintext } from "../src/esun/sign.js";
import type { OrderObject, OrderRef } from "../src/esun/types.js";
import { BASE, headers, pemToDer, requests, sdkResults } from "./support/esun-vectors.js";

describe("request signatures", () => {
  it("match every signed request the official SDK sent", async () => {
    const signed = requests.filter((r) => headers(r).signature);
    expect(signed.length).toBeGreaterThan(10);
    for (const r of signed) {
      const h = headers(r);
      const path = r.path.startsWith(BASE) ? r.path.slice(BASE.length) : r.path;
      expect(await requestSignature(h.key!, "fakesecret", h.timestamp!, h.nonce!, path, r.bodyUtf8), `${r.method} ${r.path}`).toBe(h.signature);
    }
  });

  it("use 10-character alphanumeric nonces", () => {
    for (let i = 0; i < 50; i++) expect(makeNonce()).toMatch(/^[A-Za-z0-9]{10}$/);
  });
});

describe("order signatures", () => {
  const orderCalls = sdkResults.filter((r) => ["order", "modifyVolume", "modifyPrice"].includes(r.call));
  const orderRequests = requests.filter((r) => /\/trade\/(order|modifyVolume|modifyPrice)$/.test(r.path));

  it("rebuild the SDK's plaintext for each order, cancel and price change", () => {
    expect(orderCalls.length).toBe(orderRequests.length);
    orderRequests.forEach((r, i) => {
      const body = JSON.parse(r.bodyUtf8) as { plaintext: string };
      const parts = body.plaintext.split("_");
      const [time, ip] = [parts[17]!, parts[18]!];
      const c = orderCalls[i]!;
      const expected =
        c.call === "order"
          ? newOrderPlaintext(c.args[0] as OrderObject, time, ip)
          : c.call === "modifyVolume"
            ? cancelPlaintext(c.args[0] as OrderRef, c.args[1] as number, time, ip)
            : changePricePlaintext(c.args[0] as OrderRef, c.args[1] != null ? { price: c.args[1] as number } : { priceFlag: c.args[2] as string }, time, ip);
      expect(expected, c.call).toBe(body.plaintext);
    });
  });

  it("are the SDK's bytes exactly", async () => {
    const key = await importSigningKey(pemToDer("key.pem"));
    const cert = pemToDer("cert.pem");
    for (const r of orderRequests) {
      const body = JSON.parse(r.bodyUtf8) as { plaintext: string; signature: string };
      expect(await signPlaintext(body.plaintext, key, cert), r.path).toBe(body.signature);
    }
  });

  it("stamp orders in Taiwan time", () => {
    expect(orderTime(Date.UTC(2024, 11, 31, 1, 30, 15, 123))).toBe("20241231093015123");
    expect(orderTime(Date.UTC(2024, 11, 31, 16, 0, 0, 5))).toBe("20250101000000005");
  });

  it("refuse a field that would shift the others", () => {
    const o: OrderObject = { apCode: "1", trade: "0", buySell: "B", stockNo: "28_4", quantity: "1", priceFlag: "0", price: "30", bsFlag: "R" };
    expect(() => newOrderPlaintext(o, "20241231093015123", "1.2.3.4")).toThrow(/_/);
  });
});
