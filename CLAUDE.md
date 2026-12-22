# esun-mcp-app

A self-hosted remote MCP server for an E.SUN Securities (玉山證券) brokerage account, deployed as a Cloudflare Worker (Deploy-to-Cloudflare button plus a self-updating workflow). Used by Muse running in the cloud, Claude, ChatGPT and other agents. Unofficial.

Read `docs/STATUS.md` first: what's done, what's unverified, what's next. `docs/how-it-works.md` walks through OAuth, setup, reads, orders, market data and the stream with sequence diagrams; keep it in step when those flows change.

## Architecture

- `src/index.ts`: OAuth (workers-oauth-provider, one provider per origin) around `/mcp`; routes `/`, `/authorize`, `/setup`, `/approve/<ticket>`, `/updates/<token>`.
- `src/server.ts`: the MCP server (`@modelcontextprotocol/server` 2.6.0, `createMcpHandler`, both protocol eras). Read tools, order tools, Events extension (`src/events.ts`), Skills extension (`src/skills.ts`), input-required confirmation in chat.
- E.SUN client, all TypeScript, no SDK:
  - `src/esun/api.ts`: HTTP and headers exactly as E.SUN's SDK 2.2.0 sends them.
  - `src/esun/sign.ts`: HMAC request signatures and CMS order signatures. They are byte-identical to the SDK (tested against captured traffic).
  - `src/esun/convert.ts`: converts responses the way the SDK does, including its f32 number quirks.
  - `src/esun/pkcs12.ts`: decodes the legacy .p12 once, at setup.
  - `src/esun/rules.ts`: Taiwan market rules (ticks, lots and shares, sessions).
- `src/session.ts`: Durable Object `EsunSession`, the one shared E.SUN login (login limits, token kept sealed, market-data token exchange); `SessionClient` implements `EsunClient`.
- `src/stream.ts`: Durable Object `EsunStream`, which holds E.SUN's order WebSocket only during trading hours while orders are live. A burst of frames triggers an order re-read and the same diff the pollers use (`src/events.ts`).
- `src/market.ts` and `src/esun/fugle.ts`: market-data tools on Fugle's API, with the token E.SUN grants; `limitBand` for order prices.
- `scripts/probe.ts` (`npm run probe`): first contact with the real E.SUN using the owner's files; its report is redacted to shapes only.
- `scripts/survey.ts` (`npm run survey`): the owner runs it against the real simulation system to record how it answers each case; codes and shapes only.
- `test/emulator/`: E.SUN's server imitated (`npm run emulator` for a local port), used by `test/emulator.test.ts`. `behaviours.ts` lists every claim it makes and whether it was observed, documented or assumed: replace assumptions with observations, and never call one observed without a recorded answer.
- `test/e2e/`: the bundle wrangler would deploy, run in Cloudflare's local runtime (Miniflare) with E.SUN and Fugle redirected to the emulator, from setup and sign-in to an order, a streamed fill and a removed key. Any other outside request fails it. Part of `npm test`.
- `src/vault.ts` and `src/vault-do.ts`: Durable Object `EsunVault`: sealed credentials, settings, rate limits, PIN lockout, order budget, tickets, events.
- `src/orders.ts`: orders are tickets; `execute` runs a confirmed ticket at most once.
- `src/esun/fake.ts`: made-up account for tests and `ESUN_DEMO=1`.
- `verify/`: TLA-ts models of the flows where requests race, run against the real `Vault` and order diff (`src/order-diff.ts`). Models in `verify/open/` record known flaws and must keep failing until they're fixed.
- `research/`: protocol notes (`protocol.md`) and the capture harness from reverse-engineering the SDK (MIT-licensed core, fake credentials only). Keep the repo private while it's here.

## Rules that must hold

- No order, change or cancel reaches E.SUN without a person confirming that exact ticket: on the approval page with the PIN, or in chat when the owner chose that. Never confirm on the user's behalf. (The owner's own test scripts, such as the probe, don't ask: they refuse anything but a simulation key for orders.)
- Writes are never retried, except after a 401 (the token was refused before the order was looked at). A lost answer is "unconfirmed" (`maybeSent`): the budget stays booked and the user is told to check today's orders.
- Limit orders only. Orders are off until the owner turns them on. Daily, per-order and hourly limits.
- Never log requests, tool arguments, answers, tokens, passwords, keys or account data. Observability is off in `wrangler.jsonc`.
- Tests and research never contact real E.SUN or Fugle hosts. Fixtures are fake (`test/fixtures/`), except `esun/survey.json`: codes and shapes the real simulation answered, without account data.
- Real credentials never go into chat, the repo or the logs. The owner runs anything that needs them, such as the local setup page or the probe.

## Working here

- `npm run check` (tsc 7), `npm run lint` (oxlint), `npm test` (vitest 5), `npm run verify` (TLA-ts models, about a minute; a model imports `src` modules with no Workers imports). Deploy dry run: `npx wrangler deploy --dry-run --outdir <tmp>`.
- Local: `.dev.vars` with `OWNER_PIN=…` (and optionally `ESUN_DEMO=1`), then `npm run dev` and http://localhost:8787/setup.
- Dependencies are pinned exactly and kept at the latest versions. Design on the newest MCP SDK features rather than copying the sibling projects (~/wilma-mcp-app, ~/garmin-mcp-app), though their updater and Deploy-button plumbing was reused.
- Delegate with Claude Code's native Agent tool, not the lns-factory. Give agents disjoint file lists when they work in parallel.
- Comments: only a non-obvious why. No section banners, no restating names, no references to other files or to plans (a comment-review hook enforces this).
- Commit on a branch; push only when asked.
