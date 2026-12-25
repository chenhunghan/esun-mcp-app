import { describe, expect, it } from "vitest";
import { describeOrder, notional, OrderRuleError, tickCents, toOrderObject, type OrderRequest } from "../src/esun/rules.js";

const base: OrderRequest = {
  symbol: "2884",
  side: "buy",
  shares: 2000,
  price: 25,
  session: "regular",
  timeInForce: "ROD",
  trade: "cash",
};

describe("toOrderObject", () => {
  it("sends lots, not shares, in the regular session", () => {
    expect(toOrderObject(base, 1000)).toEqual({
      stockNo: "2884",
      buySell: "B",
      price: "25",
      quantity: "2",
      apCode: "1",
      priceFlag: "0",
      bsFlag: "R",
      trade: "0",
    });
  });

  it("sends lots in the after-hours fixed-price session too", () => {
    expect(toOrderObject({ ...base, price: undefined, session: "after_hours" }, 1000)).toMatchObject({ quantity: "2", apCode: "2", priceFlag: "0", price: "" });
  });

  it("takes a price in every session but that one, which trades at the day's closing price", () => {
    expect(() => toOrderObject({ ...base, session: "after_hours" }, 1000)).toThrow(/closing price.*leave the price out/);
    expect(() => toOrderObject({ ...base, price: undefined }, 1000)).toThrow(/limit price above 0/);
  });

  it("sends shares in odd-lot sessions", () => {
    const o = toOrderObject({ ...base, shares: 350, session: "intraday_odd" }, 1000);
    expect(o).toMatchObject({ quantity: "350", apCode: "5" });
    expect(toOrderObject({ ...base, shares: 1, session: "after_hours_odd" }, 1000)).toMatchObject({ quantity: "1", apCode: "3" });
  });

  it("refuses shares that aren't whole lots in lot sessions", () => {
    expect(() => toOrderObject({ ...base, shares: 1500 }, 1000)).toThrow(/whole number of lots/);
  });

  it("refuses whole lots in odd-lot sessions", () => {
    expect(() => toOrderObject({ ...base, shares: 1000, session: "intraday_odd" }, 1000)).toThrow(OrderRuleError);
  });

  it("caps one order at 499 lots", () => {
    expect(() => toOrderObject({ ...base, shares: 500_000 }, 1000)).toThrow(/499 lots/);
    expect(toOrderObject({ ...base, shares: 499_000 }, 1000).quantity).toBe("499");
  });

  it("follows the stock's own lot size", () => {
    expect(toOrderObject({ ...base, shares: 200 }, 100).quantity).toBe("2");
  });

  it("checks emerging-board quantities", () => {
    expect(toOrderObject({ ...base, session: "emerging", shares: 999 }, 1000).quantity).toBe("999");
    expect(() => toOrderObject({ ...base, session: "emerging", shares: 1500 }, 1000)).toThrow(OrderRuleError);
  });

  it("checks the tick size", () => {
    expect(() => toOrderObject({ ...base, price: 25.01 }, 1000)).toThrow(/tick/);
    expect(toOrderObject({ ...base, price: 25.05 }, 1000).price).toBe("25.05");
    expect(() => toOrderObject({ ...base, symbol: "2330", price: 1001 }, 1000)).toThrow(/tick/);
    expect(toOrderObject({ ...base, symbol: "2330", price: 1005 }, 1000).price).toBe("1005");
    // ETFs: 0.01 below 50
    expect(toOrderObject({ ...base, symbol: "0050", price: 45.67 }, 1000).price).toBe("45.67");
  });

  it("refuses prices with more than two decimals, zero and NaN", () => {
    expect(() => toOrderObject({ ...base, price: 9.001 }, 1000)).toThrow(/decimals/);
    expect(() => toOrderObject({ ...base, price: 0 }, 1000)).toThrow(OrderRuleError);
    expect(() => toOrderObject({ ...base, price: Number.NaN }, 1000)).toThrow(OrderRuleError);
  });

  it("refuses fractional or negative shares", () => {
    expect(() => toOrderObject({ ...base, shares: 1000.5 }, 1000)).toThrow(OrderRuleError);
    expect(() => toOrderObject({ ...base, shares: -1000 }, 1000)).toThrow(OrderRuleError);
  });

  it("allows IOC and FOK only in the regular session", () => {
    expect(toOrderObject({ ...base, timeInForce: "IOC" }, 1000).bsFlag).toBe("I");
    expect(() => toOrderObject({ ...base, session: "intraday_odd", shares: 10, timeInForce: "FOK" }, 1000)).toThrow(OrderRuleError);
  });

  it("refuses codes that aren't Taiwan stock codes", () => {
    expect(() => toOrderObject({ ...base, symbol: "AAPL!" }, 1000)).toThrow(OrderRuleError);
    expect(() => toOrderObject({ ...base, symbol: "12" }, 1000)).toThrow(OrderRuleError);
  });
});

describe("tickCents", () => {
  it("follows the TWSE ladder", () => {
    expect([9.99, 10, 49.95, 50, 99.9, 100, 499.5, 500, 999, 1000].map((p) => tickCents(p, "2330"))).toEqual([1, 5, 5, 10, 10, 50, 50, 100, 100, 500]);
  });

  it("gives ETFs, ETNs and REITs their finer steps, but not other certificates", () => {
    for (const symbol of ["0050", "00632R", "020011", "02001L", "01002T"]) expect([10.01, 49.99, 50, 178.5].map((p) => tickCents(p, symbol)), symbol).toEqual([1, 1, 5, 5]);
    for (const symbol of ["01001P", "01001S", "0100", "2002"]) expect([9.99, 10, 50].map((p) => tickCents(p, symbol)), symbol).toEqual([1, 5, 10]);
  });
});

