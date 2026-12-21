#!/bin/zsh
# Reproduce every capture in ../vectors against the fake server (nothing leaves the machine).
# Usage: zsh capture-all.sh <path/to/trade-core.darwin-arm64.node> <outdir> [certdir]
# - starts proxy-sink (18099, forwards only to 127.0.0.1:18080) and fake-server (18080)
# - makes a throwaway cert if certdir has none, patches a copy of the core for the
#   market-data step (see patch-fugle-url.py), runs all scenarios, stops both servers.
set -e
HERE=${0:A:h}
CORE=${1:?core .node}; OUT=${2:?outdir}; CERT=${3:-$OUT/cert1}
mkdir -p $OUT; OUT=${OUT:A}; CERT=${CERT:A}
source $HERE/env.sh
[ -f $CERT/legacy.p12 ] || sh $HERE/make-cert.sh $CERT >/dev/null
rm -f $OUT/requests.jsonl $OUT/sink.log
cp $HERE/responses-realistic.json $OUT/responses.json
$NODE $HERE/proxy-sink.mjs --port $SINK_PORT --log $OUT/sink.log --allow 18080 2>/dev/null &
SINK=$!
$NODE $HERE/fake-server.mjs --port 18080 --log $OUT/requests.jsonl --responses $OUT/responses.json 2>/dev/null &
FAKE=$!
trap "kill $SINK $FAKE 2>/dev/null" EXIT
sleep 0.7
PATCHED=$OUT/core-local.node
python3 -I $HERE/patch-fugle-url.py $CORE $PATCHED >/dev/null && codesign -f -s - $PATCHED 2>/dev/null
API=http://127.0.0.1:18080/api/v1
ORD='{"apCode":"1","trade":"0","buySell":"B","stockNo":"2884","quantity":"1","priceFlag":"0","price":"30.5","bsFlag":"R"}'
ORD_ODD='{"apCode":"5","trade":"0","buySell":"S","stockNo":"2884","quantity":"300","priceFlag":"4","price":"","bsFlag":"R"}'
OR='{"apCode":"1","workDate":"20241231","ordStatus":"2","trade":"0","buySell":"B","stockNo":"2884","orgQty":"2","priceFlag":"0","odPrice":"30.5","bsFlag":"R","ordNo":"A0001","preOrdNo":"00000"}'
run() { $NODE $HERE/run.mjs --core $1 --api $API --cert $CERT/legacy.p12 --certpass certpass --aid A123456789 --key fakekey --secret fakesecret --sdktype $2 -- "${@:3}"; }
{
run $CORE trade getCertInfo getWsUrl getMarketdataRestUrl getMarketdataWsUrl 'login:["A123456789","fakepw"]' getWsUrl \
  getOrderResults 'getOrderResultHistory:["2024-01-01","2024-01-31","0"]' 'getTransactions:["0d"]' 'getTransactions:["3d"]' 'getTransactions:["1m"]' 'getTransactions:["3m"]' \
  'getTransactionsByDate:["2024-01-01","2024-01-31"]' getInventories getBalance getTradeStatus getMarketStatus getMachineTime getSettlements getKeyInfo \
  'getVolumePerUnit:["2330"]' 'getVolumePerUnit:["9999"]' \
  "order:[$ORD,\"memo1\"]" "order:[$ORD]" "order:[$ORD_ODD,\"odd\"]" "modifyVolume:[$OR,1]" "modifyVolume:[$OR,0]" "modifyPrice:[$OR,31.25,\"0\"]" "modifyPrice:[$OR,null,\"2\"]"
run $PATCHED marketdata 'login:["A123456789","fakepw"]' exchangeRealtimeToken getMarketdataRestUrl getMarketdataWsUrl
} > $OUT/sdk-results.jsonl
echo "captured $(wc -l < $OUT/requests.jsonl) requests -> $OUT/requests.jsonl; SDK results -> $OUT/sdk-results.jsonl"
if grep -q 'LEAK' $OUT/sink.log 2>/dev/null; then echo 'SINK REFUSED SOMETHING:'; grep -A3 LEAK $OUT/sink.log; else echo 'sink: no leak attempts'; fi
rm -f $PATCHED
