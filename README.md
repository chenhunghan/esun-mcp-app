# esun-mcp-app: an MCP server for E.SUN Securities (玉山證券)

An MCP server for your E.SUN Securities (玉山證券) account, for Claude, ChatGPT, Muse and other agents. You run your own copy, on Cloudflare or [on your own computer](#on-your-own-computer). Ask your assistant about holdings, today's orders, fills, settlements and your bank balance, and let it prepare Taiwan stock limit orders that you approve.

Unofficial and independent: not affiliated with E.SUN Securities or Fugle. Trading involves risk; every order is yours.

> Work in progress: it works with E.SUN's simulation system, also deployed on Cloudflare, where Muse read the account and a quote on 2026-12-23. No order has been tried on a deployed copy yet, and nothing with a production key. The version for your own computer has only been tried against an imitation of E.SUN.

**中文：** 用 Claude、ChatGPT 等 AI 助理查詢你的玉山證券帳戶：庫存、今日委託、成交、交割款和銀行餘額，也能請它準備台股限價單，由你確認後才送出。伺服器由你自己架設，在 Cloudflare 或自己的電腦上執行。非官方專案，與玉山證券、富果無關；交易有風險，每筆委託都由你自己負責。仍在開發中：能在玉山的模擬環境運作，部署在 Cloudflare 上也可以（2026-12-23 已用 Muse 讀到帳戶和報價），但還沒有在部署的伺服器上試過下單，也沒有用正式金鑰試過；自己電腦上的版本只用模仿玉山的程式測試過。說明文件是英文。

## How it works

- A Cloudflare Worker serves MCP at `https://<your-worker>/mcp`, behind OAuth: connecting an assistant asks for your PIN.
- On your own computer the same code runs without Cloudflare and OAuth: your assistant starts it.
- It speaks E.SUN's trading API directly, in TypeScript, the way E.SUN's official SDK 2.2.0 does (same requests, same signatures). No container, no Python, no native code.
- One Durable Object keeps the E.SUN login, so every assistant shares one session within E.SUN's login limits. Another keeps your key sealed (AES-GCM), the order limits and the approvals.
- Nothing is logged: not requests, not tool arguments, not answers.

Step by step, with sequence diagrams: [docs/how-it-works.md](docs/how-it-works.md).

## Orders are always yours to confirm

- Orders are off until you turn them on in Settings.
- Limit orders only. You choose how much in one day; how much in one order (50,000 TWD unless you change it) and how many in an hour (10) are there too.
- Your assistant only prepares an order. It runs after you confirm it: on this server's page, where you see the order, press **Buy**, and then enter your PIN (every app), or, if you choose, in the chat for apps that can ask. On your own computer it's always the page, with your certificate's password. **Don't buy** ends it for good.
- An order is sent at most once and never retried. If E.SUN's answer is lost, the server says so and asks you to check today's orders before trying again.

## Deploy

You need a Cloudflare account (the free plan should do; see below), a GitHub account and an E.SUN API key.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/chenhunghan/esun-mcp-app)

1. Click **Deploy to Cloudflare**, sign in, and connect GitHub when asked: Cloudflare copies this repository into your GitHub account and deploys that copy.
2. Tick **Create private Git repository**. Leave the project name, the KV namespace and the build and deploy commands as they are.
3. Enter `OWNER_PIN`, the only field you fill in: a PIN only you know, at least 6 characters. Then click **Deploy**.
4. When it finishes, open your Worker's address, `https://esun-mcp-app.<you>.workers.dev`. Choose your assistant, copy the address it shows, and add it there. For Muse it's a message to send: Muse does the rest with your server's own `/muse.md`.
5. Your assistant opens your server. Enter your PIN, then follow the steps, one question each: your key file (`config…`) from E.SUN's API key page, your E.SUN password, your certificate (`.p12`), and the certificate's password.

The same address with `/setup` at the end has the settings: your E.SUN login, orders, and the assistants you've connected.

Never type your PIN, your E.SUN password or your certificate password into a chat. They go only on your server's own pages.

### Turn on updates (once)

Cloudflare's copy leaves out the workflow that updates it. Your assistant gives you a link to add it; it's also in Cloudflare's build log, under "One-time step to turn on auto-updates". The link opens GitHub with the file filled in: click **Commit changes**. From then on your copy checks for a new release every day and redeploys itself.

### Forgot the PIN

In the Cloudflare dashboard, open your Worker → **Settings** → **Variables and Secrets**, and change `OWNER_PIN`. A new PIN also lifts a lockout. Your E.SUN key and connected apps stay as they are.

### E.SUN's IP allowlist

