# Status (2026-12-23)

On the branches `fix/order-account-field`, `feat/esun-emulator` (which contains it) and `fix/tla-ts-key-change-and-stream` (which contains both), not merged. Type check, lint, the tests and the TLA-ts models (`npm run verify`) pass. The probe has run against E.SUN's real simulation system: login, every read, market data and the order stream's connection work.

## Waiting on

E.SUN approved API access on 2026-12-22, and accepted the simulation order (placed with E.SUN's own Node SDK) the same day, so a production key can be created. The key site refuses logins over a VPN: turn the VPN off.

Our own client's orders and cancels work: the survey placed 27 simulated orders signed by our code on 2026-12-22, and E.SUN accepted them. An earlier one was refused with `AW00001: Parameter error`, because the login answer carries the account number (`acct`), which every signed order must name, and the SDK captures we built from didn't have it.

## Emulator

`test/emulator/` imitates E.SUN's simulation server. It answers with every server error code E.SUN documents and keeps orders, fills, holdings and the stream; E.SUN's own SDK works against it. `test/fixtures/esun/survey.json` holds what the real simulation answered in four runs (codes and shapes, no account data): 2026-12-22 at 14:58, 15:29 and 15:37 Taiwan time, and 2026-12-23 at 12:00, in trading hours. The emulator tests compare every answer, order row and stream message with them, and the field names of holdings, fills and settlements.

What the real runs taught us, beyond E.SUN's docs:

- **No replay protection:** the same signed bytes sent twice made two orders. This is why writes must never be retried.
- **The simulation fills orders,** although E.SUN's docs say it never does. In trading hours 23 of 29 orders filled whole at once, at their own price; the other 6 stood, with no pattern we can see. An order without a limit price fills at 0.0.
- **Prices are never checked,** in or outside trading hours: any price, on or off the ladder or the day's band, was accepted. So the simulation can't show whether our own price checks match production's.
- **Pre-orders** can't be repriced or partly cancelled (`AG00006`). The next day they have an order number as well, keep their pre-order number, and fill like the others.
- **A fill message counts shares** where the order row counts lots, and can come before the order's own message. Our client only takes the order number from it and reads the orders again, so neither matters to it.
- **After the close,** at 14:58, a regular order becomes a pre-order; odd lots and after-hours sessions are refused with a 6-digit code and a Chinese message. At 15:29 every session takes pre-orders.
- **Clock:** a timestamp 5 seconds off is accepted and one 20 seconds off refused (HTTP 401 `AWA0005`), either way. At 10 seconds the runs disagree.
- **Headers:** a missing `key`, `signature`, `timestamp`, `nonce`, `vendor` or `sdk_version` is HTTP 401 `AWA0001`, not the documented `AGA0001`. No token or a made-up one is HTTP 401 with an empty body. An earlier token still works after a second login.
- **The stream sends `ErrMsg: null` for pre-orders and `BsFlag: null` for emerging-board orders.** Our client dropped those messages until this was fixed.
- **`/util/machineTime` answers anyone,** so the first run's header, clock, nonce and token cases, which used it, showed nothing. The survey now asks `/user/TradeStatus`.

`test/e2e/` runs the whole server, as wrangler bundles it, in Cloudflare's local runtime against the emulator: setup, an app's sign-in, reads, a restart, an order approved with the PIN, a fill from the stream, a reconnect, a price change, a cancel, a quote, and replacing and removing the key. It runs with `npm test`, so in CI too.

What's still a guess is marked `assumed` in `behaviours.ts`. The surveys left these open:

- **Price changes and partial cancels in trading hours:** the order meant for them filled first, so E.SUN refused every one (`AG00005`). Another run in trading hours may leave it standing.
- **Whether an order's `ordDate` stays the same overnight:** the reports didn't keep dates. The survey now records whether `orddate` and `workdate` are earlier, today or later, so an evening run with `--keep-one` and one the next day in trading hours will show it.
- **Whether order numbers start over:** order events are told apart by date and number, and the reports keep only a number's pattern.

The scheduled run is done (2026-12-23 06:00, no errors). The owner can now remove the passwords (`security delete-generic-password -s esun-survey-login`, and `-s esun-survey-cert`) and the schedule (`launchctl bootout gui/$(id -u)/local.esun-survey`, then delete the plist). The plist names only month and day, so it would run again next year.

Never tested on purpose, since they could lock or suspend the account: wrong passwords, other accounts' numbers at login, and going over the rate limits. Whether production behaves the same isn't known either.

## Running the probe (the owner does this; never paste secrets into chat)

1. Log in to https://esuntradingapi.esunsec.com.tw/keys/ and download:
   - **匯出憑證**: the certificate, `ID_DATE.p12`. It's encrypted with the certificate password chosen when applying.
   - **新增模擬金鑰** → **下載金鑰**: `config.simulation.ini.example`.
   - **模擬 IP 白名單**: add your home IP, or `0.0.0.0/0` for testing.
2. Check the ini has `Environment = SIMULATION`, the simulation `Entry`, `Key` and `Secret`, and your account number after `Account =`.
3. Run the probe with the VPN off (about 4 minutes; it asks for both passwords):
   ```sh
   npm run probe -- --ini <path to the .ini> --p12 <path to the .p12> --stream 120 --order 2884@<a valid price>
   ```
   - `--order` places one simulated buy order (1 lot, limit, ROD) and then cancels it. E.SUN requires one simulation order before it issues a production key, and a simulated order can fill at once in trading hours; then there's nothing left to cancel.
   - Pick a price inside today's limit band on a 0.05 tick for 2884; any price shows whether E.SUN accepts our signatures.
   - The summary and `probe-report.json` hold only field names, types and value patterns, so they can be pasted into the chat.
4. Then try the real server locally:
   - Put `OWNER_PIN=…` in `.dev.vars`, run `npm run dev`, and open http://localhost:8787/setup.
   - Upload the ini and the `.p12`, then click **Test connection**.
   - Optionally run `claude mcp add --transport http esun-local http://localhost:8787/mcp` and ask about holdings, orders and quotes.

## What the probe tells us (unverified until then)

- **Responses:** the real response values and formats. The converters match the SDK on captured shapes only.
- **Login token:** how long it lasts, and how an expired one is reported. The client logs in again once on 401/403, and every 12 hours.
- **Orders:**
  - Whether production ignores the IP inside the signed order, as the simulation does (login IP versus the Worker's egress).
  - Whether a rejection can also be a non-zero `retcode`; the simulation's were all HTTP 400 with an `error`. A non-zero code is treated as "unconfirmed" for now.
- **Market data:** whether the token exchange works with a simulation key (E.SUN says market data has no simulation environment), and Fugle's quote volume units, which are inferred.
- **Order stream:** how long E.SUN keeps a connection. A Worker-initiated upgrade works in Cloudflare's local runtime against the emulator; not tried deployed or against E.SUN.

## Decisions still open

- **E.SUN's IP allowlist versus Cloudflare's changing egress IPs.** Options:
  - keep `0.0.0.0/0`, if E.SUN allows it beyond testing;
  - pin the Worker near Taiwan with `placement` (`gcp:asia-east1`), if E.SUN refuses overseas addresses, as its key site does over a VPN;
  - build a fixed-IP route: a CONNECT proxy through `cloudflare:sockets` plus `startTls`.

  Decide after the probe and a deployed test.
- **Production key:** only after the simulation order; then the probe with `--production-reads-only`.
- **Releasing:** release PR [#1](https://github.com/chenhunghan/esun-mcp-app/pull/1) (0.1.0) is open. Merge it only when a deployable version is wanted: deployed copies update from its tags.
- **Updater scripts in TypeScript?** `scripts/update-*.mjs` and `merge-wrangler.mjs` are still JavaScript (copied plumbing). Not decided whether to convert them.
- **Making the repo public:** remove `research/` first. Tests already use `test/fixtures/` only.

## Done

- MCP server on SDK 2.6.0:
  - **Reads:** holdings, orders, history, fills, settlements, balance, market and trade status.
  - **Order tools:** place, change price, cancel, result.
  - **Market data:** `esun_quote`, `esun_ticker`, `esun_candles` (Fugle, with E.SUN's token).
  - **Extensions:** order events (Events) and the trading skill (Skills).
- E.SUN client in TypeScript:
  - **Signatures:** byte-identical to the SDK on captured traffic.
  - **Conversions:** response conversions verified against the real SDK core, including its f32 number quirks.
  - **Certificates:** the PKCS#12 decoder handles legacy RC2 and 3DES, in about 2 ms.
- `EsunSession` Durable Object: one login shared by every request, within E.SUN's login limits; also the market-data token.
- `EsunStream` Durable Object: E.SUN's order stream, connected only in trading hours while orders are live. A burst of frames triggers a re-read and diff, so streamed and polled events never duplicate.
- Order safety:
  - Tickets need the PIN (or confirmation in chat), and run at most once.
  - Never retried; lost answers are "unconfirmed".
  - Limit orders only, within the limit band; budgets, which a price rise books against too; orders off by default.
- OAuth with the PIN, a setup page, a sealed vault, the Deploy-to-Cloudflare updater and release-please.
- `npm run probe` for the first contact with E.SUN.
- Model-checked with TLA-ts (`npm run verify`, in CI): the PIN lockout, confirming a ticket, the order limits, the shared login, order events and the cache, under every interleaving of concurrent requests. The first run (2026-12-21) found 11 flaws, all fixed. The second (2026-12-22) covered replacing the key and the order stream and found 10 more, all fixed; the worst sent an order prepared for the simulation to production when the key was replaced in between.

## Known gaps

- **Holdings may show 0 shares:** `esun_holdings` takes `shares` from `qtyL`. In the simulation `qtyL` stayed at a single digit while 1000 shares or more were bought the same day (`qtyBm`, `costQty`), so today's purchases are missing from it. Whether production does the same, and which field to use, isn't decided.
- **A fill's order number doesn't match the order's:** `esun_fills` passes on E.SUN's 14-character `orderNo`, while an order's number has 5 characters.
- **Stream:** it doesn't know about holidays (it finds nothing open and sleeps). Trading hours come from memory and aren't checked against TWSE or TPEx. `wakeStream` after an order isn't wrapped in `waitUntil`.
- **Cache generation is global:** dropping the order caches also stops other reads in flight (settlements, market status) from being stored, which can cost a rate-limited read.
- **Probe redaction:** it reports digit counts (`digits(5)`), which hint at the size of amounts.
- **Docs:** the README's Deploy button link and a developer guide are still to write.
- **Not needed for now:** an in-chat order ticket (MCP Apps).
