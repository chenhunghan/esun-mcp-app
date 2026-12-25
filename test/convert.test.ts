import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as convert from "../src/esun/convert.js";
import { ResponseShapeError } from "../src/esun/convert.js";
import type { OrderResult } from "../src/esun/types.js";

const read = (path: string) => readFileSync(path, "utf8");
const responses = JSON.parse(read("test/fixtures/esun/responses.json")) as Record<string, { json: { data?: unknown } }>;
const results = read("test/fixtures/esun/sdk-results.jsonl")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l) as { call: string; args: unknown[]; ok: boolean; out: unknown });
const wsCases = read("test/fixtures/esun/ws.jsonl")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l) as { input: string; result: { ok?: boolean; out?: string; err?: string; panic?: string } });

const login = responses["POST /api/v1/User/Login"]!.json.data as { volumeUnitNot1000Mapping: Record<string, number> };
const unitOf = (stockNo: string) => login.volumeUnitNot1000Mapping[stockNo] ?? 1000;

/** @esun/trade renames memo to userDef in what it returns; the captured answers are from before that, so the same rename is applied here. */
function wrapper(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(wrapper);
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k === "memo" ? "userDef" : k, wrapper(x)]));
  }
  return v;
}

const CALLS: Record<string, { path: string; convert: (data: unknown) => unknown; pick: (data: Record<string, unknown>) => unknown }> = {
  getOrderResults: { path: "GET /api/v1/trade/orderResult", convert: (d) => convert.orderResults(d, unitOf), pick: (d) => d.orderResults },
  getOrderResultHistory: { path: "GET /api/v1/trade/orderResultHistory", convert: (d) => convert.orderResultHistory(d, unitOf), pick: (d) => d.orderResultHistory },
  getTransactions: { path: "GET /api/v1/inventory/transactions", convert: convert.transactions, pick: (d) => d.matSums },
  getTransactionsByDate: { path: "GET /api/v1/inventory/transactions", convert: convert.transactions, pick: (d) => d.matSums },
  getInventories: { path: "GET /api/v1/inventory/inventories", convert: convert.inventories, pick: (d) => d.stkSums },
  getSettlements: { path: "GET /api/v1/inventory/settlements", convert: convert.settlements, pick: (d) => d.settlements },
  getBalance: { path: "GET /api/v1/user/BankBalance", convert: convert.balance, pick: (d) => d },
  getTradeStatus: { path: "GET /api/v1/user/TradeStatus", convert: convert.tradeStatus, pick: (d) => d },
  getMarketStatus: { path: "GET /api/v1/util/MarketTime", convert: convert.marketStatus, pick: (d) => d },
  order: { path: "POST /api/v1/trade/order", convert: convert.placeOrderResponse, pick: (d) => d },
  modifyVolume: { path: "POST /api/v1/trade/modifyVolume", convert: convert.replaceOrderResponse, pick: (d) => d },
  modifyPrice: { path: "POST /api/v1/trade/modifyPrice", convert: convert.replaceOrderResponse, pick: (d) => d },
};
// Calls with an E.SUN answer that the app has no use for
const UNUSED = new Set(["getMachineTime", "getKeyInfo", "exchangeRealtimeToken"]);

describe("conversion matches the official SDK on every captured answer", () => {
  const answered = results.filter((r) => r.ok && typeof r.out === "string" && (r.out as string).startsWith("{") && r.call !== "getCertInfo");
  it("covers every captured call", () => {
    for (const r of answered) expect(r.call in CALLS || UNUSED.has(r.call), r.call).toBe(true);
    expect(answered.filter((r) => r.call in CALLS)).toHaveLength(19);
  });
  for (const [i, r] of answered.entries()) {
    const c = CALLS[r.call];
    if (!c) continue;
    it(`${r.call}(${JSON.stringify(r.args).slice(1, -1).slice(0, 60)}) #${i}`, () => {
      const expected = c.pick(wrapper((JSON.parse(r.out as string) as { data: Record<string, unknown> }).data) as Record<string, unknown>);
      expect(c.convert(responses[c.path]!.json.data)).toEqual(expected);
    });
  }
});