E.SUN binds each API key to the IP addresses you register. A Cloudflare Worker doesn't have a fixed outgoing address, so the key needs an allowlist that admits Cloudflare (E.SUN currently allows `0.0.0.0/0` for testing). Production use with a narrow allowlist needs a fixed-IP route, which isn't built yet. On your own computer you can use a narrow allowlist.

### Cloudflare plan

Everything used (Workers, SQLite Durable Objects, KV) is on the free plan. The free plan limits CPU time to 10 ms per request; reading the certificate at setup takes about 2 ms, and signing an order is native WebCrypto. The Workers Paid plan ($5/month) removes that worry if you hit it.

## On your own computer

For assistants that run on your computer, such as Claude Desktop, Claude Code and Codex. The tools and answers are the same as on Cloudflare. You need [Node.js](https://nodejs.org) 24 or newer and an E.SUN API key, but no Cloudflare or GitHub account.

1. Add it to your assistant:
   - **Claude Desktop:** *Settings → Developer → Edit Config*, add this, and start Claude again:

     ```json
     {
       "mcpServers": {
         "esun": { "command": "npx", "args": ["-y", "esun-mcp-app"] }
       }
     }
     ```
   - **Claude Code:** `claude mcp add --scope user esun -- npx -y esun-mcp-app`
   - **Codex:** `codex mcp add esun -- npx -y esun-mcp-app`
   - **Any other app:** a local MCP server with the command `npx -y esun-mcp-app`
2. On E.SUN's API key page, put your home's internet address on the key's IP allowlist. The next step already logs in to E.SUN.
3. Run `npx -y esun-mcp-app setup` in a terminal. A page opens in your browser. Choose a PIN of at least 6 characters, then follow the steps, one question each: your key file (`config…`), your E.SUN password, and your certificate (`.p12`) with its password.
4. If you want your assistant to prepare orders, press **Orders** in the settings and choose how much in one day.

To look around first without a key, use `ESUN_DEMO=1 npx -y esun-mcp-app setup`, and give your assistant's command the same variable. It shows a made-up account, kept apart from the real one.

What differs from Cloudflare:

- **You approve each order with your certificate's password,** not the PIN. It opens the key that signs orders, for that one order. It's never saved, so the files on your computer alone can't send an order. It must not be the same as your login password, your PIN or your ID number. A long one is better: someone who copies the files could try passwords.
- **Keep the `.p12` somewhere else,** or delete it after uploading. With its password it can sign orders.
- **It works while your computer is on and awake.** Orders already at E.SUN stay there when it's off. When you ask again, today's orders are read from E.SUN.
- **After an order it runs on by itself while that order can still change that day,** also when you close your assistant, to record what's filled. Otherwise it ends 15 minutes after its last use.
- **Its pages open only on that computer,** so you can't approve an order from your phone.
- **E.SUN answers "Invalid IP" (`AGA0002`)** when your internet address isn't on the key's allowlist. Home addresses change now and then, and are different on another network or a VPN. Add the new one on E.SUN's page.
- **E.SUN answers "Invalid Timestamp" (`AWA0005`)** when your computer's clock is off by more than a few seconds. Let the computer set its time by itself.
- **Limits count for each copy.** If you also run one on Cloudflare, it has its own daily limit.
- **It updates itself.** `npx` gets the newest version when your assistant starts it. That version takes over once every assistant that uses it has been closed.
- **Forgot the PIN, or done with it?** `npx -y esun-mcp-app reset` deletes the PIN, the E.SUN key and the settings from your computer. Then you can set it up again.

What this protects against and what it doesn't: [SECURITY.md](SECURITY.md).

## Questions and answers

### Is there an MCP server for E.SUN Securities (玉山證券)?

This is one. It's unofficial, and it needs your own key for E.SUN's trading API.

### How do I ask Claude or ChatGPT about my E.SUN account?

Set this server up once, add it to your assistant, and ask *"What do I hold, and how is it doing today?"*. Claude Desktop, Claude Code and Codex can use it [on your own computer](#on-your-own-computer). ChatGPT, Muse, and Claude on the web or your phone need it [on Cloudflare](#deploy).

### Can an AI assistant buy or sell stocks with it?

Not by itself. It prepares a limit order, and nothing is sent to E.SUN until you confirm it. Orders are off until you turn them on: [how that works](#orders-are-always-yours-to-confirm).

## Development

```sh
npm install
cp .dev.vars.example .dev.vars   # set OWNER_PIN
npm run dev                      # ESUN_DEMO=1 in .dev.vars serves made-up data
npm run check && npm run lint && npm test
npm run test:browser             # the pages in Chromium: npx playwright install chromium
npm run build:local              # the command for your own computer: node dist/local/index.js
```

## License

[MIT](LICENSE). Parts of the E.SUN client follow E.SUN's official SDK, also MIT: see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