describe("describeOrder", () => {
  it("states shares, lots and the total", () => {
    expect(describeOrder(base, 1000)).toBe("Buy 2,000 shares (2 lots) of 2884 at 25.00 TWD, ROD, cash, regular session (about 50,000 TWD)");
    expect(notional({ shares: 350, price: 101.5 })).toBe(35525);
  });

  it("states the most an order without a price can come to", () => {
    expect(describeOrder({ ...base, price: undefined, session: "after_hours" }, 1000, 30.45)).toBe(
      "Buy 2,000 shares (2 lots) of 2884 at the day's closing price, at most 30.45 TWD, ROD, cash, after hours session (at most 60,900 TWD)",
    );
  });
});

import { cancelQuantity, openShares, priceChangeBooking, toOrderRef } from "../src/esun/rules.js";
import type { OrderResult } from "../src/esun/types.js";

// An intraday odd-lot order as E.SUN reports it: 1005 shares is 1.005 lots, which × 1000 is 1004.999… in floating point
const placed: OrderResult = {
  workDate: "20261221",
  ordDate: "20261221",
  ordTime: "090001000",
  ordStatus: "2",
  ordNo: "A0001",
  preOrdNo: "",
  stockNo: "2884",
  buySell: "B",
  apCode: "5",
  priceFlag: "0",
  trade: "0",
  odPrice: 25,
  orgQty: 1.005,
  matQty: 0,
  celQty: 0,
  orgQtyShare: 1005,
  matQtyShare: 0,
  celQtyShare: 0,
  celable: "1",
  errCode: "",
  errMsg: "",
  avgPrice: 0,
  bsFlag: "R",
  userDef: "",
};

describe("changing and cancelling placed orders", () => {
  it("sends odd-lot quantities back in whole shares, not floor(lots × unit)", () => {
    expect(Math.floor(placed.orgQty * 1000)).toBe(1004);
    expect(toOrderRef(placed).orgQty).toBe("1005");
    expect(toOrderRef({ ...placed, orgQty: 0.35, orgQtyShare: 350 }).orgQty).toBe("350");
  });

  it("sends lot-session quantities back as E.SUN gave them", () => {
    expect(toOrderRef({ ...placed, apCode: "1", orgQty: 2, orgQtyShare: 2000 }).orgQty).toBe("2");
    expect(() => toOrderRef({ ...placed, apCode: "1", orgQty: 2.5, orgQtyShare: 2000 })).toThrow(OrderRuleError);
  });

  it("carries exactly what the modify plaintexts need, with the price written as the SDK writes it", () => {
    expect(toOrderRef({ ...placed, apCode: "1", odPrice: 31, orgQty: 2, orgQtyShare: 2000 })).toEqual({
      workDate: "20261221",
      ordStatus: "2",
      apCode: "1",
      trade: "0",
      buySell: "B",
      stockNo: "2884",
      orgQty: "2",
      priceFlag: "0",
      odPrice: "31",
      bsFlag: "R",
      ordNo: "A0001",
    });
    expect(toOrderRef({ ...placed, odPrice: 30.5 }).odPrice).toBe("30.5");
  });

  it("counts open shares", () => {
    expect(openShares({ orgQtyShare: 3000, matQtyShare: 1000, celQtyShare: 1000 })).toBe(1000);
    expect(openShares({ orgQtyShare: 350, matQtyShare: 100, celQtyShare: 0 })).toBe(250);
    expect(openShares({ orgQtyShare: 350, matQtyShare: 100, celQtyShare: 300 })).toBe(0);
  });

  it("converts shares to cancel into E.SUN's unit; 'all' is E.SUN's 0", () => {
    expect(cancelQuantity({ apCode: "1" }, 2000, 1000)).toBe(2);
    expect(cancelQuantity({ apCode: "5" }, 120, 1000)).toBe(120);
    expect(cancelQuantity({ apCode: "1" }, "all", 1000)).toBe(0);
    expect(() => cancelQuantity({ apCode: "1" }, 1500, 1000)).toThrow(OrderRuleError);
    expect(() => cancelQuantity({ apCode: "5" }, 0, 1000)).toThrow(OrderRuleError);
  });
});

describe("what counts against the owner's limits", () => {
  it("is every started TWD, and no more than that", () => {
    expect([[100, 1.1], [1, 40.45], [9, 40.05], [499_000, 27.85]].map(([shares, price]) => notional({ shares: shares!, price: price! }))).toEqual([110, 41, 361, 13_897_150]);
    const small = { orgQtyShare: 9, matQtyShare: 0, celQtyShare: 0, odPrice: 40, avgPrice: 0 };
    expect(priceChangeBooking(small, 40.05)).toEqual({ amountTwd: 1, orderValueTwd: 361 });
    expect(priceChangeBooking(small, 40)).toEqual({ amountTwd: 0, orderValueTwd: 0 });
    // 1 share at 40 and 2 at 41 cost 122: the average has more decimals than a price
    expect(priceChangeBooking({ ...small, matQtyShare: 3, avgPrice: 122 / 3 }, 41)).toEqual({ amountTwd: 6, orderValueTwd: 368 });
  });
});
