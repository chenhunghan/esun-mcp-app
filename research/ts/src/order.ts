// The "plaintext" that is CMS-signed for order / modifyVolume / modifyPrice.
// 19 fields joined with "_":
//  0 "FAJ"  1 "S"  2 ""  3 workDate  4 ordStatus  5 func(N|C|D|P)  6 apCode  7 trade
//  8 buySell  9 stockNo  10 qty  11 celQty  12 priceFlag  13 price  14 newPrice
// 15 bsFlag  16 ordNo  17 time(yyyyMMddHHmmssSSS, host local time)  18 ip (from login)
export type OrderObject = { apCode: string; trade: string; buySell: string; stockNo: string; quantity: string; priceFlag: string; price: string; bsFlag: string };
export type OrderResultObject = { apCode: string; workDate: string; ordStatus: string; trade: string; buySell: string; stockNo: string; orgQty: string; priceFlag: string; odPrice: string; bsFlag: string; ordNo: string; preOrdNo: string };

const join = (f: string[]) => ['FAJ', 'S', '', ...f].join('_');

/** yyyyMMddHHmmssSSS in a fixed UTC offset (the SDK uses the host's local zone; Taiwan = +8). */
export function orderTime(d: Date, offsetMinutes = 480): string {
  const t = new Date(d.getTime() + offsetMinutes * 60000);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${t.getUTCFullYear()}${p(t.getUTCMonth() + 1)}${p(t.getUTCDate())}${p(t.getUTCHours())}${p(t.getUTCMinutes())}${p(t.getUTCSeconds())}${p(t.getUTCMilliseconds(), 3)}`;
}

export function newOrderPlaintext(o: OrderObject, time: string, ip: string): string {
  return join(['0', '0', 'N', o.apCode, o.trade, o.buySell, o.stockNo, o.quantity, '0', o.priceFlag, o.price, '0', o.bsFlag, '0', time, ip]);
}

/** celQty = number of units to cancel; 0 means delete the whole order (func "D"). */
export function modifyVolumePlaintext(o: OrderResultObject, celQty: number, time: string, ip: string): string {
  return join([o.workDate, o.ordStatus, celQty === 0 ? 'D' : 'C', o.apCode, o.trade, o.buySell, o.stockNo, o.orgQty, String(celQty), o.priceFlag, o.odPrice, '0', o.bsFlag, o.ordNo, time, ip]);
}

/** newPrice null keeps odPrice (used with a non-limit newPriceFlag); newPriceFlag null keeps the order's flag. */
export function modifyPricePlaintext(o: OrderResultObject, newPrice: number | null, newPriceFlag: string | null, time: string, ip: string): string {
  return join([o.workDate, o.ordStatus, 'P', o.apCode, o.trade, o.buySell, o.stockNo, o.orgQty, '0', newPriceFlag ?? o.priceFlag, o.odPrice, newPrice == null ? o.odPrice : String(newPrice), o.bsFlag, o.ordNo, time, ip]);
}
