# Status (2026-12-23)

Everything is on `main`. Type check, lint, the tests and the TLA-ts models (`npm run verify`) pass. The probe has run against E.SUN's real simulation system: login, every read, market data and the order stream's connection work.

## Contact with E.SUN so far

E.SUN issues a production key only after it has accepted a simulated order. The key site refuses logins over a VPN: turn the VPN off.

Our own client's orders and cancels work: the survey placed 27 simulated orders signed by our code on 2026-12-22, and E.SUN accepted them. An earlier one was refused with `AW00001: Parameter error`, because the login answer carries the account number (`acct`), which every signed order must name, and the SDK captures we built from didn't have it.

## The first deployed copy

Seen on 2026-12-23, with a simulation key:

- **The Deploy button works:** Cloudflare made the copy, built it and deployed it, and the update workflow is in it. The form had first asked for `UPDATES_OFF` and refused it empty; that field is gone.
- **Muse connected** by itself from the OAuth metadata, looked for `/muse.md` (there was none yet), and read the holdings (none) and a quote for 2330.
- **Muse couldn't tell practice from real money:** only `esun_order_limits` said so. Since then every answer about the account says it in `money`; that hasn't been seen in an assistant yet.
- **E.SUN lets Cloudflare's addresses in** with `0.0.0.0/0` on the simulation key's allowlist.
- **The free plan's CPU limit** was enough for those two calls.

Not seen there yet: an order, the order stream, and anything with a production key.

## The version for your own computer

