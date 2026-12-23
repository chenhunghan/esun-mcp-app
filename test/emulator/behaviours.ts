/**
 * Everything the emulator claims about E.SUN's server, and how we know it:
 *
 * - observed: seen from the real system (the simulation, 2026-12-22 on)
 * - sdk: E.SUN's SDK 2.2.0 needs it or sends it
 * - documented: in E.SUN's API docs
 * - assumed: our guess, to be replaced by an observation
 *
 * A test fails when a code E.SUN documents is missing here, or when the
 * emulator never produces a code listed here.
 */
export type Evidence = "observed" | "sdk" | "documented" | "assumed";

export interface ServerError {
  message: string;
  /** E.SUN's docs list every code; what triggers it and its HTTP status often aren't documented */
  trigger: string;
  triggerFrom: Evidence;
  status: number;
  statusFrom: Evidence;
}

const err = (message: string, trigger: string, triggerFrom: Evidence, status = 400, statusFrom: Evidence = "assumed"): ServerError => ({ message, trigger, triggerFrom, status, statusFrom });

export const SERVER_ERRORS = {
  AG00000: err("Parameter error", "an order field outside its allowed values: an unknown enum value, a quantity over the limit or not a number, a limit order without a price, another with one", "observed", 400, "observed"),
  AG00001: err("Cert error", "the order's signature doesn't verify, or its certificate expired or was replaced", "observed", 400, "observed"),
  AG00003: err("OrdNo error", "a change or cancel names an order that doesn't exist, or has wrong fields", "observed", 400, "observed"),
  AG00004: err("The trading system is temporarily suspended", "the trading system is down", "documented"),
  AG00005: err("This order cannot be deleted", "a cancel of an order whose celable is 2", "observed", 400, "observed"),
  AG00006: err("Reservation order cannot be changed", "a price change or partial cancel of a pre-order, even a cancelled one", "observed", 400, "observed"),
  AGA0000: err("login error", "wrong login password", "documented"),
  AGA0001: err("Missing Header", "a signed request lacks a header; the simulation answers AWA0001 instead", "documented"),
  AGA0002: err("Invalid IP", "the caller's address isn't on the key's allowlist", "documented"),
  AGA0003: err("Invalid Signature", "the request signature doesn't match the key's secret", "observed", 400, "observed"),
  AGA0004: err("Invalid Nonce", "a nonce is used twice", "observed", 400, "observed"),
  AGA0005: err("Invalid Timestamp", "the timestamp is too far from E.SUN's clock; the simulation answers AWA0005 instead", "documented"),
  AGA0006: err("No Such Key", "unknown API key", "observed", 400, "observed"),
  AGA0007: err("Key Is Invalid", "the API key was deleted", "documented"),
  AGA0008: err("Invalid Scope", "an account-only key trades, or a trade-only key reads the account", "documented"),
  AGA0009: err("Not Allowed to Use", "the account may not use the API", "assumed"),
  AGA0010: err("Not Allowed To Login", "the key application isn't finished, or the account is suspended", "documented"),
  AGA0011: err("Not Allowed Account Type", "not an E.SUN account that may use the API", "documented"),
  AGA0012: err("Key And Login Account Error", "the key belongs to another account than the one logging in", "documented"),
  AGR0000: err("Exceed Login Rate Limit", "more than 10 logins in a minute", "documented", 429),
  AGR0001: err("Exceed User Daily Order Rate Limit 2000", "more than 2000 orders in a day", "documented", 429),
  AGR0002: err("Exceed User Second Order Rate Limit", "more than 20 orders in a second", "documented", 429),
  AGR0003: err("Exceed Transaction Rate Limit", "more than 12 holdings or 12 fills reads in a minute, or a second balance read within 3 minutes", "assumed", 429),
  AGR0004: err("Exceed Login Daily Rate Limit 300", "more than 300 logins in a day", "documented", 429),
  AGR0005: err("Exceed OrderResult Rate Limit", "more than 12 order reads in a minute", "documented", 429),
  AGR0006: err("Exceed Settlement Query Rate Limit", "more than 3 settlement reads in a minute", "documented", 429),
  AWA0001: err("Missing Header", "a signed request lacks key, signature, timestamp, nonce, vendor or sdk_version; platform and sdk_type may be missing", "observed", 401, "observed"),
  AWA0004: err("Invalid Nonce", "a nonce of 64 characters; one of 1 is accepted", "observed", 401, "observed"),
  AWA0005: err("Invalid Timestamp", "a timestamp that isn't Unix seconds, or is too far from E.SUN's clock", "observed", 401, "observed"),
  AW00000: err("Parameter error", "a date that isn't one, or an unknown market or query type", "observed", 400, "observed"),
  AW00001: err("Parameter error", "an order text without the login's account number, or with another", "observed", 400, "observed"),
  AW00002: err("Parameter error", "fills asked for more than 180 days, or backwards", "observed", 400, "observed"),
  AW00003: err("Parameter error", "order history asked for more than 180 days, or backwards", "observed", 400, "observed"),
  LOT0513: err("價格檔數錯誤", "a price off the stock's price ladder; the simulation never checks, in or outside trading hours", "documented"),
} satisfies Record<string, ServerError>;

