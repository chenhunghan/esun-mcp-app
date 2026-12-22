# E.SUN trading SDK core: wire protocol

Reverse-engineered from `@esun/trade-core` 2.2.0 (`trade-core.darwin-arm64.node`, the napi-rs Rust core shipped inside `@esun/trade` 2.2.0 and `@esun/marketdata` 2.2.0, MIT, © 2022 Fortuna Intelligence Co., Ltd.). All observations come from driving the real native core against a local fake server (`harness/`), plus disassembly of the unstripped darwin-arm64 build. No real E.SUN or Fugle host was contacted (see "Safety record" at the end).

Confidence labels used below:

- **[verified]**: observed on the wire and re-derived independently (OpenSSL and/or the TypeScript in `ts/`, test `ts/test/vectors.test.ts`).
- **[observed]**: seen on the wire or in the SDK's output, not re-derived.
- **[inferred]**: from disassembly, strings or a small number of probes; plausible but not exhaustively tested.

The fake values used throughout: account/national ID `A123456789`, password `fakepw`, API key `fakekey`, API secret `fakesecret`, cert password `certpass`, login token `TOK123`, login IP `1.2.3.4`.

## 1. Summary

- Plain HTTPS + JSON REST against `<apiurl>` (production `https://esuntradingapi.esunsec.com.tw/api/v1`, simulation `https://esuntradingapi-simulation.esunsec.com.tw/api/v1`). HTTP/1.1 via reqwest (blocking), rustls with a bundled webpki root store, honours `HTTP(S)_PROXY`/`ALL_PROXY` even for 127.0.0.1.
- **Login is not signed**: `POST /User/Login` with `{"account","password"}` and the API key header. It returns a bearer token. **[verified]**
- **Every other call** carries `Authorization: Bearer <token>` plus an HMAC-SHA256 signature over `apiKey + timestamp + nonce + path + body`, keyed with the API secret, hex-encoded. **[verified]**
- **The certificate is only used for orders** (order, modifyPrice, modifyVolume): the request body holds a pipe-free `_`-joined "plaintext" and a CMS SignedData (SHA-1/RSA, content = UTF-16LE plaintext, attached, no signed attributes), base64. RSA PKCS#1 v1.5 is deterministic, so the TS port reproduces the SDK's bytes exactly. **[verified]**
- The certificate is also checked locally at login (must load, must not be expired, CN must start with the `nationalID` the server returns). These checks are client-side only; the server never sees the cert at login. **[observed]**
- WebSocket: `getWsUrl()` = apiurl with `http`→`ws`, plus `/ws?token=<login token>`. `convertWsObject` is plain JSON field renaming (no crypto). **[observed]**
- Market data: `POST /RealtimeUsage/SdkToken` (signed) returns `{provider, payload}`, which the core posts unchanged to `https://api.fugle.tw/marketdata/v1.0/auth/sdk-token` (no auth headers); Fugle's JSON reply is returned as-is. **[observed]**

## 2. Transport and common headers

The base URL is used verbatim: request URL = `apiurl + path` (a trailing `/` in apiurl produces `//`). All header names are lowercase on the wire (reqwest/hyper). No `User-Agent` header is sent. reqwest adds `accept: */*` and `host`.

SDK identification headers, sent on **every** request to `<apiurl>` (including login) **[observed]**:

| header | value | source |
|---|---|---|
| `vendor` | `FG` | hard-coded |
| `platform` | `javascript` | hard-coded in this build (not derived from `sdkType`; the Python wheel's core is a separate build and was not run) |
| `sdk_type` and `sdktype` | `sdkType` constructor argument: `trade` (`@esun/trade`) or `marketdata` (`@esun/marketdata`) | sent twice, with and without underscore |
| `sdk_version` and `sdkversion` | `2.2.0` | hard-coded |

Header order as emitted (relevant only for fingerprinting):

- Login: `key, vendor, platform, sdk_type, sdktype, sdk_version, sdkversion, content-type, content-length, accept, host`
- Signed GET: `key, signature, timestamp, nonce, vendor, platform, sdk_type, sdktype, sdk_version, sdkversion, authorization, accept, host`
- Signed POST: `content_type, key, signature, timestamp, nonce, vendor, platform, sdk_type, sdktype, sdk_version, sdkversion, authorization, content-length, accept, host`

Note the quirk: signed POSTs send a header literally named **`content_type: application/json`** (underscore) and **no** real `Content-Type`. Login sends a real `content-type: application/json`. **[observed]**

Body JSON key order is not stable (Rust `HashMap`): e.g. login was seen both as `{"account":…,"password":…}` and `{"password":…,"account":…}`. The server therefore cannot depend on key order; the HMAC covers whatever bytes are sent. **[observed]**

## 3. Request signing (all calls except login)

```
timestamp = Unix time in seconds (UTC), decimal            e.g. "1797861517"
nonce     = 10 random chars from [A-Za-z0-9]               e.g. "ABk8WfseZJ"
path      = request path relative to apiurl, WITHOUT query  e.g. "/inventory/transactions"
body      = exact request body string, "" for GET
signature = lowercase hex( HMAC-SHA256( key = UTF-8(apiSecret),
                                        msg = UTF-8(apiKey + timestamp + nonce + path + body) ) )
headers   = key: apiKey, signature, timestamp, nonce, authorization: "Bearer " + token, + SDK headers
```

**[verified]** on all 22 signed requests in `vectors/requests.jsonl` (Python brute force first, then `ts/src/sign.ts`). Checked that:

- `path` is relative to the configured apiurl, not a fixed `/api/v1` strip: with apiurl `http://127.0.0.1:18080/other/base` the signed path was `/inventory/inventories`.
- The query string is not signed (`/inventory/transactions?queryType=2` signs `/inventory/transactions`).
- The body is signed for POST (`/RealtimeUsage/SdkToken` with body `{}`; order bodies).

Example (from `vectors/requests.jsonl`): key `fakekey`, secret `fakesecret`, timestamp `1797861517`, nonce `ABk8WfseZJ`, path `/trade/orderResult`, body `""` → `8cf3711d4765611fae8e6ba235f38ecefd09db241ac9e6dc78445e31b8bd5fd3`.

Unknown: whether the server enforces a timestamp window or nonce uniqueness (cannot be tested offline).

## 4. Login and session lifecycle

### 4.1 Constructor (no network)

`new CoreSdk(apiurl, sdkType, aid, certPath, certPass, key, secret)` stores everything. The `.p12` is read lazily (on `getCertInfo`, `login` and order calls). **[observed]**

### 4.2 `login(account, password)`

Local checks first **[observed]**:

1. Load the PKCS#12 (`C00000` not found / open failed / permission, `C00002` certs error, `C00003` wrong password, `C00001`/`C00004` key errors).
2. Cert expired → `C00005: Cert is expired in 2021-01-01 08:00:00 +08:00, …` (notAfter rendered in UTC+8). No request is sent.

Request **[verified]**:

```
POST {apiurl}/User/Login
key: fakekey
vendor: FG
platform: javascript
sdk_type: trade
sdktype: trade
sdk_version: 2.2.0
sdkversion: 2.2.0
content-type: application/json

{"account":"A123456789","password":"fakepw"}
```

No signature, timestamp, nonce or certificate material. The `aid` constructor argument is not sent; the JS wrapper passes `aid` as `account` too.

Response (status 2xx) parsed as untyped JSON **[observed]**:

```json
{"data": {"token": "TOK123", "nationalID": "A123456789", "ip": "1.2.3.4",
          "volumeUnitNot1000Mapping": {"9999": 100}}}
```

- `data.token` (string, required; missing → panic, process abort) → bearer token for all later calls and the WebSocket URL.
- `data.nationalID` (string, required) → the cert's subject CN must **start with** it (`A123456789-00-00` and `A123456789X` pass; `XYZA123456789`, `A12345678`, `" A123456789"`, a CN-less cert with `serialNumber=A123456789` fail) → otherwise `A00003: Cert and User ID not match`. Case-sensitive. **[observed]**
- `data.ip` (string, optional; default `""`) → copied into every order plaintext (field 18). Presumably the client's public IP as the server sees it. **[observed]**
- `data.acct` (string, optional; default `""`) → field 2 of every order plaintext. The real server sends the 11-digit account and refuses an order without it: HTTP 400 `AW00001: Parameter error`. An order with another number gets the same answer. The captures in `vectors/` predate this and leave it empty. **[verified against simulation, 2026-12-22]**
- `data.volumeUnitNot1000Mapping` (optional object of stockNo → integer) → per-stock shares-per-lot table used by `getVolumePerUnit` and quantity conversions; default 1000. Values must be JSON integers (string `"100"` → panic). **[observed]**
- Non-2xx response: if the body is `{"error":{"code":…,"message":…}}` the call fails with `"<code>: <message>"`; otherwise the core panics (aborting the host process). **[observed]**

No refresh, logout or expiry handling exists in the core: a new `login` simply replaces the token. Calls before login fail locally with `": Must login first"`. **[observed]**

## 5. Read-only queries

All are signed GETs (section 3) with no body. Response envelope: `{"data": …}`. On non-2xx with `{"error":{"code","message"}}` → error `"<code>: <message>"`; on non-2xx without it → panic; on a 2xx body that does not match the expected shape → `A00004: response error` (with `ESUN_DEBUG=true` the core prints `response = <body>` and `err = <serde error>`). **[observed]**

The core deserialises the server JSON into typed structs and re-serialises with renamed fields; the "server field" names below are what the server must send (discovered with `harness/discover.py`, which grows the response until serde stops complaining), the "SDK output" names are what `@esun/trade` returns. All server values are strings unless a type is given. **[observed]** for field names; real value formats are **[inferred]** from names and serde types.

| method | request | server response `data` | SDK output changes |
|---|---|---|---|
| `getOrderResults()` | `GET /trade/orderResult` | `orderResults: [{workdate, orddate, ordtime, ordstatus, ordno, preordno, stockno, buysell, apcode, priceflag, trade, odprice, orgqty, matqty, celqty, celable, errcode, errmsg, avgPrice, bsFlag, memo}]` | camelCase (`workDate`, `ordNo`, `preOrdNo`, `stockNo`, `buySell`, `apCode`, `priceFlag`, `odPrice`, `errCode`, …); `odPrice`, `avgPrice`, `orgQty`, `matQty`, `celQty` become numbers (must parse as float, else panic); adds `orgQtyShare/matQtyShare/celQtyShare` (see 5.1) |
| `getOrderResultHistory(start, end, market="0")` | `GET /trade/orderResultHistory?market=<m>&queryStarted=<yyyy-MM-dd>&queryEnded=<yyyy-MM-dd>` | `orderResultHistory: [{ackDate, ordDate, ordTime, etype, ordNo, stockNo, market, buysell, trade, odPrice, orgQty, matQty, celQty, delStatus, avgPrice, bsFlag, priceNew, memo}]` | output `{ackDate, ordDate, ordTime, apCode, priceFlag, ordNo, stockNo, buySell, trade, odPrice, orgQty, matQty, celQty, orgQtyShare, matQtyShare, celQtyShare, celable, avgPrice, bsFlag, memo}`; see 5.1. `ordTime` must be ≥ 4 chars (sliced; else panic) |
| `getTransactions(range)` | `GET /inventory/transactions?…` (5.2) | `matsums: [{bs, cDate, cost, make, makePer, priceAvg, priceQty, qty, recv, stkNa, stkNo, stype, tDate, trade, matdats: [{bs, cDate, dbFee, fee, make, makePer, orderNo, payn, price, priceQty, qty, sType, stkNa, stkNo, tDate, tax, taxg, trade, memo}]}]` | `matSums`, `matDats`, `bs`→`buySell`, `stype`→`sType`, `payn`→`payN`, `taxg`→`taxG`; adds `tTime: ""` to each matDat; the JS wrapper renames `memo`→`userDef` |
| `getTransactionsByDate(start, end)` | `GET /inventory/transactions?queryType=0&queryStarted=<start>&queryEnded=<end>` | as above | as above. Dates must be `yyyy-MM-dd` (`A00006`) |
| `getInventories()` | `GET /inventory/inventories` | `stksums: [{costQty, costSum, makeAPer, makeASum, priceAvg, priceEvn, priceMkt, priceNow, priceQtySum, qtyB, qtyBm, qtyC, qtyL, qtyS, qtySm, recVaSum, stkNa, stkNo, stype, trade, valueMkt, valueNow, stkdats: [{bs, costr, fee, makeA, makeAPer, ordno, payn, price, priceEvn, qty, qtyc, qtyh, qtyr, tDate, tax, taxg, trade, ttime, valueMkt, valueNow, memo}]}]` | `stkSums`, `stkDats`, `stype`→`sType`, `bs`→`buySell`, `costr`→`costR`, `ordno`→`ordNo`, `payn`→`payN`, `qtyc/qtyh/qtyr`→`qtyC/qtyH/qtyR`, `taxg`→`taxG`, `ttime`→`tTime`; adds `apCode: ""` to each stkSum (source unknown) |
| `getBalance()` | `GET /user/BankBalance` | `{availableBalance: i64, exchangeBalance: i64, stockPreSaveAmount: i64, isLatestData: bool, updatedAt: i64}` | unchanged (floats rejected) |
| `getTradeStatus()` | `GET /user/TradeStatus` | `{tradeLimit: int, marginLimit: int, shortLimit: int, dayTradeCode, marginCode, shortCode}` | unchanged |
| `getMarketStatus()` | `GET /util/MarketTime` | `{isTradingDay: bool, lastTradingDay, nextTradingDay}` | unchanged |
| `getMachineTime()` | `GET /util/machineTime` | `{time}` | unchanged |
| `getSettlements()` | `GET /inventory/settlements` | `settlements: [{cdate, date, price}]` | `cdate`→`cDate` |
| `getKeyInfo()` | `GET /user/KeyInfo` | `{apiKey, apiKeyMemo, apiKeyName, createdAt: {nanos: int, seconds: int}, scope, status: int}` | unchanged |
| `getCertInfo()` | local only | — | `{"serial": "<hex upper>", "isValid": bool, "notAfter": <unix s>, "cn": "<subject CN>"}` (not wrapped in `data`) |
| `getVolumePerUnit(stockNo)` | local only | — | `volumeUnitNot1000Mapping[stockNo]` from login, else `1000` |
| `getWsUrl()` | local only | — | section 7 |

### 5.1 Quantity and apCode conversions (client-side, `data_model.rs`)

Let `unit = getVolumePerUnit(stockNo)` (default 1000). **[observed]** unless marked.

- `getOrderResults`: for `apcode` 1 (and presumably 2) the server's `orgqty/matqty/celqty` are lots: `xQty = lots`, `xQtyShare = lots * unit`. For odd-lot apCodes (observed 5; 3 and 4 **[inferred]** same) they are shares: `xQtyShare = shares`, `xQty = shares / unit` (300 shares of a 100-share stock → `orgQty 3.0`).
- `getOrderResultHistory`: the server sends no apCode; the core derives it: `etype == "0"` → `apCode "1"` (quantities are lots); any other `etype` → odd lot, quantities are shares, and `apCode "3"` if `13:40 <= HH:MM(ordTime) <= 14:30` else `"5"` (boundaries probed: 13:39:59 → 5, 13:40:00 → 3, 14:30:00 → 3, 14:35 → 5). `celable = delStatus`. `priceFlag` was `"0"` in every probe (inputs `priceNew` 0/1/2/4 and `odPrice` 0 did not change it; derivation **unknown**).

### 5.2 `getTransactions(range)` date windows

`range` is lower-cased and must be `0d|3d|1m|3m` (else `A00005`). Dates come from `Utc::now()` with a **zero offset** (i.e. the UTC calendar date, not Taiwan's; before 08:00 Taiwan time "today" is yesterday) **[observed in disassembly + probes]**:

| range | query |
|---|---|
| `0d` | `queryType=0&queryStarted=<today>&queryEnded=<today>` |
| `3d` | `queryType=2` (no dates; server decides) |
| `1m` | `queryType=0&queryStarted=<today minus 1 calendar month>&queryEnded=<today minus 1 day>` (`checked_sub_months`) |
| `3m` | `queryType=0&queryStarted=<today minus 3 months>&queryEnded=<today minus 1 day>` |

## 6. Orders (`order`, `modifyVolume`, `modifyPrice`)

### 6.1 Requests

| method | request | body |
|---|---|---|
| `order(o, memo?)` | signed `POST /trade/order` | `{"memo": memo ?? "", "plaintext": P, "signature": S}` |
| `modifyVolume(r, celQty)` | signed `POST /trade/modifyVolume` | `{"plaintext": P, "signature": S}` |
| `modifyPrice(r, newPrice?, newPriceFlag?)` | signed `POST /trade/modifyPrice` | `{"plaintext": P, "signature": S}` |

The HMAC covers the whole JSON body (section 3). **[verified]**

### 6.2 Plaintext P **[verified]** (rebuilt for all 7 captured order/modify requests)

19 fields joined by `_` (no escaping; values containing `_` would break it):

| # | field | order | modifyVolume | modifyPrice |
|---|---|---|---|---|
| 0 | `FAJ` | const | const | const |
| 1 | `S` | const | const | const |
| 2 | acct | `data.acct` from login (empty if absent) | same | same |
| 3 | workDate | `0` | r.workDate | r.workDate |
| 4 | ordStatus | `0` | r.ordStatus | r.ordStatus |
| 5 | function | `N` | `D` if celQty == 0 (delete), else `C` | `P` |
| 6 | apCode | o.apCode | r.apCode | r.apCode |
| 7 | trade | o.trade | r.trade | r.trade |
| 8 | buySell | o.buySell | r.buySell | r.buySell |
| 9 | stockNo | o.stockNo | r.stockNo | r.stockNo |
| 10 | quantity | o.quantity (verbatim string; lots for apCode 1/2, shares for 3/4/5) | r.orgQty | r.orgQty |
| 11 | celQty | `0` | celQty (units to cancel) | `0` |
| 12 | priceFlag | o.priceFlag | r.priceFlag | newPriceFlag ?? r.priceFlag |
| 13 | price | o.price (`""` for non-limit) | r.odPrice | r.odPrice |
| 14 | newPrice | `0` | `0` | newPrice (Rust f64 Display: `31.25`, `31.0`→`31`) or r.odPrice when null |
| 15 | bsFlag | o.bsFlag | r.bsFlag | r.bsFlag |
| 16 | ordNo | `0` | r.ordNo, or r.preOrdNo when that's empty | same |
| 17 | time | `yyyyMMddHHmmssSSS` in the **host's local time zone** (TZ=UTC, Asia/Taipei and America/New_York gave three different values) | same | same |
| 18 | ip | `data.ip` from login (empty if absent) | same | same |

Example (no `acct` in the fake login): `FAJ_S__0_0_N_1_0_B_2884_1_0_0_30.5_0_R_0_20261221155926176_1.2.3.4`.

The binary holds the template fragments `FA`, `J`, `_S__`, `0_0_N_`, `__0_`, `C`, `D`, `P_` (`J` = JavaScript; other builds may use another letter **[inferred]**). The server most likely re-parses P and compares it with its own view of the order, so `time` should be Taiwan time in a port (real users run the SDK in UTC+8).

### 6.3 Signature S **[verified byte-for-byte]**

Base64 (standard, padded) of a DER CMS `ContentInfo`:

```
ContentInfo {
  contentType  1.2.840.113549.1.7.2 (signedData)
  [0] SignedData {
    version 1
    digestAlgorithms SET { { sha1 (1.3.14.3.2.26), NULL } }
    encapContentInfo { id-data (1.2.840.113549.1.7.1), [0] OCTET STRING = UTF-16LE(P) }   -- attached
    [0] certificates: the signer certificate only (no chain)
    signerInfos SET { SignerInfo {
      version 1
      sid issuerAndSerialNumber (issuer Name and serial copied from the cert)
      digestAlgorithm { sha1, NULL }
      -- no signedAttrs
      signatureAlgorithm { rsaEncryption (1.2.840.113549.1.1.1), NULL }
      signature OCTET STRING = RSASSA-PKCS1-v1_5( SHA-1( UTF-16LE(P) ) )
      -- no unsignedAttrs (despite time_stamp_token code being linked)
    } }
  }
}
```

Re-derived three ways: `openssl pkeyutl -verifyrecover` on the captured signature yields DigestInfo(SHA-1) = SHA-1 of the UTF-16LE plaintext; and `ts/src/cms.ts` (WebCrypto `RSASSA-PKCS1-v1_5`/`SHA-1`, hand-written DER) reproduces all 7 captured `signature` values byte-for-byte from the plaintext, the PKCS#8 key and the cert. (`openssl cms -sign -noattr` produces the same signature but omits the NULL algorithm parameters, so its DER differs.)

### 6.4 Client-side validation (error codes, before any request) **[observed]**

- `O00001` apCode ∉ {1,2,3,4,5}; `O00002` buySell ∉ {B,S}; `O00003` trade invalid (accepted: `0`, `3`, `4`, `A`, `9`); `O00004` priceFlag invalid (0–4); `O00005` bsFlag ∉ {R,I,F}.
- `O00006` quantity not an integer; `O00007` ≤ 0; `O00008` common lot (apCode 1/2) > 499; `O00009` odd lot (3/5) > 999; `O00010` > 499000; `O00011` Emg (apCode 4) not a multiple of 1000 when ≥ 1000.
- `O00012` after-market fixed-price (apCode 2) priceFlag must be `0`, and its price must be empty (`price "30"` with apCode 2 → `O00014`); `O00013` price not a float; `O00014` price must be empty unless priceFlag is `0` (limit) — market/limit-up/limit-down/flat orders send `price ""`; `O00016` Emg (apCode 4) trade must be cash (`0`); `O00015` (from strings, not triggered) Emg priceFlag must be limit. `O00010` (> 499000) was not triggered either.
- modifyPrice: `O00017` bsFlag must be ROD; `O00018` market-price orders cannot be changed; `O00019` cannot change to market price; `O00020` same priceFlag; `O00021` same price.
- modifyVolume/modifyPrice: `orgQty` must be an integer string (`"2.0"` → `O00006`). The JS wrapper multiplies odd-lot quantities by `getVolumePerUnit` before calling (`placed-order.js`).

### 6.5 Responses **[observed]**

- order: `data: {ordDate, ordTime, ordType, ordno, retcode, retmsg, workDate}` → output `ordNo`, `retCode`, `retMsg` (others unchanged).
- modifyVolume / modifyPrice: `data: {ordDate, ordTime, retcode, retmsg}` → `retCode`, `retMsg`.

Whether a business rejection arrives as HTTP error + `error` envelope or as 2xx with a non-zero `retcode` is **unknown**.

## 7. WebSocket (order/fill push)

`getWsUrl()` = apiurl with the leading `http` replaced by `ws` (so `https`→`wss`) + `/ws?token=` + login token, e.g. `wss://esuntradingapi.esunsec.com.tw/api/v1/ws?token=TOK123` (empty token before login). The SDK connects with a plain `ws` client: no extra headers, no subscribe message; every received text frame goes through `convertWsObject`. **[observed]**

`convertWsObject(input)` **[observed]**: plain JSON reshaping, no decoding or decryption.

1. Parse `input` as `{"data": WebsocketResult}` where WebsocketResult is `{"$type": string, "$value": string}` (or a 2-element array). Missing `data` → panic (process abort). `$type` is ignored.
2. If the `$value` **string contains** the substring `ACK` anywhere → parse `$value` as JSON AckObject; else if it contains `MAT` → MatObject; else `W00001: Bad format`. (A MAT message whose text happens to contain `ACK` is misrouted and panics.)
3. Re-serialise with renamed fields:

ACK (`$value` must contain all of): `Kind, WorkDate, RetDate, RetTime, OrdType, OrdNo, OrgPreOrdNo, StkNo, ApCode, BuySell, Trade, PriceFlag, OdPrice, OrgQty, MatQty, CelQty, CelType, ErrCode, ErrMsg, Act, BfQty, AfQty, BsFlag` (all strings) → `{kind, workDate, retDate, retTime, ordStatus(=OrdType), ordNo, preOrdNo, stockNo, apCode, buySell, trade, priceFlag, odPrice, orgQty, matQty, celQty, celType, errCode, errMsg, action(=Act), beforeQty(=BfQty), afterQty(=AfQty), bsFlag}`. If `OrdType == "1"` (pre-order) then `ordNo = ""` and `preOrdNo = OrdNo`; otherwise `ordNo = OrdNo`, `preOrdNo = OrgPreOrdNo`.

MAT: `Kind, OrdNo, StkNo, ApCode, BuySell, Trade, MatTime, MatPrice, MatQty, PayPrice, MktSeqNum` (strings) → `{kind, ordNo, stockNo, apCode, buySell, trade, matTime, matPrice, matQty, payPrice, mktSeqNum}`.

Null is accepted for three ACK fields only: `ErrMsg` and `BsFlag` become `""`, `ErrCode` stays null. No field may be missing, and no MAT field may be null. **[observed]**

`kind` is copied from `Kind`. The field list was recovered with lldb (`harness/ws-fields.py`). Samples: `vectors/ws.jsonl`.

What the simulation sends **[verified against simulation, 2026-12-22]**: `$type` is `WebSocketManager.Common.Message` and the data's is `System.String`. The greeting has `messageType` 2 and a 36-character id; orders have 0. ACKs also carry `OrgRequestNo` and `RequestNo` (8 digits). A new order is Act `O`, a full cancel Act `C` with CelType 2. For a pre-order `OrdNo` is its pre-order number, `OrgPreOrdNo` and `ErrCode` are empty and `ErrMsg` is null. For an emerging-board order `BsFlag` is null.

## 8. Market-data token exchange (`@esun/marketdata`)

`getMarketdataRestUrl()` = `https://api.fugle.tw/marketdata`, `getMarketdataWsUrl()` = `wss://api.fugle.tw/marketdata` (hard-coded constants). **[observed]**

`exchangeRealtimeToken()` **[observed]** (captured with a copy of the core whose Fugle URL was rewritten to localhost, `harness/patch-fugle-url.py`):

1. Signed `POST {apiurl}/RealtimeUsage/SdkToken`, body `{}` (headers as section 2, `sdk_type: marketdata` when called from `@esun/marketdata`).
2. Response is **not** wrapped in `data`: `{"provider": "...", "payload": "..."}` (a 2-element array is also accepted). A `data` wrapper → `A00004`.
3. `POST https://api.fugle.tw/marketdata/v1.0/auth/sdk-token` with `content-type: application/json` and body `{"provider": …, "payload": …}` (the two values copied; no key, token or signature headers).
4. Fugle's JSON body is returned unchanged (`{"token":"MDTOKEN"}` in the test). `@esun/marketdata` then sends `.token` as the `X-SDK-TOKEN` header on Fugle REST calls; on the WebSocket it sends `{"event":"auth","data":{"sdkToken":…}}` after connecting (read from the SDK's `lib/websocket/client.js`). Failure → `A00007: cannot exchange marketdata token error`.

## 9. Certificate requirements

- PKCS#12 file with an RSA key. **Only legacy PKCS#12 PBE is supported** **[observed]**: certs bag `PBE-SHA1-RC2-40` or `PBE-SHA1-3DES` (or unencrypted), key bag `PBE-SHA1-3DES` or `PBE-SHA1-RC2-40`; MAC SHA-1 or SHA-256 both fine. OpenSSL 3+ default (PBES2/AES-256-CBC) fails: AES certs bag → `C00002: certs error`, AES key bag → `C00003: cert password may be wrong`. Make test files with `openssl pkcs12 -export -legacy`.
- Subject CN must start with the `nationalID` returned by login (section 4.2). Nothing else in the subject is checked; self-signed certs are accepted by the core (the server's checks on the CMS certificate are **unknown**, presumably it must chain to TWCA and match the account).
- Must not be expired at login (`notAfter` vs now).

## 10. Error codes (from the binary's strings, with what triggers them)

| code | message | trigger |
|---|---|---|
| C00000 | cert file not found; path in your config file is: …, please check / cert file open failed / cert file permission denied | `.p12` access |
| C00001 | key error | |
| C00002 | certs error | bad PKCS#12, wrong cert pass for the cert bag, AES-encrypted cert bag |
| C00003 | cert password may be wrong | key bag decryption |
| C00004 | load keys error | |
| C00005 | Cert is expired in <notAfter +08:00>, you may need to renew certificate or apply new certificate | login |
| A00001 / A00002 | response parse Error, use env variable "ESUN_DEBUG=true" … | non-JSON body; which of GET/POST maps to which code is **[inferred]** from `GetParseError`/`PostParseError` |
| A00003 | Cert and User ID not match | CN vs nationalID |
| A00004 | response error | 2xx body of wrong shape |
| A00005 | parameter should be 0d\|3d\|1m\|3m | getTransactions |
| A00006 | date format error, date should be formatted as yyyy-MM-dd | by-date queries |
| A00007 | cannot exchange marketdata token error … | exchangeRealtimeToken |
| O00001–O00021 | order validation | section 6.4 |
| W00001 | Bad format | convertWsObject |
| `<code>: <message>` | from server `{"error":{"code","message"}}` on non-2xx | any call |
| `: Must login first` | | any signed call before login |

Error enum names also present: `ReqwestError, SerdeError, TradingError, PostParseError, GetParseError, CertNameAndPersonalIDNotMatchError, ParseResponseError, TransactionParamError, DateFormatError, ExchangeMarketdataTokenError, CertExpiredError, PriceFormatError, OrderObjectError`. Several malformed-but-2xx responses (missing `data.token`, non-integer `volumeUnitNot1000Mapping`, non-numeric quantities, non-2xx without an `error` envelope) **panic and abort the Node process** instead of throwing.

## 11. Still unknown

- Server-side behaviour: timestamp tolerance, nonce replay checks, token lifetime and expiry error, rate limits, how business rejections are reported, whether `platform`/`sdk_type`/`sdk_version` are validated or merely logged.
- Real response values (formats of dates, times, amounts) — only names and serde types are known.
- The real WebSocket frame format, keep-alive and reconnect expectations.
- `getOrderResultHistory` `priceFlag` derivation; the source of `apCode` in inventories (always `""` in probes).
- Whether the server re-validates the CMS certificate chain, the `ip` field, or the plaintext timestamp against its own clock.
- What the Python wheel's core sends for `platform`/`J` (its `CoreSDK` has no `sdkType` argument). Only the darwin-arm64 Node build was executed; the Linux/Windows builds were not run (same version and strings).
- Fugle's `/v1.0/auth/sdk-token` response fields beyond `token`.

## 12. Safety record

Every run used a `127.0.0.1` apiurl and `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` (and lowercase variants) pointing at `harness/proxy-sink.mjs`, `NO_PROXY` unset. reqwest proxied even 127.0.0.1 traffic, so the sink forwarded only plain-HTTP requests addressed to `127.0.0.1:18080` and refused everything else. Exactly one request was refused: `CONNECT api.fugle.tw:443` from `exchangeRealtimeToken` with the unpatched core (`vectors/sink-refused.log`); the TLS tunnel was never opened, so nothing beyond that CONNECT line left the process, and it never left the machine. All credentials and the certificate are fake and throwaway.

## 13. Notes for a TypeScript / Cloudflare Workers port

`ts/` holds a minimal WebCrypto-only implementation (`src/sign.ts` HMAC, `src/cms.ts` DER + CMS, `src/order.ts` plaintexts, `src/client.ts` login + signed requests + `order`) and `test/vectors.test.ts`, which re-derives every captured HMAC, reproduces every captured CMS signature byte-for-byte, rebuilds every captured order plaintext, and checks the client's login + `getInventories` requests against the captured ones. Run: `node research/ts/test/vectors.test.ts` (Node ≥ 23 runs `.ts` directly).

Port-specific points:

- Read-only use needs only API key, secret, account and password: no certificate is involved on the wire before an order. The local CN/expiry checks can be skipped or reimplemented.
- Orders need the RSA key in a form WebCrypto can import (PKCS#8). Real E.SUN `.p12` files use legacy PBE (RC2-40/3DES with SHA-1 KDF), which WebCrypto cannot decrypt: either convert once (`openssl pkcs12 -legacy -nodes`), or add a small pure-JS PKCS#12 decoder (PKCS#12 KDF + 3DES + RC2; pkijs does not cover RC2/3DES PBE, node-forge does but is large).
- Send POST bodies as bytes (`Uint8Array`), not strings: a string body makes `fetch` add `content-type: text/plain;charset=UTF-8`, which the official SDK never sends on signed POSTs. Header names with underscores (`sdk_type`, `content_type`) are legal in `fetch`; whether any proxy in front of E.SUN strips them is unknown (the SDK sends both spellings, perhaps for that reason).
- Use Taiwan time (UTC+8) for the plaintext timestamp, and decide deliberately whether to copy the SDK's UTC-date quirk for `getTransactions` ranges.
- Fingerprinting: the server can see `vendor`, `platform`, `sdk_type`/`sdktype`, `sdk_version`/`sdkversion`, header order, the absence of `User-Agent`, TLS fingerprint (rustls vs Cloudflare's), source IP (Cloudflare egress rather than the user's, and it differs from the `ip` the server returned at login, which goes into the signed plaintext), and the `J` in the plaintext.