// What the official core 2.2.0 printed for these answers (probed against the fake server), less the memo rename
describe("conversion matches the official SDK on probed edge cases", () => {
  const order = (over: Record<string, string>) => ({
    orderResults: [{ ...(responses["GET /api/v1/trade/orderResult"]!.json.data as { orderResults: Record<string, string>[] }).orderResults[0], ...over }],
  });
  const quantitiesOf = (o: OrderResult) => [o.orgQty, o.matQty, o.celQty, o.orgQtyShare, o.matQtyShare, o.celQtyShare];

  it("counts apCode 3, 4 and 5 in shares and every other apCode in lots", () => {
    for (const ap of ["3", "4", "5"]) expect(quantitiesOf(convert.orderResults(order({ apcode: ap, orgqty: "300", matqty: "100" }), unitOf)[0]!)).toEqual([0.3, 0.1, 0, 300, 100, 0]);
    for (const ap of ["1", "2", "", "X", "01"]) {
      expect(quantitiesOf(convert.orderResults(order({ apcode: ap, orgqty: "300", matqty: "100" }), unitOf)[0]!)).toEqual([300, 100, 0, 300000, 100000, 0]);
    }
    expect(quantitiesOf(convert.orderResults(order({ apcode: "5", stockno: "9999", orgqty: "250", matqty: "0" }), unitOf)[0]!)).toEqual([2.5, 0, 0, 250, 0, 0]);
  });

  it("truncates whole shares toward zero, before multiplying lots", () => {
    const one = (over: Record<string, string>) => convert.orderResults(order(over), unitOf)[0]!;
    expect([one({ orgqty: "2.5" }).orgQty, one({ orgqty: "2.5" }).orgQtyShare]).toEqual([2.5, 2000]);
    expect([one({ orgqty: "-2.7" }).orgQty, one({ orgqty: "-2.7" }).orgQtyShare]).toEqual([-2.7, -2000]);
    expect(Object.is(one({ orgqty: "-0.5" }).orgQtyShare, 0)).toBe(true);
    expect([one({ apcode: "5", orgqty: "300.7" }).orgQty, one({ apcode: "5", orgqty: "300.7" }).orgQtyShare]).toEqual([0.3007, 300]);
    expect([one({ apcode: "5", orgqty: "1.005" }).orgQty, one({ apcode: "5", orgqty: "1.005" }).orgQtyShare]).toEqual([0.001005, 1]);
    expect([one({ apcode: "5", stockno: "9999", orgqty: "1e3" }).orgQty, one({ apcode: "5", stockno: "9999", orgqty: "1e3" }).orgQtyShare]).toEqual([10, 1000]);
  });

  it("does the core's f32 arithmetic, printed as Rust prints an f32", () => {
    const units: Record<string, number> = { "9999": 100, "7777": 3, "6666": 7, "5555": 1 };
    const unitOfProbe = (s: string) => units[s] ?? 1000;
    const odd = (stockno: string, org: string, mat: string, cel: string) =>
      quantitiesOf(convert.orderResults(order({ apcode: "5", stockno, orgqty: org, matqty: mat, celqty: cel }), unitOfProbe)[0]!);
    expect(odd("2884", "1.23456789123", "0.000001", "123456.789")).toEqual([0.0012345678, 1e-9, 123.45679, 1, 0, 123456]);
    expect(odd("2884", "1e-10", "0.1", "0.3")).toEqual([1e-13, 0.000100000005, 0.0003, 0, 0, 0]);
    expect(odd("2884", "300.7", "1.005", "999.9")).toEqual([0.3007, 0.001005, 0.99990004, 300, 1, 999]);
    expect(odd("2884", "12345678.9", "0.30069999999999997", "1.0000000000000002")).toEqual([12345.679, 0.00030070002, 0.001, 12345679, 0, 1]);
    expect(odd("7777", "1", "2", "10")).toEqual([0.33333334, 0.6666667, 3.3333333, 1, 2, 10]);
    expect(odd("6666", "1", "3", "100")).toEqual([0.14285715, 0.42857143, 14.285714, 1, 3, 100]);
    expect(odd("5555", "0.1", "300.7", "0")).toEqual([0.1, 300.7, 0, 0, 300, 0]);

    const lots = convert.orderResults(
      order({ apcode: "1", stockno: "5555", odprice: "123456.789", avgPrice: "1.23456789", orgqty: "16777217", matqty: "1.23456789", celqty: "123456.789" }),
      unitOfProbe,
    )[0]!;
    expect([lots.odPrice, lots.avgPrice, ...quantitiesOf(lots)]).toEqual([123456.79, 1.2345679, 16777216, 1.2345679, 123456.79, 16777216, 1, 123456]);
    expect(quantitiesOf(convert.orderResults(order({ apcode: "1", orgqty: "1.23456789", matqty: "2147483.6", celqty: "0" }), unitOfProbe)[0]!)).toEqual([
      1.2345679, 2147483.5, 0, 1000, 2147483000, 0,
    ]);
    // 2147484 × 1000 wraps around in the core's i32
    expect(() => convert.orderResults(order({ apcode: "1", celqty: "2147484" }), unitOfProbe)).toThrow(ResponseShapeError);

    const history = responses["GET /api/v1/trade/orderResultHistory"]!.json.data as { orderResultHistory: Record<string, string>[] };
    const past = (over: Record<string, string>) => convert.orderResultHistory({ orderResultHistory: [{ ...history.orderResultHistory[0], ...over }] }, unitOfProbe)[0]!;
    const oddPast = past({ etype: "1", stockNo: "7777", odPrice: "123456.789", avgPrice: "1.23456789", orgQty: "1", matQty: "12345678.9", celQty: "2" });
    expect([oddPast.odPrice, oddPast.avgPrice, oddPast.orgQty, oddPast.matQty, oddPast.celQty, oddPast.orgQtyShare, oddPast.matQtyShare, oddPast.celQtyShare]).toEqual([
      123456.79, 1.2345679, 0.33333334, 4115226.2, 0.6666667, 1, 12345679, 2,
    ]);
    const lotPast = past({ etype: "0", odPrice: "0.1", avgPrice: "0.3", orgQty: "1.23456789", matQty: "1", celQty: "2" });
    expect([lotPast.odPrice, lotPast.avgPrice, lotPast.orgQty, lotPast.orgQtyShare, lotPast.celQty, lotPast.celQtyShare]).toEqual([0.1, 0.3, 1.2345679, 1000, 2, 2000]);
  });

  it("rounds decimals straight to f32, as Rust's parser does", () => {
    const price = (p: string) => convert.orderResults(order({ odprice: p }), unitOf)[0]!.odPrice;
    // Exactly halfway between two f32s after rounding to f64: only the full decimal tells which way
    expect(price("1.000000059604644775390625000000001")).toBe(1.0000001);
    expect(price("1.000000059604644775390625")).toBe(1);
    expect(price("1.000000178813934326171875")).toBe(1.0000002);
    expect(price("1.0000001788139343261718749999")).toBe(1.0000001);
    expect(price("3.4028235e38")).toBe(3.4028235e38);
    expect(price("1e-45")).toBe(1e-45);
    expect(price("1e-46")).toBe(0);
    expect(Object.is(price("-1e-46"), -0)).toBe(true);
    // Infinite as f32, which the core prints as null
    expect(() => price("1e39")).toThrow(ResponseShapeError);
    expect(() => price("3.4028236e38")).toThrow(ResponseShapeError);
  });

  it("reads prices as Rust does", () => {
    const price = (p: string) => convert.orderResults(order({ odprice: p }), unitOf)[0]!.odPrice;
    expect([price("1e2"), price("+5"), price(".5"), price("5."), price("30.50")]).toEqual([100, 5, 0.5, 5, 30.5]);
    expect(Object.is(price("-0"), -0)).toBe(true);
    // The core panics on these, or prints null for the non-finite ones
    for (const p of [" 30", "", "30.50 ", "0x10", "1_0", "inf", "NaN", "Infinity", "1e400"]) expect(() => price(p), p).toThrow(ResponseShapeError);
  });

  it("derives apCode for past orders from etype and the time of day", () => {
    const history = responses["GET /api/v1/trade/orderResultHistory"]!.json.data as { orderResultHistory: Record<string, string>[] };
    const ap = (over: Record<string, string>) => convert.orderResultHistory({ orderResultHistory: [{ ...history.orderResultHistory[0], ...over }] }, unitOf)[0]!.apCode;
    const cases: [string, string][] = [
      ["133959999", "5"],
      ["134000000", "3"],
      ["143000000", "3"],
      ["143000999", "3"],
      ["143001000", "5"],
      ["143059", "5"],
      ["093015", "5"],
      ["1430599", "5"],
      ["140000", "3"],
      ["134060", "3"],
      ["135960", "3"],
      ["1 3000", "5"],
      ["13 400", "3"],
    ];
    for (const [t, want] of cases) expect(ap({ ordTime: t }), t).toBe(want);
    for (const t of ["1430", "", "13:40:00", "ab0000", "240000", "136000", "+13400", "13400 ", "13400a", "１３４０００"]) expect(() => ap({ ordTime: t }), t).toThrow(ResponseShapeError);
    for (const e of ["2", "", "00", " 0"]) expect(ap({ etype: e, ordTime: "133000000" }), e).toBe("5");
    expect(ap({ etype: "0", ordTime: "143000" })).toBe("1");
    expect(() => ap({ etype: "0", ordTime: "1" })).toThrow(ResponseShapeError);
    const lots = convert.orderResultHistory({ orderResultHistory: [{ ...history.orderResultHistory[0], etype: "0", orgQty: "2.5", stockNo: "9999" }] }, unitOf)[0]!;
    expect([lots.orgQty, lots.orgQtyShare, lots.matQty, lots.matQtyShare, lots.celable]).toEqual([2.5, 200, 1, 100, "0"]);
  });

  it("takes the optional fields the core defaults", () => {
    const inv = structuredClone(responses["GET /api/v1/inventory/inventories"]!.json.data) as { stksums: Record<string, unknown>[] };
    inv.stksums[0]!.apcode = "5";
    inv.stksums[0]!.apCode = "1";
    expect(convert.inventories(inv)[0]!.apCode).toBe("5");
    const tx = structuredClone(responses["GET /api/v1/inventory/transactions"]!.json.data) as { matsums: { matdats: Record<string, unknown>[] }[] };
    tx.matsums[0]!.matdats[0]!.tTime = "X";
    tx.matsums[0]!.matdats[0]!.ttime = "Y";
    tx.matsums[0]!.matdats[0]!.buySell = "Z";
    expect(convert.transactions(tx)[0]!.matDats[0]).toMatchObject({ tTime: "X", buySell: "B" });
    expect(convert.settlements({ settlements: [{ cDate: "1", cdate: "9", date: "2", price: "3" }] })).toEqual([{ cDate: "9", date: "2", price: "3" }]);
    expect(convert.orderResults({ orderResults: [] }, unitOf)).toEqual([]);
  });

  it("takes whole numbers in the core's integer ranges", () => {
    const status = responses["GET /api/v1/user/TradeStatus"]!.json.data as Record<string, unknown>;
    expect(convert.tradeStatus({ ...status, marginLimit: 2147483647, shortLimit: -2147483648 })).toMatchObject({ marginLimit: 2147483647, shortLimit: -2147483648 });
    for (const v of [2147483648, -2147483649, 1.5, "1", null]) expect(() => convert.tradeStatus({ ...status, tradeLimit: v }), String(v)).toThrow(ResponseShapeError);
    const bal = responses["GET /api/v1/user/BankBalance"]!.json.data as Record<string, unknown>;
    expect(convert.balance({ ...bal, exchangeBalance: -4294967296, updatedAt: 4294967296 })).toMatchObject({ exchangeBalance: -4294967296, updatedAt: 4294967296 });
    for (const v of [100.5, "100", null, 2 ** 64]) expect(() => convert.balance({ ...bal, availableBalance: v }), String(v)).toThrow(ResponseShapeError);
  });
});

