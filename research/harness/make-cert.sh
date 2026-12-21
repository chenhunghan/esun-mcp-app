#!/bin/sh
# Make a throwaway self-signed RSA cert and .p12 files (modern + legacy PKCS#12).
# Usage: sh make-cert.sh <outdir> [subject] [p12pass]
# Default subject puts a fake Taiwanese national ID in CN and serialNumber.
set -e
OUT=${1:?outdir}; SUBJ=${2:-"/C=TW/O=FakeCA/CN=A123456789/serialNumber=A123456789"}; PASS=${3:-certpass}
mkdir -p "$OUT"
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$OUT/key.pem" -out "$OUT/cert.pem" -days 3650 -subj "$SUBJ" -sha256 2>/dev/null
openssl pkcs12 -export -inkey "$OUT/key.pem" -in "$OUT/cert.pem" -out "$OUT/modern.p12" -passout pass:"$PASS" -name fake
openssl pkcs12 -export -legacy -inkey "$OUT/key.pem" -in "$OUT/cert.pem" -out "$OUT/legacy.p12" -passout pass:"$PASS" -name fake 2>/dev/null || \
openssl pkcs12 -export -certpbe PBE-SHA1-RC2-40 -keypbe PBE-SHA1-3DES -macalg sha1 -inkey "$OUT/key.pem" -in "$OUT/cert.pem" -out "$OUT/legacy.p12" -passout pass:"$PASS" -name fake
openssl x509 -in "$OUT/cert.pem" -noout -subject -serial -dates
ls -l "$OUT"
