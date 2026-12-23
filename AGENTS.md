# esun-mcp-app

A self-hosted remote MCP server for an E.SUN Securities (玉山證券) brokerage account, deployed as a Cloudflare Worker (Deploy-to-Cloudflare button plus a self-updating workflow), or run on the owner's own computer as the npm command `esun-mcp-app`. Used by Muse running in the cloud, Claude, ChatGPT and other agents. Unofficial.

Read `docs/STATUS.md` first: what's done, what's unverified, what's next. `docs/how-it-works.md` walks through OAuth, setup, reads, orders, market data, the stream and the version for the owner's own computer with sequence diagrams; keep it in step when those flows change. Keep `SECURITY.md` in step too: it says what each version protects against.

## Architecture

- `src/index.ts`: OAuth (workers-oauth-provider, one provider per origin) around `/mcp`; routes `/authorize`, `/updates/<token>` and `/muse.md` (`src/muse.ts`: how Muse connects and uses the server; keep it in step with the tools), the rest to `src/site.ts`.
- `src/site.ts`: the pages both versions have: `/`, `/setup`, `/approve/<ticket>`.
- `src/approval.ts`: what approves an order, the PIN or the certificate's password. A page calls `approve` with the ticket it showed and what was typed.
- `src/local/`: the version for the owner's own computer. The same classes, pages and tools, with what Cloudflare provides replaced:
  - `index.ts`: the command an assistant starts; `setup` and `reset`. `daemon.ts`: the one server process behind every assistant.
  - `storage.ts`, `objects.ts`: Durable Object storage in one SQLite file, one instance per name, alarms.
  - `web.ts`: the pages on 127.0.0.1. `choose-pin.ts`: the first PIN.
  - `connections.ts`: requests that go out exactly once (Node's `fetch` repeats one after an HTTP 421) and the order stream with `ws` (Node's own WebSocket hides a refusal's status and can't give up one that doesn't open).
  - `key-lock.ts`: locks the signing key with the certificate's password.
  - `app.ts`: what of this project it runs, and when it stays though nobody is connected.
  - `scripts/build-local.mjs` bundles it into `dist/local/index.js`, the only code in the npm package. `cloudflare.ts` stands in for `cloudflare:workers` there.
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
- `test/support/pages.ts`: what every page must be (one question, few words, usable with a screen reader and a password manager). `test/pages.test.ts` and `test/own-pages.test.ts` hold each page of every flow to it, for a deployed server and the owner's own computer.
- `test/browser/`: the pages in Chromium (`npm run test:browser`, not part of `npm test`): the pressed button, an order pressed twice, Cancel during a login.
- `test/e2e/`: the bundle wrangler would deploy, run in Cloudflare's local runtime (Miniflare) with E.SUN and Fugle redirected to the emulator, from setup and sign-in to an order, a streamed fill and a removed key. Any other outside request fails it. Part of `npm test`.
- `test/local/`: the built command, started as an assistant starts it, against the emulator over HTTPS (`preload.mjs` moves its clock and its connections). `parity.test.ts` makes the same calls to the deployed server and compares every answer; its `INTENDED` list is all that may differ.
- `src/vault.ts` and `src/vault-do.ts`: Durable Object `EsunVault`: sealed credentials, settings, rate limits, PIN lockout, order budget, tickets, events.
- `src/orders.ts`: orders are tickets; `execute` runs a confirmed ticket at most once.
- `src/esun/fake.ts`: made-up account for tests and `ESUN_DEMO=1`.
- `verify/`: TLA-ts models of the flows where requests race, run against the real `Vault` and order diff (`src/order-diff.ts`). Models in `verify/open/` record known flaws and must keep failing until they're fixed.

## Rules that must hold

- No order, change or cancel reaches E.SUN without a person confirming that exact ticket: on the approval page with the PIN, or in chat when the owner chose that; on the owner's own computer only on the page, with the certificate's password. Never confirm on the user's behalf. (The owner's own test scripts, such as the probe, don't ask: they refuse anything but a simulation key for orders.)
- Writes are never retried, except after a 401 (the token was refused before the order was looked at). A lost answer is "unconfirmed" (`maybeSent`): the budget stays booked and the user is told to check today's orders.
- On the owner's own computer the signing key is saved only locked. The certificate's password and the opened key are never stored or cached: one password, one order. A wrong password takes no ticket and books nothing.
- Every answer about the account says whose money it is (`money`), also an empty one. The label comes with the answer from the key that asked, never from looking up the login afterwards.
- A pressed button says that its answer is on its way (`BUSY_SCRIPT`, on every page with a form, allowed by its hash). One that waits for E.SUN has words of its own: `takesLong`. It's only for the eyes: every form works without scripts, and what may happen once is kept to once on the server. While one button waits, no other form goes, except with `data-anytime`: "Cancel".
- Both versions have the same tools, descriptions and answers. `src/local/` never imports `src/index.ts` or the OAuth library, and the Worker never imports `src/local/`.
- What's deployed doesn't change for the local version: no other bindings, class names, stored data or answers.
- Limit orders only. Orders are off until the owner turns them on. Daily, per-order and hourly limits.
- Never log requests, tool arguments, answers, tokens, passwords, keys or account data. Observability is off in `wrangler.jsonc`.
- Tests never contact real E.SUN or Fugle hosts. Fixtures are fake (`test/fixtures/`), except `esun/survey.json`: codes and shapes the real simulation answered, without account data.
- Real credentials never go into chat, the repo or the logs. The owner runs anything that needs them, such as the local setup page or the probe.

## Working here

- `npm run check` (tsc 7), `npm run lint` (oxlint), `npm test` (vitest 5), `npm run verify` (TLA-ts models, about a minute; a model imports `src` modules with no Workers imports). Deploy dry run: `npx wrangler deploy --dry-run --outdir <tmp>`.
- `npm run test:browser`: the first time after `npx playwright install chromium`.
- `npm run test:local`: only the tests of the version for the owner's own computer. Tests give it a data folder of its own (`ESUN_DIR`) and never open a browser.
- Try it by hand: `npm run build:local`, then `ESUN_DEMO=1 ESUN_DIR=<a temporary folder> node dist/local/index.js setup`, and `reset` to end it.
- The Worker locally: `.dev.vars` with `OWNER_PIN=…` (and optionally `ESUN_DEMO=1`), then `npm run dev` and http://localhost:8787/setup.
- Dependencies are pinned exactly and kept at the latest versions. Design on the newest MCP SDK features rather than copying similar projects; only the updater and Deploy-button plumbing was reused.
- Delegate with Claude Code's native Agent tool. Give agents disjoint file lists when they work in parallel.
- Comments: only a non-obvious why. No section banners, no restating names, no references to other files or to plans (a comment-review hook enforces this).
- Commit on a branch; push only when asked.