It runs the same code (`src/local/`, [how it works](how-it-works.md#7-on-your-own-computer)). The built command is tested against the emulator on Node 24.0.0 and the current Node, and every answer is compared with the deployed server's. Still open:

- **Never tried against the real E.SUN,** not the simulation either. First try: `npx -y esun-mcp-app setup` with a simulation key (the last step logs in to E.SUN), then an order in trading hours to see the stream.
- **npm:** 0.0.0 was published by hand on 2026-12-23, packed from `332dac0`. Trusted publishing isn't set up yet, on purpose: npm drops it when nothing is released with it within 2 days. So set it up **right before the first release pull request ([#1](https://github.com/chenhunghan/esun-mcp-app/pull/1)) is merged**, which waits until the owner's first deployment works. On npmjs.com, open the package: *Settings → Trusted publishing*, repository `chenhunghan/esun-mcp-app`, workflow `release-please.yml`. From then on each release publishes itself. If this step is forgotten, only the release's npm job fails. Set it up and run that job again.
- **MCP registry:** after npm, the job `registry` sends `server.json` to the official MCP registry, which other lists copy. It needs no setup and no token (GitHub's own sign-in). npm trusts the whole workflow file, so this job could publish there too: it runs only the registry's own tool, pinned by its checksum. The registry checks that `mcpName` in the npm package is the same name. The entry gives no `remotes`: a server's address is each person's own, and an entry with one looks like a hosted server. `glama.json` lets the owner claim the listing on Glama.
- **Private vulnerability reporting** has to be turned on in the repository's settings: `SECURITY.md` points there.
- **Windows and Linux desktops:** CI runs it on Linux. Windows is written for but never tried.
- **A certificate password that's the same as the login password** is refused at setup, since the login password is kept. The owner has to get the certificate with another password then. How E.SUN lets people change it isn't checked.
- **A sleeping computer:** the clock is looked at again within a minute after it wakes. Only tested with a stopped and restarted process.

## Emulator

`test/emulator/` imitates E.SUN's simulation server. It answers with every server error code E.SUN documents and keeps orders, fills, holdings and the stream; E.SUN's own SDK works against it. `test/fixtures/esun/survey.json` holds what the real simulation answered in four runs (codes and shapes, no account data): 2026-12-22 at 14:58, 15:29 and 15:37 Taiwan time, and 2026-12-23 at 12:00, in trading hours. The emulator tests compare every answer, order row and stream message with them, and the field names of holdings, fills and settlements.

What the real runs taught us, beyond E.SUN's docs:

- **No replay protection:** the same signed bytes sent twice made two orders. This is why writes must never be retried.
- **The simulation fills orders,** although E.SUN's docs say it never does. In trading hours 23 of 29 orders filled whole at once, at their own price; the other 6 stood, with no pattern we can see. An order without a limit price fills at 0.0.
- **Prices are never checked,** in or outside trading hours: any price, on or off the ladder or the day's band, was accepted. So the simulation can't show whether our own price checks match production's.
- **Pre-orders** can't be repriced or partly cancelled (`AG00006`). The next day they have an order number as well, keep their pre-order number, and fill like the others. Both numbers find an order here.
- **A fill message counts shares** where the order row counts lots, and can come before the order's own message. Our client only takes the order number from it and reads the orders again, so neither matters to it.
- **After the close,** at 14:58, a regular order becomes a pre-order; odd lots and after-hours sessions are refused with a 6-digit code and a Chinese message. At 15:29 every session takes pre-orders. At noon an after-hours order without a price became a pre-order too; which day it was for wasn't recorded, so the server places these only while their session is open.
- **Clock:** a timestamp 5 seconds off is accepted and one 20 seconds off refused (HTTP 401 `AWA0005`), either way. At 10 seconds the runs disagree.
- **Headers:** a missing `key`, `signature`, `timestamp`, `nonce`, `vendor` or `sdk_version` is HTTP 401 `AWA0001`, not the documented `AGA0001`. No token or a made-up one is HTTP 401 with an empty body. An earlier token still works after a second login.
- **The stream sends `ErrMsg: null` for pre-orders and `BsFlag: null` for emerging-board orders.** Our client dropped those messages until this was fixed.
- **`/util/machineTime` answers anyone,** so the first run's header, clock, nonce and token cases, which used it, showed nothing. The survey now asks `/user/TradeStatus`.

`test/e2e/` runs the whole server, as wrangler bundles it, in Cloudflare's local runtime against the emulator: setup, an app's sign-in, reads, a restart, an order approved with the PIN, one refused with "Don't buy", a fill from the stream, a reconnect, a price change, a cancel, a quote, and replacing and removing the key. It runs with `npm test`, so in CI too. `test/local/` does the same with the command for your own computer.

What's still a guess is marked `assumed` in `behaviours.ts`. The surveys left these open:

- **Price changes and partial cancels in trading hours:** the order meant for them filled first, so E.SUN refused every one (`AG00005`). Another run in trading hours may leave it standing.
- **Whether an order's `ordDate` stays the same overnight:** the reports didn't keep dates. The survey now records whether `orddate` and `workdate` are earlier, today or later, so an evening run with `--keep-one` and one the next day in trading hours will show it.
- **Whether order numbers start over:** order events are told apart by date and number, and the reports keep only a number's pattern.

Never tested on purpose, since they could lock or suspend the account: wrong passwords, other accounts' numbers at login, and going over the rate limits. Whether production behaves the same isn't known either. So how E.SUN answers a wrong password, `AGA0000` as documented or an empty 401 as for a made-up token, is a guess; the server takes both as a refusal and doesn't try that login again by itself.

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
   - Follow the steps: the ini, the E.SUN password, the `.p12` and its password. The last one logs in to E.SUN.
   - Optionally run `claude mcp add --transport http esun-local http://localhost:8787/mcp` and ask about holdings, orders and quotes.

## What the probe tells us (unverified until then)

- **Responses:** the real response values and formats. The converters match the SDK on captured shapes only.
- **Login token:** how long it lasts, and how an expired one is reported. The client logs in again once on 401/403, and every 12 hours.
- **Orders:**
  - Whether production ignores the IP inside the signed order, as the simulation does (login IP versus the Worker's egress).
  - Whether a rejection can also be a non-zero `retcode`; the simulation's were all HTTP 400 with an `error`. A non-zero code is treated as "unconfirmed" for now.
- **Market data:** Fugle's quote volume units, which are inferred. The token exchange works with a simulation key. Quotes come from Fugle's one address with either key, and E.SUN says market data has no simulation environment, so they should be the real market's; nobody has compared one with another source. The trading days come from E.SUN's simulation server with a simulation key; whether they're always the real ones isn't checked.
- **Order stream:** how long E.SUN keeps a connection. A Worker-initiated upgrade works in Cloudflare's local runtime against the emulator; not tried deployed or against E.SUN.

## Decisions still open

- **E.SUN's IP allowlist versus Cloudflare's changing egress IPs.** Options:
  - keep `0.0.0.0/0`, which the setup page asks for. It works for a simulation key. Whether E.SUN takes it for a real-money key isn't known;
  - The two Durable Objects that talk to E.SUN ask to be created in Northeast Asia (`locationHint` in `src/env.ts`), as a preference Cloudflare may not follow. They never move once created: another place needs a new object name. `placement` in `wrangler.jsonc` doesn't apply to Durable Objects. E.SUN's API answered from a home address in Europe and from the deployed copy;
  - build a fixed-IP route: a CONNECT proxy through `cloudflare:sockets` plus `startTls`.

  Decide once a production key has been tried.
- **Production key:** only after the simulation order; then the probe with `--production-reads-only`.
- **Releasing:** release PR [#1](https://github.com/chenhunghan/esun-mcp-app/pull/1) (0.1.0) is open. Merge it only when a deployable version is wanted: deployed copies update from its tags.
- **Updater scripts in TypeScript?** `scripts/update-*.mjs` and `merge-wrangler.mjs` are still JavaScript (copied plumbing). Not decided whether to convert them.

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
  - Tickets need the PIN (or confirmation in chat), and run at most once. The page shows the order first and asks for the PIN on the next one; "Don't buy" ends the ticket.
  - Never retried; lost answers are "unconfirmed".
  - Limit orders only, within the day's limit band when they still trade that day (the answer says when it wasn't checked); budgets, which a price rise books against too; orders off by default.
- OAuth with the PIN, a sealed vault, the Deploy-to-Cloudflare updater and release-please.
- Pages for people who aren't technical: one question each, few words, held to WCAG 2.2 AA and to what password managers need. `test/pages.test.ts` (and `test/own-pages.test.ts` for your own computer) walks every flow, pressing only what's on the page, and checks each page against the rules in `test/support/pages.ts`. `test/browser/` presses the buttons in Chromium, where a second press or Cancel could go wrong.
- `npm run probe` for the first contact with E.SUN.
- Model-checked with TLA-ts (`npm run verify`, in CI): the PIN lockout, confirming a ticket, the order limits, the shared login and a refused one, order events and the cache, under every interleaving of concurrent requests. The first run (2026-12-21) found 11 flaws, all fixed. The second (2026-12-22) covered replacing the key and the order stream and found 10 more, all fixed; the worst sent an order prepared for the simulation to production when the key was replaced in between.

## Known gaps

- **Holdings' share count isn't confirmed:** `esun_holdings` adds today's filled buys and sells and the adjustments to yesterday's balance (`qtyL + qtyBm - qtySm + qtyC`), from [Fugle's field definitions](https://developer.fugle.tw/docs/trading/reference/nodejs/). No doc gives that sum, and the simulation doesn't carry shares over to the next day, so compare it with E.SUN's app on a day with trades. Short positions get no total. Whether the market value and profit count today's trades isn't known either.
- **A fill's order number doesn't match the order's:** `esun_fills` passes on E.SUN's 14-character `orderNo`, while an order's number has 5 characters.
- **Stream:** it doesn't know about holidays. An order that waits through one is looked at that day too, and again at the next open. Trading hours come from memory and aren't checked against TWSE or TPEx. `wakeStream` after an order isn't wrapped in `waitUntil`.
- **Cache generation is global:** dropping the order caches also stops other reads in flight (settlements, market status) from being stored, which can cost a rate-limited read.
- **Probe redaction:** it reports digit counts (`digits(5)`), which hint at the size of amounts.
- **The pages' words about other apps** (which buttons to press in ChatGPT and Claude, the message for Muse) come from their help pages on 2026-12-23. The Muse message and the `/muse.md` it points to haven't been tried: Muse connected before the server had them.
- **Docs:** a developer guide is still to write.
- **Not needed for now:** an in-chat order ticket (MCP Apps).
