# Harness: driving the E.SUN native core against a fake server

Everything runs on localhost. The SDK download is never modified; scripts take its paths as arguments.

| file | purpose |
|---|---|
| `env.sh` | `source` it: points `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` (and lowercase) at the sink, unsets `NO_PROXY`, sets `$NODE` |
| `proxy-sink.mjs` | the proxy everything goes through. Forwards only plain-HTTP requests to `127.0.0.1:<--allow ports>`; logs and refuses everything else (e.g. `CONNECT api.fugle.tw:443`) |
| `fake-server.mjs` | fake E.SUN API. Logs each request (method, URL, raw headers in order, body as UTF-8 and base64) as JSONL; answers from a responses JSON re-read on every request |
| `responses-realistic.json` | plausible responses for every endpoint (fake values) |
| `make-cert.sh` | throwaway self-signed RSA cert + `modern.p12` (AES, rejected by the core) and `legacy.p12` (RC2/3DES, accepted) |
| `run.mjs` | loads the `.node` directly and calls `CoreSdk` methods; refuses to run unless apiurl and all proxy vars are localhost |
| `capture-all.sh` | starts sink + fake server, runs every scenario, writes `requests.jsonl`, `sdk-results.jsonl`, `sink.log` |
| `patch-fugle-url.py` | copies the core and rewrites the hard-coded `https://api.fugle.tw/marketdata` to a same-length localhost URL (then `codesign -f -s -`), to capture the market-data token exchange |
| `discover.py` | finds the response JSON shape a method expects by reading serde errors (`ESUN_DEBUG=true`) and patching the fake response until it parses |
| `ws-probe.mjs` | feeds inputs to `convertWsObject`, one child process per input (panics abort the process) |
| `ws-fields.py` | uses `lldb` breakpoints on serde's `missing_field` to recover the WebSocket `$value` field names (the core only says "Bad format") |

## Reproduce

```sh
CORE=<sdk>/package/node_modules/@esun/trade-core/trade-core.darwin-arm64.node   # macOS arm64
cd research/harness

# everything in ../vectors (re-uses ../vectors/cert1 if present)
zsh capture-all.sh $CORE ../vectors ../vectors/cert1

# TypeScript port against those vectors
$NODE ../ts/test/vectors.test.ts ../vectors
```

Interactive use:

```sh
source env.sh
$NODE proxy-sink.mjs --port 18099 --log /tmp/x/sink.log --allow 18080 &
$NODE fake-server.mjs --port 18080 --log /tmp/x/requests.jsonl --responses /tmp/x/responses.json &
ESUN_DEBUG=true $NODE run.mjs --core $CORE --api http://127.0.0.1:18080/api/v1 \
  --cert ../vectors/cert1/legacy.p12 -- 'login:["A123456789","fakepw"]' getInventories
python3 -I discover.py --core $CORE --cert ../vectors/cert1/legacy.p12 --responses /tmp/x/responses.json \
  --method getBalance --path /api/v1/user/BankBalance
$NODE ws-probe.mjs $CORE inputs.json
python3 -I ws-fields.py $NODE $CORE ACK /tmp/x
```

Notes:

- The core uses a blocking reqwest client and **panics** (aborting Node) on several malformed responses; run one risky call per process.
- reqwest sends even `127.0.0.1` traffic through `HTTP_PROXY`, which is why the sink forwards localhost traffic instead of only refusing.
- macOS only: other platforms need their own `.node` and a different code-signing step (or none) for the patched copy.
