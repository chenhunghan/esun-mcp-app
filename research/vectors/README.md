# Vectors (all values fake)

Inputs: account `A123456789`, password `fakepw`, API key `fakekey`, secret `fakesecret`, cert password `certpass`, sdkType `trade` (`marketdata` for the token exchange), apiurl `http://127.0.0.1:18080/api/v1`. `cert1/` holds the throwaway cert, its PKCS#8 key and both `.p12` files.

- `requests.jsonl`: every request the official core sent (raw headers in order, body), with the fake server's response. Produced by `harness/capture-all.sh`.
- `sdk-results.jsonl`: the calls made (in order) and what the core returned; order/modify entries pair 1:1 with the `/trade/*` requests.
- `responses.json`: the responses served.
- `ws.jsonl`: `convertWsObject` inputs and outputs (including error and panic cases).
- `response-shapes-discovered.jsonl`: minimal response shapes found by `harness/discover.py`.
- `sink.log`, `sink-refused.log`: proxy sink logs; the only refused request was `CONNECT api.fugle.tw:443` from an unpatched `exchangeRealtimeToken`.