describe("malformed answers", () => {
  const base = (path: string) => structuredClone(responses[path]!.json.data) as Record<string, unknown>;
  const orderWith = (over: Record<string, unknown>, drop?: string) => {
    const d = base("GET /api/v1/trade/orderResult") as { orderResults: Record<string, unknown>[] };
    const o = { ...d.orderResults[0], ...over };
    if (drop) delete o[drop];
    return { orderResults: [o] };
  };

  it.each([
    ["no data", () => convert.orderResults(undefined, unitOf)],
    ["null data", () => convert.orderResults(null, unitOf)],
    ["data is a list", () => convert.orderResults([[]], unitOf)],
    ["no list", () => convert.orderResults({}, unitOf)],
    ["null list", () => convert.orderResults({ orderResults: null }, unitOf)],
    ["a number for a string", () => convert.orderResults(orderWith({ ordno: 1 }), unitOf)],
    ["a number for a price string", () => convert.orderResults(orderWith({ odprice: 30.5 }), unitOf)],
    ["null memo", () => convert.orderResults(orderWith({ memo: null }), unitOf)],
    ["no memo", () => convert.orderResults(orderWith({}, "memo"), unitOf)],
    ["no errmsg", () => convert.orderResults(orderWith({}, "errmsg"), unitOf)],
    ["empty avgPrice", () => convert.orderResults(orderWith({ avgPrice: "" }), unitOf)],
    ["an entry that isn't an object", () => convert.orderResults({ orderResults: ["x"] }, unitOf)],
    ["no lot size", () => convert.orderResults(orderWith({ apcode: "5" }), () => 0)],
    ["a negative lot size", () => convert.orderResults(orderWith({}), () => -5)],
    ["shares beyond i32", () => convert.orderResults(orderWith({ orgqty: "1e30" }), unitOf)],
    ["history without market", () => convert.orderResultHistory({ orderResultHistory: [{ ...(base("GET /api/v1/trade/orderResultHistory").orderResultHistory as object[])[0], market: undefined }] }, unitOf)],
    ["transactions without matdats", () => convert.transactions({ matsums: [{ ...(base("GET /api/v1/inventory/transactions").matsums as object[])[0], matdats: undefined }] })],
    ["a fill without memo", () => convert.transactions({ matsums: [{ ...(base("GET /api/v1/inventory/transactions").matsums as object[])[0], matdats: [{ bs: "B" }] }] })],
    [
      "a null optional tTime",
      () => {
        const tx = base("GET /api/v1/inventory/transactions") as { matsums: { matdats: Record<string, unknown>[] }[] };
        tx.matsums[0]!.matdats[0]!.tTime = null;
        return convert.transactions(tx);
      },
    ],
    ["inventories with a numeric apcode", () => convert.inventories({ stksums: [{ ...(base("GET /api/v1/inventory/inventories").stksums as object[])[0], apcode: 1 }] })],
    ["a stock lot with null", () => convert.inventories({ stksums: [{ ...(base("GET /api/v1/inventory/inventories").stksums as object[])[0], stkdats: [null] }] })],
    ["balance without updatedAt", () => convert.balance({ ...base("GET /api/v1/user/BankBalance"), updatedAt: undefined })],
    ["isLatestData as a string", () => convert.balance({ ...base("GET /api/v1/user/BankBalance"), isLatestData: "true" })],
    ["isTradingDay as a number", () => convert.marketStatus({ ...base("GET /api/v1/util/MarketTime"), isTradingDay: 1 })],
    ["settlements with cDate only", () => convert.settlements({ settlements: [{ cDate: "1", date: "2", price: "3" }] })],
    ["a numeric dayTradeCode", () => convert.tradeStatus({ ...base("GET /api/v1/user/TradeStatus"), dayTradeCode: 1 })],
  ])("%s throws ResponseShapeError", (_name, run) => {
    expect(run).toThrow(ResponseShapeError);
  });

  it("marks a malformed order answer as possibly sent", () => {
    const order = base("POST /api/v1/trade/order");
    for (const bad of [{ ...order, workDate: undefined }, { ...order, retcode: 0 }, null, "x"]) {
      expect(() => convert.placeOrderResponse(bad)).toThrow(expect.objectContaining({ code: "A00004", maybeSent: true }));
    }
    expect(() => convert.replaceOrderResponse({ ...base("POST /api/v1/trade/modifyVolume"), ordTime: undefined })).toThrow(expect.objectContaining({ maybeSent: true }));
    // E.SUN's other spellings are ignored, as the core ignores them
    expect(convert.placeOrderResponse({ ...order, ordNo: "Z" }).ordNo).toBe("A0001");
  });

  it("isn't an A00004 for anything that reads well", () => {
    expect(() => convert.orderResults(orderWith({ extra: 1 }), unitOf)).not.toThrow();
  });
});

