# esun-mcp-app

A remote MCP server for your E.SUN Securities (玉山證券) account, for Claude, ChatGPT, Muse and other agents. You run your own copy on Cloudflare. Ask your assistant about holdings, today's orders, fills, settlements and your bank balance, and let it prepare Taiwan stock limit orders that you approve.

Unofficial and independent: not affiliated with E.SUN Securities or Fugle. Trading involves risk; every order is yours.

> Work in progress: it works against E.SUN's simulation system, but hasn't been tried deployed or with a production key yet.

## How it works

- A Cloudflare Worker serves MCP at `https://<your-worker>/mcp`, behind OAuth: connecting an assistant asks for your PIN.
- It speaks E.SUN's trading API directly, in TypeScript, the way E.SUN's official SDK 2.2.0 does (same requests, same signatures). No container, no Python, no native code.
- One Durable Object keeps the E.SUN login, so every assistant shares one session within E.SUN's login limits. Another keeps your key sealed (AES-GCM), the order limits and the approvals.
- Nothing is logged: not requests, not tool arguments, not answers.

Step by step, with sequence diagrams: [docs/how-it-works.md](docs/how-it-works.md).

## Orders are always yours to confirm

- Orders are off until you turn them on in Setup.
- Limit orders only. Daily limit, per-order limit and actions per hour, which you set.
- Your assistant only prepares an order. It runs after you confirm it: on this server's approval page with your PIN (every app), or, if you choose, in the chat for apps that can ask.
- An order is sent at most once and never retried. If E.SUN's answer is lost, the server says so and asks you to check today's orders before trying again.

## Deploy

You need a Cloudflare account (the free plan should do; see below) and an E.SUN API key.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/chenhunghan/esun-mcp-app)

1. Click **Deploy to Cloudflare**, sign in, and connect GitHub when asked: Cloudflare copies this repository into your GitHub account and deploys that copy.
2. Tick **Create private Git repository**. Leave the project name, the KV namespace, `UPDATES_OFF` and the build and deploy commands as they are.
3. Enter `OWNER_PIN`, the only field you fill in: a PIN only you know, at least 6 characters. Then click **Deploy**.
4. When it finishes, open your Worker's address, `https://esun-mcp-app.<you>.workers.dev`, and follow the steps: **Setup** → enter your PIN → upload `config.ini` and your certificate (`.p12`) from E.SUN's API key page, with your E.SUN login password and the certificate password.
5. Add `https://<your-worker>/mcp` to your assistant as a remote MCP server with OAuth.

Never type your PIN, your E.SUN password or your certificate password into a chat. They go only on your server's own pages.

### Turn on updates (once)

Cloudflare's copy leaves out the workflow that updates it. Your assistant gives you a link to add it; it's also in Cloudflare's build log, under "One-time step to turn on auto-updates". The link opens GitHub with the file filled in: click **Commit changes**. From then on your copy checks for a new release every day and redeploys itself.

### Forgot the PIN

In the Cloudflare dashboard, open your Worker → **Settings** → **Variables and Secrets**, and change `OWNER_PIN`. A new PIN also lifts a lockout. Your E.SUN key and connected apps stay as they are.

### E.SUN's IP allowlist

E.SUN binds each API key to the IP addresses you register. A Cloudflare Worker doesn't have a fixed outgoing address, so the key needs an allowlist that admits Cloudflare (E.SUN currently allows `0.0.0.0/0` for testing). Production use with a narrow allowlist needs a fixed-IP route, which isn't built yet.

### Cloudflare plan

Everything used (Workers, SQLite Durable Objects, KV) is on the free plan. The free plan limits CPU time to 10 ms per request; reading the certificate at setup takes about 2 ms, and signing an order is native WebCrypto. The Workers Paid plan ($5/month) removes that worry if you hit it.

## Development

```sh
npm install
cp .dev.vars.example .dev.vars   # set OWNER_PIN
npm run dev                      # ESUN_DEMO=1 in .dev.vars serves made-up data
npm run check && npm run lint && npm test
```

## License

[MIT](LICENSE). Parts of the E.SUN client follow E.SUN's official SDK, also MIT: see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
