# How it works: from your assistant to E.SUN

There are two separate trust boundaries, each with its own credentials:

1. **Your assistant → this server.** Standard MCP OAuth. The only secret you type is this server's PIN (`OWNER_PIN`). Assistants never see your E.SUN key, password or certificate.
2. **This server → E.SUN.** The server uses your E.SUN key the way E.SUN's official SDK 2.2.0 does: it logs in, signs every request, and signs every order with your certificate.

```mermaid
flowchart LR
  A[Assistant<br/>Claude, ChatGPT, Muse] -- "OAuth bearer token" --> W[Worker<br/>/mcp]
  B[Your browser] -- "PIN" --> W
  W --> V[(EsunVault<br/>sealed key, limits,<br/>tickets, events)]
  W --> S[EsunSession<br/>the one E.SUN login]
  W --> T[EsunStream<br/>order stream]
  S -- "HMAC-signed HTTPS,<br/>certificate-signed orders" --> E[E.SUN trading API]
  S -- "market-data token" --> F[Fugle MarketData API]
  T -- "WebSocket" --> E
```

On your own computer the same code runs without Cloudflare: [section 7](#7-on-your-own-computer) says what's different there.

Every request goes through the Worker. The Worker keeps no state between requests. State lives in three Durable Objects, one instance of each (named `owner`):
- `EsunVault`: sealed credentials, settings, limits, order tickets and events.
- `EsunSession`: the E.SUN login.
- `EsunStream`: E.SUN's order WebSocket.

The sections follow the order you'd meet them in: connect an app, set up the key, read the account, place an order, then market data and the order stream.

## 1. Connecting an app (once per app)

`@cloudflare/workers-oauth-provider` runs the OAuth 2.1 endpoints.

```mermaid
sequenceDiagram
  autonumber
  actor You
  participant A as Assistant app
  participant W as Worker (OAuth provider)
  participant V as EsunVault
  participant KV as OAUTH_KV

  A->>W: GET /mcp (no token)
  W-->>A: 401 + where to authorize
  A->>W: POST /register (or a client ID metadata document URL)
  W-->>A: client_id
  A->>You: opens /authorize?client_id…&code_challenge… (PKCE)
  You->>W: GET /authorize
  W->>V: rate limit: 20 starts per 15 min per network
  W-->>You: page: "Let APP see your E.SUN account?"<br/>pending request sealed into the form (15 min)
  You->>W: POST PIN
  W->>V: PIN lockout check (5 wrong / 15 min per network, 20 / day)
  opt no E.SUN login yet
    W-->>You: the setup steps (2), in the same visit
  end
  W->>KV: grant for user "owner", one-time code
  W-->>You: redirect to the app with ?code=…
  A->>W: POST /token (code + code_verifier)
  W->>KV: access token (1 h) + refresh token (30 days idle)
  W-->>A: tokens
```

- **Registering:** dynamic client registration is limited to 5 an hour per address and 10 an hour overall.
- **The app's name** comes from where the app will return to: Claude, ChatGPT and Muse by their own addresses, any other by its host, with a warning. What an app calls itself is shown only for an app on your own computer, and as that.
- **Muse** is set up by a message with the server's address. How to connect, which tools only read and how orders are approved is in `/muse.md`, which the server writes with its own address. Anyone can read it: it says nothing about the account.
- **Connecting before there's an E.SUN login:** the page after the PIN is the first setup step. The request waits in the visit's cookie (below), and the app is let in once E.SUN accepts the login. **Cancel** connects nothing, also while E.SUN is still answering. If the app was let in just before, the page says that it was too late.
- **Before the PIN:** nothing is stored before the PIN is right. The pending request travels sealed in the form.
- **The PIN:**
  - Every form that takes a PIN must come from this server's own page (the `Origin` header is checked).
  - The lockout counts per network address, stored only as a hash.
  - A guess is counted before the PIN is compared, so guesses sent at the same moment can't get past the count. A right PIN takes its count back.
  - Setting a new `OWNER_PIN` in Cloudflare lifts the lockout.
- **Expiry:** each refresh extends the grant by 30 days, so an app you stop using drops off after 30 days of disuse.
- **Audience:** tokens are bound to this server's `/mcp` URL.

### Every MCP request after that

```mermaid
sequenceDiagram
  participant A as Assistant app
  participant W as Worker
  participant KV as OAUTH_KV
  participant M as MCP server (built per request)

  A->>W: POST /mcp, Authorization: Bearer …
  W->>KV: look up the token
  alt missing, expired or revoked
    W-->>A: 401 (the app refreshes or reconnects)
  else valid
    W->>M: request + the app's client ID
    M-->>A: tool result (or an event stream)
  end
```

The MCP handler (`@modelcontextprotocol/server` 2.6.0, `createMcpHandler`) serves both the 2025 and 2026-07-28 protocol versions.

## 2. Setting up the E.SUN key (`/setup`)

```mermaid
sequenceDiagram
  autonumber
  actor You
  participant W as Worker (/setup)
  participant V as EsunVault
  participant S as EsunSession
  participant E as E.SUN API

  You->>W: PIN
  W-->>You: cookie: sealed, HttpOnly, SameSite=Strict,<br/>Path=/setup, 15 minutes
  You->>W: 1. the key file (config.ini)
  W->>W: check: entry URL is one of E.SUN's two API hosts
  You->>W: 2. E.SUN password
  You->>W: 3. the certificate (.p12)
  W->>V: each part, sealed with AES-GCM, for 15 minutes at most
  You->>W: 4. the certificate's password
  W->>W: decrypt the .p12 (legacy RC2/3DES) → RSA key + certificate<br/>refuse an expired certificate
  W->>V: store {entry, key, secret, account, password,<br/>private key, certificate, CN}, sealed with AES-GCM
  V->>V: at the same moment, delete the parts from steps 1 to 3<br/>and cancel the orders nobody confirmed yet
  Note over W: the certificate password and the .p12 are not kept
  W->>S: reconfigure (drop any old login)
  S->>E: login
  W-->>You: "Done", or what E.SUN has against it
```

**What seals the data:** the `TOKEN_ENCRYPTION_KEY` secret. If that isn't set, the server uses a key it generated once and keeps in a separate `EsunVault` instance named `keyring`.

**Demo mode** (`ESUN_DEMO=1`) keeps everything in an instance of its own, named `demo`, so nothing that's set or done in it stays for the real account, and that one's login, settings and waiting orders are there again when it's off. On the owner's own computer it has a folder of its own instead.

**Between the steps** the key file, the password and the certificate wait in the vault, each sealed. They're never in a page, an address or a cookie.

- They belong to one set of steps: choosing a key file starts a new set, and a page from an older set is told to start again, so two windows can't mix one key with another's password. The address of a step names its set too.
- They're deleted in the same call that saves or removes a login, also one from another window, on **Cancel** and **Close settings**, and by an alarm 15 minutes after the last step taken.
- The certificate's password is used once and kept nowhere.
- Pressing twice does nothing twice. That goes for every button that logs in: its page has a number of its own, and a second click with the same number gets the first one's answer instead of another login, also after a restart, since trying a wrong password twice could lock the account. That answer is only about the login the button was for. A button on a page that was open when another login was saved tries nothing and says that the login has changed.

**Practice or real money** comes from the address in the key file, which is where the orders go, whatever the file's `Environment` says.

**When E.SUN refuses the login,** only what's wrong is asked for again: the password (`AGA0000`), or the key's list of allowed addresses (`AGA0002`). Only E.SUN's own answer counts as a refusal. When it's out of order or can't be reached, the page says that the login can't be checked now and stays saved, and asks for nothing. A login E.SUN refused isn't tried again by itself ([section 3](#3-reading-the-account-esunsession)): only a new password, or the owner's **Try the same again**, **Try again** or **See if it works**, tries once more.

**Settings** (`/setup` after the PIN) has the E.SUN login (test it, a new password, other files, remove it), the order limits and how orders are confirmed, the connected assistants (disconnect one), and updates while they're off.

**Replacing or removing the key** cancels every order still waiting for confirmation, since it was prepared for the old key's account. Removing it also deletes the stored login and market-data token, and a request still running can't store them again.

**From practice to real money,** or to another account's real money, the order settings start over: orders are off until the owner turns them on for that account, and a choice to confirm in the chat is gone. It happens in the same call that saves the login. What was practised doesn't count against the day's limit for real money, but what another real account used that day does. A new password for the same account changes nothing.

**A page that was open while another window changed the login** saves nothing and says so: a password is saved only for the account it was typed for, and orders are turned on only for the login the page was made for.

## 3. Reading the account (`EsunSession`)

One Durable Object holds the one E.SUN login for every assistant and request. E.SUN allows 10 logins a minute and 300 a day.

```mermaid
sequenceDiagram
  participant A as Assistant
  participant W as Worker
  participant V as EsunVault
  participant S as EsunSession
  participant E as E.SUN API

  A->>W: tools/call esun_holdings
  W->>V: cached copy fresh enough? (holdings: 30 s)
  alt fresh
    W-->>A: cached answer, with its time
  else not fresh
    W->>V: rate limit (holdings: 10 / min)
    W->>S: call("inventories")
    alt no login yet, or older than 12 hours
      S->>E: POST /User/Login {account, password}, key header
      E-->>S: token, national ID, IP, lot-size table
      Note over S: login kept sealed in its own storage
    end
    S->>E: GET /inventory/inventories<br/>Bearer token + key, timestamp, nonce, signature
    alt 401 or 403 for the token
      S->>E: log in again, retry once
    end
    E-->>S: {"data": …}
    S-->>W: converted the way the SDK converts it
    W->>V: cache it
    W-->>A: holdings
  end
```

- **Logins:**
  - Requests that arrive together share one login.
  - When E.SUN refuses a token, every request that held it waits for the same new login.
  - A 401 for the request itself (a missing header `AWA0001`, a malformed nonce `AWA0004`, a clock that's off `AWA0005`) doesn't log in again: a new token wouldn't help, and logins are scarce.
  - Each request is signed with the key its token belongs to, also when the owner replaces the key while it runs.
  - Saving a new key logs in with that key. A login still running with the old key can't stand in for it, even when the old key was removed first.
  - The server allows itself at most 8 logins a minute and 200 a day. 40 of the 200 are only for what the owner presses or says yes to, and for reading the orders to cancel one.
  - After a login that got no answer of E.SUN's own, the next one waits: 30 seconds, then twice as long each time, up to 10 minutes. The 40 don't wait for that. An assistant preparing a cancel can use one a minute.
  - A login E.SUN refused isn't tried again with the same key and password, since wrong tries could lock the account. That's kept in the object's storage until a login works or another key or password is saved. Until then every call gets `LOGIN_REFUSED`, with what E.SUN said and where the owner can fix it. A call that read the key before another was saved doesn't log in with the old one any more. An address that isn't on the key's list (`AGA0002`), a problem with the request itself, too many requests and an outage don't count, so the next call tries again. Only `AGA0000` is documented as a wrong password. Codes nobody has seen, and a 401 with an empty body, count as a refusal to be careful. Any other 401 comes from something in front of E.SUN and is tried again.
  - The login survives the object being evicted.
- **The signature on every request except login:**
  - `hex(HMAC-SHA256(apiSecret, apiKey + timestamp + nonce + path + body))`.
  - The timestamp is in Unix seconds, the nonce is 10 random letters and digits, and the path excludes the query string.
  - The headers match the SDK's, in the SDK's order (`vendor`, `platform`, `sdk_type`, `sdk_version`).
- **Cache and limits for each read:** set in `src/account.ts` and kept below E.SUN's own limits. The bank balance, for example, can be read once every 3 minutes, so in between you get the cached copy and its time.
- **After an order** the cached orders, holdings and balances are dropped, and **after a new key is saved** everything cached is. An answer E.SUN gave before the drop and that is still on its way isn't kept.
- **Whose money it is:** every answer about the account has `money`: `real`, `practice` (E.SUN's simulation) or `demo` (a made-up account), also when it's empty. It comes from the key the request was signed with and is kept with the cached copy, so an answer that arrives after the key was replaced still says what it's about. An order keeps the label it was prepared with. Market data has none.
- **Conversion:** `src/esun/convert.ts` renames fields, reproduces the SDK's single-precision number quirks, and converts between lots and shares.

## 4. Placing an order

An assistant can only *prepare* an order. It reaches E.SUN only after a person confirms that exact ticket.

### 4a. Preparing the ticket

```mermaid
sequenceDiagram
  participant A as Assistant
  participant W as Worker
  participant V as EsunVault

  A->>W: tools/call esun_place_order {symbol, side, price, shares}
  W->>V: which key is in use? (its version goes on the ticket)
  W->>W: orders on? limit order? tick size, lots, session,<br/>today's limit band (from market data),<br/>if it still trades today
  W->>V: within per-order, daily and hourly limits?
  W->>V: store ticket (sealed, 10 minutes, runs once)
  W-->>A: "Buy 1,000 2330 at 30.45 … · production: real money"<br/>+ /approve/TICKET link<br/>(or the in-chat question, 4c)
```

- **The question names the environment**: the simulation, or production with real money.
- **Amounts are counted in cents and rounded up** to whole TWD, so many small orders can't go over a limit.
- **An after-hours order** (`after_hours`, 盤後定價) has no price: it trades at the day's closing price. It's shown and counted at today's limit up, the most that can be, also when it sells. So it's prepared only from 14:00 to 14:28 on a trading day, when market data has today's limit up, and it isn't sent when it's confirmed later. Before 14:00 E.SUN takes it as a pre-order, and nobody has seen for which day.
- **A price change** books the rise in its open shares' value against today's limit. The whole order (filled shares at what they filled at) must stay within the per-order limit. A lower price books nothing. It and a cancel go through also when the owner has set the day's limit below what's used. Only a limit order's price can be changed.
- **A price change or cancel** is prepared from today's orders as E.SUN lists them at that moment. If the read limit is reached, it's refused rather than prepared from the cached copy.

### 4b. Confirming on the approval page (the default, works in every app)

```mermaid
sequenceDiagram
  autonumber
  actor You
  participant W as Worker (/approve)
  participant V as EsunVault
  participant S as EsunSession
  participant E as E.SUN API

  You->>W: open /approve/TICKET
  W-->>You: the order, "Buy" and "Don't buy"
  opt "Don't buy"
    You->>W: no
    W->>V: end the ticket, unless it was confirmed first
  end
  You->>W: "Buy" (only opens the next page)
  W-->>You: the order in one line + PIN field
  You->>W: PIN
  W->>V: PIN lockout check
  W->>V: take the ticket (gone after this) + book the amount
  W->>S: call("placeOrder", order, key version)
  S->>S: is that key still the one in use? if not, refuse
  S->>S: certificate CN starts with the national ID from login?
  S->>S: plaintext = FAJ_S__…_TAIPEI-TIME_LOGIN-IP (19 fields)
  S->>S: CMS SignedData over UTF-16LE text<br/>SHA-1 + RSA with your certificate's key
  S->>E: POST /trade/order {memo, plaintext, signature} + HMAC headers
  alt order number back
    E-->>S: order number
    S-->>You: "Sent", with the order number
  else E.SUN refused it (4xx with its own error code)
    E-->>S: error code
    S-->>You: "It didn't go through: …" and the amount is released
  else 401 for the token, before E.SUN read the order
    S->>E: log in again with the same key, send once more
  else timeout, connection lost, 5xx, any other answer, or EsunSession's answer lost
    S-->>You: "Unconfirmed: check today's orders before trying again"<br/>the amount stays booked
  end
```

- **Two pages, because a password manager may press a form's only button by itself** once it has filled in the PIN. The first page has no field and can't send anything; the second has the PIN and one button. It's only the answer to "Buy" and has no address, so no link from an assistant can skip the first page. Both are about the same ticket, which never changes, so what was shown is what's sent.
- **"Don't buy" needs no PIN:** it can only stop an order. `esun_order_result` then says that you said no.
- **The question, and the answer to a no, name one like it** that you said yes to in the last day and that was sent, or may have been. When the answer to a yes gets lost, the assistant may ask again with a new ticket. It only informs, since buying the same twice may be meant. "Like it" is the same money, stock, side and shares, whatever the price; for a price change it's the same order and price.
- **An order goes only to the account it was prepared for.** If the key is replaced after you confirm but before the order leaves, it's refused and the amount is released.
- **Only E.SUN's own refusal is "failed":** a 401 or 429, or another 4xx with an error code of E.SUN's. A 408 isn't one, nor is `AGA0004` ("Invalid Nonce"): every request has its own nonce, so that one had arrived before. Any other error once the order is on its way is "unconfirmed". After E.SUN answers, nothing else (storing the result, clearing the cache) can turn the answer into "it wasn't sent".
- **`esun_order_result`** says "it wasn't sent" only for a ticket nobody confirmed. A confirmed ticket with no result yet is "being sent": if it stays that way, check today's orders before preparing it again. The same holds when the ticket can't be read.
- **While E.SUN answers** the pressed button says "Sending…", and a second press on that page sends nothing. That's only for the eyes. After the browser's Stop or Back, in another window or without scripts it's a button like any other, and what keeps an order from being sent twice is the ticket: it's taken once.
- **A second confirmation** (a double click, a repeated chat answer) gets the first one's answer, or "may be on its way" while the first is still sending. The page waits up to 20 seconds for that answer first.

### 4c. Confirming in the chat (opt-in, only for apps on the 2026-07-28 protocol that can ask the user)

```mermaid
sequenceDiagram
  actor You
  participant A as Assistant app
  participant W as Worker

  A->>W: tools/call esun_place_order
  W-->>A: input required: "Send this to E.SUN? (order in words)"<br/>+ signed request state (10 min, bound to the tool and this app)
  A->>You: shows the question
  You->>A: Yes
  A->>W: tools/call again, with your answer + the request state
  W->>W: verify the state<br/>then 4b from step 9
  W-->>A: sent / refused / unconfirmed
```

The assistant can't answer for you: the answer comes from the app's own prompt to you, and the ticket still runs only once. A no ends it, so a yes to the same question in another window sends nothing any more, and a no that comes after a yes gets what the yes did. A yes that comes again gets its first answer, also after orders were turned off. If you choose the approval page meanwhile, a yes in the chat sends nothing.

Changing a price (`/trade/modifyPrice`) and cancelling (`/trade/modifyVolume`) follow the same steps, signed with the original order's fields.

## 5. Market data (quotes, candles, limit band)

E.SUN's key also unlocks Fugle's market data. The server gets a token the way E.SUN's market-data SDK does. No Fugle account is involved.

```mermaid
sequenceDiagram
  participant W as Worker
  participant S as EsunSession
  participant E as E.SUN API
  participant F as Fugle API

  W->>S: marketDataToken()
  alt no token, or older than 6 hours
    S->>E: POST /RealtimeUsage/SdkToken, sdk_type: marketdata (HMAC-signed)
    E-->>S: {provider, payload}
    S->>F: POST /marketdata/v1.0/auth/sdk-token {provider, payload}
    F-->>S: {token}
    Note over S: token kept sealed
  end
  S-->>W: token
  W->>F: GET /marketdata/v1.0/stock/intraday/quote/2330<br/>X-SDK-TOKEN: token
  F-->>W: quote
```

The server limits its own calls to 500 a minute for intraday data and 50 a minute for history.

## 6. Order updates (`EsunStream`)

```mermaid
sequenceDiagram
  participant W as Worker
  participant T as EsunStream
  participant S as EsunSession
  participant E as E.SUN
  participant V as EsunVault
  participant A as Assistant

  W->>T: wake (an order was sent, or an app is watching)
  alt Taipei weekday 08:30–15:05 and orders are live
    T->>S: streamUrl()
    T->>E: WebSocket wss://…/ws?token=LOGIN-TOKEN
    loop while orders are live
      E-->>T: order / fill frames
      T->>S: re-read today's orders (after a short pause)
      T->>V: compare with the last copy, record changes as events
      V-->>A: MCP Events notification / esun_order_updates
    end
    T->>E: close
  else otherwise
    T->>T: sleep until an alarm or the next wake
  end
```

- **Orders are live when:** an order was sent in the last 15 minutes, or today's orders still have open shares in a session that is trading.
- **An order for a later day** (sent after its session, or before a holiday) is looked at from the next open on, each weekday until it trades or is gone.
- **Without a socket** (E.SUN closed it, or it can't connect), today's orders are still read at least every 5 minutes or so while they're live.
- **At the close** the orders are read once more before it sleeps, so a last fill isn't missed. If E.SUN can't be read, it tries each minute for a quarter of an hour.
- **Why it disconnects otherwise:** a Durable Object holding an outbound socket can't hibernate, so it's billed for every second it stays connected.
- **Frames don't create events directly.** The re-read and comparison are the same ones the pollers run, so a change gets one event ID whichever side sees it first. They ask E.SUN itself, not the few seconds old cached copy.
- **Orders are told apart by environment, date and number,** since E.SUN's numbers start over. An event ID looks like `production:2026-12-21:A0001:filled:1000`. Its first part also gives each update its `money`, so earlier ones stay the earlier account's after a new key.
- **An order placed outside trading hours** has a pre-order number, and gets an order number once it trades. It's followed by the first one, so it isn't announced again. Both numbers find it for a price change or a cancel.
- **When the key is replaced,** orders read with the old one aren't recorded. The last copy stays only if the new key is for the same account and environment.
- **Checks that race:** a check records only against the copy it compared with. If another check recorded first, it compares again. The copy never goes back, so an answer that arrives late can't report the same shares twice.

## 7. On your own computer

`npx -y esun-mcp-app` runs the same classes, pages and tools in one process on your computer. `src/local/` replaces only what Cloudflare provides.

```mermaid
flowchart LR
  A[Assistant] -- "stdio" --> C[the command<br/>one for each assistant]
  C -- "socket in the data folder" --> D[the server<br/>one process]
  B[Your browser] -- "http://127.0.0.1" --> D
  D --> Q[(data.sqlite<br/>EsunVault, EsunSession,<br/>EsunStream)]
  D -- "HTTPS, WebSocket" --> E[E.SUN and Fugle]
```

- **One server for all assistants.** The first command starts it, and the others connect to it. It holds a lock on the data folder, so there can't be two. It holds the login, the limits and the order stream, like the Durable Objects.
- **No OAuth.** Only a program that runs as you can start the command or open its socket. The server first proves itself with an id from the data folder, so another account's program can't answer in its place.
- **When it ends:** 15 minutes after the last assistant left and the last page was opened. It stays longer while an alarm of the order stream is set for today: then orders sent today can still change, and their fills are recorded as on Cloudflare. An alarm for a later day is kept, and rings when the server next runs. It never ends while a page is being answered, since that may be an order on its way.
- **A newer version** takes over when no assistant uses the running one.
- **What a step stores is kept whole or not at all,** and is on the disk before anyone hears about it. So an order that was marked as being sent stays marked after a crash or a power cut, and can't be sent again.
- **Requests to E.SUN go out exactly once.** Node's own `fetch` sends a request again after an HTTP 421, and E.SUN makes a second order of the same bytes.

### Approving with the certificate's password

The files on a computer are within reach of every program that runs there. So the key that signs orders is saved only locked, and approving takes the certificate's password instead of the PIN.

```mermaid
sequenceDiagram
  autonumber
  actor You
  participant P as /setup and /approve
  participant V as EsunVault
  participant S as EsunSession
  participant E as E.SUN API

  You->>P: setup: config.ini, then the E.SUN password
  P->>V: each sealed, as in section 2
  You->>P: the .p12 and its password together
  P->>P: refuse a certificate password that's also kept<br/>(login password, PIN, account or ID number)
  P->>P: lock the signing key: PBKDF2-SHA-256,<br/>600,000 rounds, then AES-GCM
  P->>V: store the locked key, sealed like the rest
  Note over P: the password, the .p12 and the open key are gone

  You->>P: /approve/TICKET: "Buy", then the certificate's password
  P->>V: read the locked key and its version, count a try
  alt it doesn't open
    P-->>You: "Try again". The order still waits, nothing is booked
  else it opens
    P->>V: take the try back
    P->>V: take the ticket + book the amount
    P->>S: call("placeOrder", order, key version, the open key)
    S->>S: is that version still in use? if not, refuse
    S->>E: signed order, as in 4b
    Note over P,S: the open key is forgotten
  end
```

- **Wrong passwords** have the same limits as wrong PINs, and count toward the same 20 a day. They have their own 5 in 15 minutes, so `/setup` still opens.
- **The `.p12` is never saved,** not even between the steps: it comes in one form with its password.
- **A new login password** that opens the locked key is refused, because the login password is kept. Such a guess counts as a wrong certificate password does, so the page can't be used to try many.
- **The PIN** is chosen on the first page that needs it. Of two windows, the first one's counts; the other is told that its PIN wasn't saved, and gets no cookie.
- **Before orders are turned on,** a page says what a harmful program on the computer could do.
- **Confirming in the chat** isn't offered, and a saved setting that says so is read as the page.
- **In demo mode** there's no certificate, so the page asks for the PIN.

## Model-checked

`npm run verify` (also in CI) model-checks the flows above with [TLA-ts](https://tla-ts.com): every order of steps that concurrent requests can take, against the real `Vault` and order diff.
- **`verify/pin.tla.ts`:** guesses sent at once stay within 5 per window; the owner's right PINs never lock them out.
- **`verify/orders.tla.ts`:** one ticket confirmed on the page and in the chat and refused in another window, all at once; any request can end mid-way, a vault call can fail, and E.SUN's answer can be lost or be replaced by a gateway's. The order reaches E.SUN at most once, stays booked if it may exist, and no answer says that it wasn't sent when it was.
- **`verify/chat.tla.ts`:** a question in the chat answered twice, with a yes or a no in any order, while the owner may turn orders off or choose the approval page. It's sent at most once and never after a no, and a no to the assistant's next question names the order sent before.
- **`verify/session.tla.ts`:** one new login per refused token per key, a new key is tested with its own login, and a login E.SUN refused is tried again only by the owner, not when they asked about an earlier one. It restates the session object's logic, since the checker can't load the Workers runtime.
- **`verify/login-outage.tla.ts`:** E.SUN's login is away while the apps keep asking. A cancel is never held back by the server's own limits, and there are at most 200 logins a day. Restated too.
- **`verify/events.tla.ts`:** the stream and a poll racing on a filling order record each share once.
- **`verify/event-dates.tla.ts`:** two trading days with a reused order number and an order that keeps its earlier date. Each order gets its "accepted" event, and fills add up.
- **`verify/pre-order-number.tla.ts`:** an evening's order gets its order number, and maybe another date, the next day, also when an answer from before that comes late, while the server may be updated from a version that kept one number of each order. It's announced once and each filled share is recorded once.
- **`verify/event-key.tla.ts`:** a check running while the key is replaced never leaves the old account's orders in the copy.
- **`verify/ticket-key.tla.ts`:** the key is replaced at any moment while an order is prepared, confirmed or sent. The order goes only to the environment the person was shown, and orders allowed for practice stay off with real money until the owner turns them on again.
- **`verify/certificate-password.tla.ts`:** two approval pages take right and wrong certificate passwords at once while the key is replaced. Only the page that got a right password takes the order or books it, the order is sent at most once, and it's signed with the key of the account the person was shown.
- **`verify/request-key.tla.ts`:** the key is replaced or removed while a request runs. The request is signed with the key its token belongs to, and no login or market-data token outlives a removed key. Restated, like the session model.
- **`verify/stream-reconnect.tla.ts`** and **`verify/stream-close.tla.ts`:** open orders are still read when E.SUN's connections last only a minute or two, and a last fill is recorded before the stream sleeps. Restated too.
- **`verify/stream-waiting.tla.ts`:** an order sent at any time of the day, with a holiday on any of the days around it, is watched until the session it trades in is over, and not for long after. Restated too.
- **`verify/account.tla.ts`:** a read racing an order never keeps an answer from before the order.
- **`verify/budget.tla.ts`:** orders placed, partly filled and repriced in any order stay within the per-order and daily limits, and never cost more than is booked.
- **`verify/limits.tla.ts`:** the owner sets the day's limit below what's used while price changes wait. Cancels and lower prices still go through, and nothing that books more does. An order is never worth more than what's booked for it, also when two price changes were prepared at the same price.
- **`verify/practice.tla.ts`:** the owner goes from practice to real money and back on one day, also while an order is on its way. What's used is each money's own, and real orders stay within the day's limit.

## What's not verified yet

Everything above is tested against an emulator of E.SUN's simulation server (`test/emulator/`), checked against recorded answers of the real one, and the whole server runs against it in Cloudflare's local runtime (`test/e2e/`), as does the command for your own computer (`test/local/`). Not known yet:
- whether E.SUN takes the requests and the stream from the command for your own computer as it took those of the probe and the survey. They send the same headers, but with Node's `https` and `ws` instead of `fetch` and `WebSocket`;
- how long a login token lasts, and how an expired one is refused;
- how orders behave in trading hours: price changes, partial cancels and fills;
- where production differs from the simulation. The simulation doesn't check the IP inside signed orders, for example.

The wire protocol itself is in `src/esun/api.ts` (requests) and `src/esun/sign.ts` (signatures).
