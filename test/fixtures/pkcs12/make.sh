#!/bin/sh
# Regenerates the throwaway PKCS#12 fixtures for test/pkcs12.test.ts. Every key
# and certificate here is fake and made fresh by this script.
# Works with OpenSSL 1.1/3.x/4.x and LibreSSL; OpenSSL 3+ needs -legacy for RC2 and 3DES.
set -eu
cd "$(dirname "$0")"

PASS=certpass
LEGACY=""
if openssl pkcs12 -help 2>&1 | grep -q -- "-legacy"; then LEGACY="-legacy"; fi

rm -f ./*.p12 ./*.der ./*.txt ./*.pem

# CA, end-entity certificate signed by it, and a self-signed one with a UTF-8
# name, a serial with the high bit set and a validity past 2050 (GeneralizedTime)
openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key.pem -out ca.cert.pem -days 3650 -subj "/C=TW/O=FakeCA/CN=FakeCA Root" 2>/dev/null
openssl req -new -newkey rsa:2048 -nodes -keyout ee.key.pem -out ee.csr.pem -subj "/C=TW/O=FakeCA/CN=A123456789-00-00" 2>/dev/null
openssl x509 -req -in ee.csr.pem -CA ca.cert.pem -CAkey ca.key.pem -set_serial 0x1A2B3C4D5E6F -days 3650 -out ee.cert.pem 2>/dev/null
openssl req -x509 -newkey rsa:2048 -nodes -keyout alt.key.pem -out alt.cert.pem -days 14610 -utf8 \
  -subj "/C=TW/O=FakeCA/CN=王小明-00-00" -set_serial 0x80112233445566778899 2>/dev/null
# An EC certificate, for the localKeyId fallback when no certificate has an RSA key to compare
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout ec.key.pem -out ec.cert.pem -days 3650 \
  -subj "/C=TW/O=FakeCA/CN=EC Only" 2>/dev/null
rm -f ee.csr.pem
openssl x509 -in ec.cert.pem -outform DER -out ec.cert.der

for id in ca ee alt; do
  if [ "$id" != ca ]; then openssl pkcs8 -topk8 -nocrypt -outform DER -in "$id.key.pem" -out "$id.key.der"; fi
  openssl x509 -in "$id.cert.pem" -outform DER -out "$id.cert.der"
  openssl x509 -in "$id.cert.pem" -noout -serial -startdate -enddate -subject -nameopt RFC2253,-esc_msb > "$id.cert.txt"
done

# The private key alone as PBES2/AES-128 with the HMAC-SHA1 PRF, which openssl pkcs12 can't choose; the test wraps it in a PFX
openssl pkcs8 -topk8 -v2 aes-128-cbc -v2prf hmacWithSHA1 -passout "pass:$PASS" -outform DER -in ee.key.pem -out ee.key.pbes2-sha1.der

p12() {
  out=$1
  shift
  openssl pkcs12 -export -inkey ee.key.pem -in ee.cert.pem -passout "pass:$PASS" -out "$out" "$@"
}

p12 legacy-rc2-3des.p12 $LEGACY -certpbe PBE-SHA1-RC2-40 -keypbe PBE-SHA1-3DES -macalg sha1
p12 legacy-sha256-mac.p12 $LEGACY -certpbe PBE-SHA1-RC2-40 -keypbe PBE-SHA1-3DES -macalg sha256
p12 3des.p12 $LEGACY -certpbe PBE-SHA1-3DES -keypbe PBE-SHA1-3DES -macalg sha1
p12 2des.p12 $LEGACY -certpbe PBE-SHA1-2DES -keypbe PBE-SHA1-2DES -macalg sha1
p12 rc2-128.p12 $LEGACY -certpbe PBE-SHA1-RC2-128 -keypbe PBE-SHA1-RC2-128 -macalg sha1
p12 rc2-40.p12 $LEGACY -certpbe PBE-SHA1-RC2-40 -keypbe PBE-SHA1-RC2-40 -macalg sha1
p12 with-ca.p12 $LEGACY -certpbe PBE-SHA1-RC2-40 -keypbe PBE-SHA1-3DES -macalg sha1 -certfile ca.cert.pem
p12 iter1.p12 $LEGACY -certpbe PBE-SHA1-RC2-40 -keypbe PBE-SHA1-3DES -macalg sha1 -noiter -nomaciter
p12 nomac.p12 $LEGACY -certpbe PBE-SHA1-RC2-40 -keypbe PBE-SHA1-3DES -nomac
p12 noenc.p12 -certpbe NONE -keypbe NONE -macalg sha1
p12 aes256.p12 -certpbe AES-256-CBC -keypbe AES-256-CBC -macalg sha256
p12 aes128-sha1-mac.p12 -certpbe AES-128-CBC -keypbe AES-128-CBC -macalg sha1
p12 aes192.p12 -certpbe AES-192-CBC -keypbe AES-192-CBC -macalg sha256
p12 pbes2-3des.p12 -certpbe DES-EDE3-CBC -keypbe DES-EDE3-CBC -macalg sha256
if openssl pkcs12 -help 2>&1 | grep -q -- "-pbmac1_pbkdf2"; then
  p12 pbmac1.p12 -certpbe AES-256-CBC -keypbe AES-256-CBC -pbmac1_pbkdf2
fi
openssl pkcs12 -export -inkey ee.key.pem -in ee.cert.pem -passout pass: -out empty-password.p12 $LEGACY \
  -certpbe PBE-SHA1-RC2-40 -keypbe PBE-SHA1-3DES -macalg sha1
openssl pkcs12 -export -inkey ee.key.pem -in ee.cert.pem -passout pass: -out empty-password-aes.p12 \
  -certpbe AES-256-CBC -keypbe AES-256-CBC -macalg sha256
openssl pkcs12 -export -inkey alt.key.pem -in alt.cert.pem -passout "pass:$PASS" -out alt-legacy.p12 $LEGACY \
  -certpbe PBE-SHA1-RC2-40 -keypbe PBE-SHA1-3DES -macalg sha1

rm -f ./*.pem
