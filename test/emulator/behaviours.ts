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
  AGA0001: err("Missing Header", "a signed request lacks a header", "documented"),
  AGA0002: err("Invalid IP", "the caller's address isn't on the key's allowlist", "documented"),
  AGA0003: err("Invalid Signature", "the request signature doesn't match the key's secret", "documented"),
  AGA0004: err("Invalid Nonce", "a nonce is used twice", "assumed"),
  AGA0005: err("Invalid Timestamp", "the timestamp is too far from E.SUN's clock", "documented"),
  AGA0006: err("No Such Key", "unknown API key", "documented"),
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
  AWA0001: err("Missing Header", "a login lacks its key header, which the simulation doesn't mind", "assumed"),
  AWA0004: err("Invalid Nonce", "a malformed nonce", "assumed"),
  AWA0005: err("Invalid Timestamp", "a timestamp that isn't Unix seconds", "assumed"),
  AW00000: err("Parameter error", "a date that isn't one, or an unknown market or query type", "observed", 400, "observed"),
  AW00001: err("Parameter error", "an order text without the login's account number, or with another", "observed", 400, "observed"),
  AW00002: err("Parameter error", "fills asked for more than 180 days, or backwards", "observed", 400, "observed"),
  AW00003: err("Parameter error", "order history asked for more than 180 days, or backwards", "observed", 400, "observed"),
  LOT0513: err("價格檔數錯誤", "a price off the stock's price ladder, in trading hours; a pre-order's isn't looked at", "documented"),
} satisfies Record<string, ServerError>;

export type ServerErrorCode = keyof typeof SERVER_ERRORS;

/**
 * Refusals from the system behind the API. E.SUN's docs don't list them. The
 * messages and the 6-digit form were observed; the digits are placeholders
 * until a survey that keeps them has run.
 */
export const BUSINESS_ERRORS = {
  "session closed": { answer: { code: "990001", message: "非該盤別盤中或預約時間，停止收單" } },
  "unknown stock": { answer: { code: "990002", message: "股票代號錯誤" } },
  "no quantity": { answer: { code: "990003", message: "委託數量錯誤" } },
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
  "pre-orders": { what: "an order outside trading hours has an empty ordno and an 8-character preordno", from: "observed" },
  "pre-order status": { what: "ordstatus 1 is a pre-order, 2 an order in today's session", from: "observed" },
  "pre-order checks": { what: "a pre-order is accepted at any price, on or off the ladder and the day's band, of any price flag, time in force or trade type, and without shares to sell", from: "observed" },
  "sender and time": { what: "the address and the time in an order text aren't checked, nor is text after its 19 fields", from: "observed" },
  "no replay protection": { what: "the same signed bytes sent twice make two orders", from: "observed" },
  "celable": { what: "1 can be cancelled, 2 can't", from: "observed" },
  "no error": { what: "errcode is 8 digits on a good order, documented as 00000000", from: "documented" },
  "price of a priceflag": { what: "odprice is 0.0 when priceflag isn't 0", from: "observed" },
  "no fills": { what: "simulated regular orders never fill", from: "documented" },
  "emerging-board fills": { what: "a listed stock ordered on the emerging board (session 4) fills whole at once, and its orgqty reads 0", from: "observed" },
  "no memo": { what: "the simulation doesn't keep an order's memo", from: "observed" },
  "open read": { what: "machineTime answers anyone: no key, signature, clock, nonce or token is checked", from: "observed" },
  "login without a key": { what: "the simulation takes it", from: "observed" },
  "not JSON": { what: "HTTP 200 without JSON for a known path asked with another method, and for an order body that isn't {plaintext, signature}", from: "observed" },
  "unknown path": { what: "HTTP 404 without JSON", from: "observed" },
  "machineTime": { what: "Taiwan time without a zone, yyyy-MM-dd HH:mm:ss.fff", from: "observed" },
  "stream greeting": { what: "one frame after connecting, messageType 2, with a 36-character connection id", from: "observed" },
  "stream orders": { what: "messageType 0: an ACK for each accepted order (Act O) and full cancel (Act C), a MAT for each fill", from: "observed" },
  "stream nulls": { what: "ErrMsg is null for a pre-order, and BsFlag for an emerging-board order", from: "observed" },
  "stream changes": { what: "an ACK for a price change (Act P) and a partial cancel (Act C)", from: "assumed" },
  "market-data grant": { what: "provider and payload, not wrapped in data; Fugle answers 201 with token and expiresAt", from: "observed" },
  "rate-limit lockout": { what: "a limit passed stays shut for a minute; the daily ones until the next day", from: "documented" },
  "after the close": { what: "at 14:58 a regular order is a pre-order, an emerging-board one is today's, and the other sessions refuse", from: "observed" },
  "trading hours": { what: "the exact minutes each session opens and closes, and pre-orders before it opens", from: "assumed" },
  "pre-orders at the open": { what: "a pre-order gets an ordno and ordstatus 2 when trading opens, and keeps its preordno", from: "assumed" },
  "expired token": { what: "HTTP 401 without an E.SUN code", from: "assumed" },
  "clock tolerance": { what: "timestamps up to 5 minutes off are accepted", from: "assumed" },
};