describe("stream messages (convertWsObject)", () => {
  for (const [i, c] of wsCases.entries()) {
    it(`case ${i}: ${c.result.ok ? "converts" : `throws (${c.result.err ?? "core panics"})`}`, () => {
      if (c.result.ok) expect(convert.wsMessage(c.input)).toEqual(JSON.parse(c.result.out!));
      else expect(() => convert.wsMessage(c.input)).toThrow(ResponseShapeError);
    });
  }

  const ackValue = JSON.parse((JSON.parse(wsCases[0]!.input) as { data: { $value: string } }).data.$value) as Record<string, string>;
  const matValue = JSON.parse((JSON.parse(wsCases[1]!.input) as { data: { $value: string } }).data.$value) as Record<string, string>;
  const frame = (value: unknown, data: Record<string, unknown> = {}) => JSON.stringify({ data: { $type: "x", $value: typeof value === "string" ? value : JSON.stringify(value), ...data } });

  it("moves a pre-order's number to preOrdNo", () => {
    expect(convert.wsMessage(frame({ ...ackValue, OrdType: "1" }))).toMatchObject({ ordStatus: "1", ordNo: "", preOrdNo: "A0001" });
    expect(convert.wsMessage(frame({ ...ackValue, OrdType: "1", OrdNo: "" }))).toMatchObject({ ordNo: "", preOrdNo: "" });
  });

  it("reads the nulls E.SUN sends for an empty error text, error code and time in force", () => {
    expect(convert.wsMessage(frame({ ...ackValue, ErrMsg: null, ErrCode: null, BsFlag: null }))).toMatchObject({ kind: "ACK", errMsg: "", errCode: "", bsFlag: "" });
  });

  it("ignores extra fields and surrounding whitespace", () => {
    expect(convert.wsMessage(frame({ ...ackValue, Extra: 1 })).kind).toBe("ACK");
    expect(convert.wsMessage(frame(` ${JSON.stringify(matValue)} `, { extra: 1 })).kind).toBe("MAT");
  });

  it.each([
    ["no ACK or MAT anywhere", frame({ ...ackValue, Kind: "FOO" }), "W00001"],
    ["lower-case kind", frame({ ...matValue, Kind: "ack" }), "W00001"],
    ["a number field", frame({ ...ackValue, OrgQty: 2 }), "A00004"],
    ["a null field", frame({ ...ackValue, OrdNo: null }), "A00004"],
    ["no ErrMsg", frame({ ...ackValue, ErrMsg: undefined }), "A00004"],
    ["no $type", JSON.stringify({ data: { $value: JSON.stringify(matValue) } }), "A00004"],
    ["a numeric $type", frame(matValue, { $type: 1 }), "A00004"],
    ["$value as an object", JSON.stringify({ data: { $type: "x", $value: matValue } }), "A00004"],
    ["a three-element data", JSON.stringify({ data: ["T", JSON.stringify(matValue), "x"] }), "A00004"],
    ["a one-element data", JSON.stringify({ data: ["T"] }), "A00004"],
    ["null data", JSON.stringify({ data: null }), "A00004"],
    ["no data", JSON.stringify({ Data: { $type: "x", $value: JSON.stringify(matValue) } }), "A00004"],
    ["trailing text in $value", frame(`${JSON.stringify(matValue)} trailing`), "A00004"],
    ["ACK in a MAT message", frame({ ...matValue, MatPrice: "ACK" }), "A00004"],
    ["MAT kind with ACK fields", frame({ ...ackValue, Kind: "MAT" }), "A00004"],
    ["a kind the stream doesn't know", frame({ ...ackValue, Kind: "FOO", ErrMsg: "ACK" }), "A00004"],
    ["not JSON", "not json", "A00004"],
  ])("%s throws", (_name, input, code) => {
    expect(() => convert.wsMessage(input)).toThrow(expect.objectContaining({ name: "ResponseShapeError", code }));
  });
});