export type ServerErrorCode = keyof typeof SERVER_ERRORS;

/**
 * Refusals from the system behind the API. E.SUN's docs don't list them. All
 * were observed, except the digits of "session closed": a placeholder, since
 * the run that met it didn't keep them.
 */
export const BUSINESS_ERRORS = {
  "session closed": { answer: { code: "990001", message: "非該盤別盤中或預約時間，停止收單" } },
  "unknown stock": { answer: { code: "501002", message: "股票代號錯誤" } },
  "no quantity": { answer: { code: "501008", message: "委託數量錯誤" } },
} as const;

export type BusinessError = keyof typeof BUSINESS_ERRORS;

/** Raised by the SDK or our client before or after a request, so a server never sends them */
export const CLIENT_CODES = /^(C0000\d|A0000\d|O000\d\d|W00001)$/;

export interface Behaviour {
  what: string;
  from: Evidence;
}

/** What the emulator does besides refusing */
export const BEHAVIOURS: Record<string, Behaviour> = {
  "login answer": { what: "data: token (a JWT), ip, nationalID, acct (11 digits), volumeUnitNot1000Mapping", from: "observed" },
  "read answers": { what: "every read's fields and value formats, wrapped in data", from: "observed" },
  "accepted order": { what: "HTTP 200 with retcode 000000 and an empty retmsg; ordno holds a pre-order's number too", from: "observed" },
  "order text": { what: "19 fields joined by _, the account number third, signed as CMS over UTF-16LE", from: "observed" },
  "pre-orders": { what: "an order outside its session's hours has an empty ordno and an 8-character preordno", from: "observed" },
  "pre-order status": { what: "ordstatus 1 is a pre-order, 2 an order in today's session", from: "observed" },
  "order checks": { what: "an order is accepted at any price, on or off the ladder and the day's band, of any price flag, time in force or trade type, and without shares to sell, in and outside trading hours", from: "observed" },
  "sender and time": { what: "the address and the time in an order text aren't checked, nor is text after its 19 fields", from: "observed" },
  "no replay protection": { what: "the same signed bytes sent twice make two orders", from: "observed" },
  "celable": { what: "1 can be cancelled, 2 can't", from: "observed" },
  "no error": { what: "errcode is 00000000 on a good order", from: "observed" },
  "price of a priceflag": { what: "odprice is 0.0 when priceflag isn't 0", from: "observed" },
  "fills": { what: "most orders in today's session fill whole at once at their own price, IOC and FOK too, and some stand; E.SUN's docs say none fill. Which ones stand follows no pattern we can see", from: "observed" },
  "fills without a limit price": { what: "an order whose priceflag isn't 0 fills at price 0.0", from: "observed" },
  "units": { what: "in regular orders orgqty, matqty and celqty count lots, but a fill message's MatQty counts shares", from: "observed" },
  "emerging board": { what: "a listed stock ordered on the emerging board (session 4) in its hours reads orgqty 0 and celable 2, filled or not", from: "observed" },
  "market field": { what: "T for a pre-order, 3 for an emerging-board one, and empty for an order in today's session", from: "observed" },
  "day-trade sell": { what: "trade A reads back as 0 in today's session, and as A on a pre-order", from: "observed" },
  "no memo": { what: "the simulation doesn't keep an order's memo", from: "observed" },
  "open read": { what: "machineTime answers anyone: no key, signature, clock, nonce or token is checked", from: "observed" },
  "login without a key": { what: "the simulation takes it", from: "observed" },
  "not JSON": { what: "HTTP 200 without JSON for a known path asked with another method, and for an order body that isn't {plaintext, signature}", from: "observed" },
  "unknown path": { what: "HTTP 404 without JSON", from: "observed" },
  "machineTime": { what: "Taiwan time without a zone, yyyy-MM-dd HH:mm:ss.fff", from: "observed" },
  "stream greeting": { what: "one frame after connecting, messageType 2, with a 36-character connection id", from: "observed" },
  "stream orders": { what: "messageType 0: an ACK for each accepted order (Act O) and full cancel (Act C), a MAT for each fill", from: "observed" },
  "stream cancels": { what: "PriceFlag is 0 in the cancel message of a limit-up order in today's session, though the order's own was 3; a pre-order's keeps its flag", from: "observed" },
  "stream order": { what: "a fill's MAT can come before the order's ACK, which this emulator never does", from: "observed" },
  "stream nulls": { what: "ErrMsg is null for a pre-order, and BsFlag for an emerging-board order", from: "observed" },
  "stream changes": { what: "an ACK for a price change (Act P) and a partial cancel (Act C)", from: "assumed" },
  "fills read": { what: "one row for each stock, side and trade type with its fills inside; quantities count shares, and a fill's orderNo has 14 characters, not the order's own 5", from: "observed" },
  "a fill's orderNo": { what: "how its 14 characters come from the order", from: "assumed" },
  "holdings read": { what: "shares bought today are in qtyBm and costQty, those ordered in qtyB (0 on the emerging board), and qtyL is one digit, even the day after 1000 shares were bought; odd lots have a row of their own, values and profit are one digit, and names are empty", from: "observed" },
  "settlements read": { what: "one row for each trading day, negative when more was bought than sold", from: "observed" },
  "market-data grant": { what: "provider and payload, not wrapped in data; Fugle answers 201 with token and expiresAt", from: "observed" },
  "rate-limit lockout": { what: "a limit passed stays shut for a minute; the daily ones until the next day", from: "documented" },
  "after the close": { what: "at 14:58 a regular order is a pre-order, an emerging-board one is today's, and the other sessions refuse; at 15:29 every session takes pre-orders", from: "observed" },
  "after-hours sessions at noon": { what: "sessions 2 and 3 take pre-orders before they open", from: "observed" },
  "trading hours": { what: "the exact minutes each session opens and closes, and when all of them take pre-orders again", from: "assumed" },
  "pre-orders the next day": { what: "a pre-order has an ordno and ordstatus 2 in the next session, keeps its preordno, and fills like the others", from: "observed" },
  "pre-orders at the open": { what: "that happens when trading opens, with an ACK on the stream", from: "assumed" },
  "no token": { what: "HTTP 401 with an empty body when the token is missing or made up, before any header is checked", from: "observed" },
  "second login": { what: "an earlier token still works", from: "observed" },
  "expired token": { what: "HTTP 401 without an E.SUN code", from: "assumed" },
  "clock tolerance": { what: "a timestamp 5 seconds off is accepted and one 20 seconds off refused, either way; at 10 seconds two runs disagreed", from: "observed" },
};
