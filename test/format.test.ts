import { describe, expect, it } from "vitest";
import { FakeEsun } from "../src/esun/fake.js";
import type { Holding } from "../src/esun/types.js";
import { holdings } from "../src/format.js";

const [row] = (await new FakeEsun().inventories()).data;
const shown = (changes: Partial<Holding>) => holdings([{ ...row!, qtyL: "1000", ...changes }])[0]!;

describe("shares held", () => {
  it.each([
    ["nothing traded today", {}, 1000],
    ["more bought today", { qtyB: "2000", qtyBm: "1000" }, 2000],
    ["all sold today", { qtyS: "1000", qtySm: "1000" }, 0],
    ["a sell still waiting to fill", { qtyS: "1000", qtySm: "0" }, 1000],
    ["first bought today", { qtyL: "0", qtyBm: "1000" }, 1000],
    ["bought and sold today", { qtyL: "0", qtyBm: "3000", qtySm: "1000" }, 2000],
    ["shares transferred out", { qtyC: "-400" }, 600],
    ["bought on margin", { trade: "3", qtyBm: "1000" }, 2000],
  ])("%s", (_, changes, shares) => {
    expect(shown(changes).shares).toBe(shares);
  });

  it("shows the parts of the total", () => {
    expect(shown({ qtyBm: "3000", qtySm: "2000", qtyC: "-500" })).toMatchObject({ shares: 1500, sharesYesterday: 1000, boughtToday: 3000, soldToday: 2000, adjustment: -500 });
  });

  it("gives no total for a short position, only the parts", () => {
    expect(shown({ trade: "4", qtySm: "1000" })).toMatchObject({ trade: "short", shares: null, sharesYesterday: 1000, soldToday: 1000 });
  });
});