describe("transactionsQuery", () => {
  const at = (iso: string) => Date.parse(iso);

  it("uses Taiwan's date, which is a day ahead of UTC's before 08:00 Taiwan time", () => {
    expect(convert.transactionsQuery("0d", at("2026-12-20T15:59:59.999Z"))).toBe("queryType=0&queryStarted=2026-12-20&queryEnded=2026-12-20");
    expect(convert.transactionsQuery("0d", at("2026-12-20T16:00:00Z"))).toBe("queryType=0&queryStarted=2026-12-21&queryEnded=2026-12-21");
    expect(convert.transactionsQuery("0d", at("2026-12-21T15:59:00Z"))).toBe("queryType=0&queryStarted=2026-12-21&queryEnded=2026-12-21");
  });

  it("asks for whole months up to today, where the SDK stops the day before", () => {
    // The time of the SDK's captured requests: 2026-12-21 14:09 UTC (22:09 in Taiwan), where both calendars agree
    const now = at("2026-12-21T14:09:16Z");
    expect(convert.transactionsQuery("1m", now)).toBe("queryType=0&queryStarted=2026-11-21&queryEnded=2026-12-21");
    expect(convert.transactionsQuery("3m", now)).toBe("queryType=0&queryStarted=2026-09-21&queryEnded=2026-12-21");
    expect(convert.transactionsQuery("3d", now)).toBe("queryType=2");
    expect(convert.transactionsQuery("0D" as "0d", now)).toBe("queryType=0&queryStarted=2026-12-21&queryEnded=2026-12-21");
  });

  it("matches the captured requests' query strings, but for the last day of whole months", () => {
    const captured = read("test/fixtures/esun/requests.jsonl")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { t: string; url: string; path: string })
      .filter((r) => r.path.endsWith("/inventory/transactions"));
    const ranges = results.filter((r) => r.call === "getTransactions").map((r) => r.args[0] as "0d");
    expect(captured.slice(0, 4).map((r, i) => convert.transactionsQuery(ranges[i]!, Date.parse(r.t)))).toEqual(
      captured.slice(0, 4).map((r, i) => {
        const query = r.url.split("?")[1]!;
        return ranges[i]!.endsWith("m") ? query.replace(/queryEnded=.*/, "queryEnded=2026-12-21") : query;
      }),
    );
  });

  it("clamps to the end of a shorter month, as chrono's checked_sub_months does", () => {
    expect(convert.transactionsQuery("1m", at("2026-03-31T04:00:00Z"))).toBe("queryType=0&queryStarted=2026-02-28&queryEnded=2026-03-31");
    expect(convert.transactionsQuery("1m", at("2028-03-31T04:00:00Z"))).toBe("queryType=0&queryStarted=2028-02-29&queryEnded=2028-03-31");
    expect(convert.transactionsQuery("3m", at("2026-05-31T04:00:00Z"))).toBe("queryType=0&queryStarted=2026-02-28&queryEnded=2026-05-31");
    expect(convert.transactionsQuery("1m", at("2026-01-01T04:00:00Z"))).toBe("queryType=0&queryStarted=2025-12-01&queryEnded=2026-01-01");
    // 00:30 on 1 March in Taiwan is still 28 February in UTC; the SDK would ask from 28 January
    expect(convert.transactionsQuery("1m", at("2026-02-28T16:30:00Z"))).toBe("queryType=0&queryStarted=2026-02-01&queryEnded=2026-03-01");
  });

  it("refuses other ranges", () => {
    expect(() => convert.transactionsQuery("1y" as "0d", 0)).toThrow(expect.objectContaining({ code: "A00005" }));
  });
});
