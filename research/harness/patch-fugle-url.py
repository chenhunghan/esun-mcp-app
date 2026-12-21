"""Copy the darwin-arm64 core and rewrite its hard-coded Fugle market-data URLs to
same-length localhost URLs, so exchangeRealtimeToken's second request can be captured
by the fake server instead of going to api.fugle.tw. Re-sign ad hoc afterwards:
  python3 -I patch-fugle-url.py <in.node> <out.node> && codesign -f -s - <out.node>
https://api.fugle.tw/marketdata (31) -> http://127.0.0.1:18080/marketda
wss://api.fugle.tw/marketdata   (29) -> ws://127.0.0.1:18080/marketda
"""
import sys
src, dst = sys.argv[1], sys.argv[2]
d = open(src, 'rb').read()
for a, b in [(b'https://api.fugle.tw/marketdata', b'http://127.0.0.1:18080/marketda'),
             (b'wss://api.fugle.tw/marketdata', b'ws://127.0.0.1:18080/marketda')]:
    assert len(a) == len(b) and d.count(a) == 1, (a, d.count(a))
    d = d.replace(a, b)
assert b'api.fugle.tw' not in d
open(dst, 'wb').write(d)
print('patched ->', dst)
