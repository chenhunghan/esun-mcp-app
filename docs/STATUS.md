# Status (2026-12-21)

On `main` in the private repo. Type check, lint, 384 tests and the TLA-ts models (`npm run verify`) pass, and the deploy dry run is clean. Nothing has talked to the real E.SUN or Fugle yet.

## Waiting on

The owner applied for E.SUN API access on 2026-12-21 (certificate and agreement on the key site). Approval takes 1–3 business days, by email "【玉山證券】交易 API 申請完成通知". The key site refuses logins over a VPN: turn the VPN off.

## When the approval email arrives (the owner does this; never paste secrets into chat)

1. Log in to https://esuntradingapi.esunsec.com.tw/keys/ and download:
   - **匯出憑證**: the certificate, `ID_DATE.p12`. It's encrypted with the certificate password chosen when applying.
   - **新增模擬金鑰** → **下載金鑰**: `config.simulation.ini.example`.
   - **模擬 IP 白名單**: add your home IP, or `0.0.0.0/0` for testing.
2. Check the ini has `Environment = SIMULATION`, the simulation `Entry`, `Key` and `Secret`, and your account number after `Account =`.
3. Run the probe with the VPN off (about 4 minutes; it asks for both passwords):
   ```sh
   npm run probe -- --ini <path to the .ini> --p12 <path to the .p12> --stream 120 --order 2884@<a valid price>
   ```
   - `--order` places one simulated buy order (1 lot, limit, ROD) and then cancels it. Each step asks for `yes` first. E.SUN requires one simulation order before it issues a production key, and simulated orders never fill.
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
  - Whether E.SUN accepts our order signatures, and the IP inside the signed order (login IP versus the Worker's egress).
  - How rejections come back: HTTP error, or a non-zero `retcode`. A non-zero code is treated as "unconfirmed" for now.
- **Market data:** whether the token exchange works with a simulation key (E.SUN says market data has no simulation environment), and Fugle's quote volume units, which are inferred.
- **Order stream:** the frame format, keep-alive behaviour, and whether a Worker-initiated upgrade works.

## Decisions still open

- **E.SUN's IP allowlist versus Cloudflare's changing egress IPs.** Options:
  - keep `0.0.0.0/0`, if E.SUN allows it beyond testing;
  - pin the Worker near Taiwan with `placement` (`gcp:asia-east1`), if E.SUN refuses overseas addresses, as its key site does over a VPN;
  - build a fixed-IP route: a CONNECT proxy through `cloudflare:sockets` plus `startTls`.

  Decide after the probe and a deployed test.
- **Price changes against the limits.** A price change books nothing, so raising a buy order's price can take it past the per-order and daily limits. `verify/open/budget.tla.ts` shows it: buy 1 lot at 45 within a 50,000 TWD per-order limit, then change it to 55. Options:
  - book the increase when the change is confirmed (and release nothing on a decrease, as the budget errs on the side of less);
  - leave it, and say in the change tool's description that limits apply to new orders only.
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
  - Limit orders only, within the limit band; budgets; orders off by default.
- OAuth with the PIN, a setup page, a sealed vault, the Deploy-to-Cloudflare updater and release-please.
- `npm run probe` for the first contact with E.SUN.
- Model-checked with TLA-ts (`npm run verify`, in CI): the PIN lockout, confirming a ticket, the shared login, order events and the cache, under every interleaving of concurrent requests. The first run (2026-12-21) found 11 flaws; all are fixed except price changes against the limits (above).

## Known gaps

- **Stream:** it doesn't know about holidays (it finds nothing open and sleeps). Trading hours come from memory and aren't checked against TWSE or TPEx. `wakeStream` after an order isn't wrapped in `waitUntil`.
- **Cache after a new key:** saving a key doesn't drop the answers cached for the old one. After switching from simulation to production, reads serve the simulation account's answers until they age out (30 s for holdings, up to 60 min for market status), or up to 24 h marked stale when E.SUN's rate limit is reached. One `cacheDrop()` in `saveCredentials` would fix it; not done yet, pending the owner's OK.
- **Cache generation is global:** dropping the order caches also stops other reads in flight (settlements, market status) from being stored, which can cost a rate-limited read.
- **Probe redaction:** it reports digit counts (`digits(5)`), which hint at the size of amounts.
- **Docs:** the README's Deploy button link and a developer guide are still to write.
- **Not needed for now:** an in-chat order ticket (MCP Apps).
