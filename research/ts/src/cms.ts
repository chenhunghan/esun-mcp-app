// CMS / PKCS#7 SignedData exactly as the E.SUN core emits it for order/modify requests:
//   - digestAlgorithm sha1 (with explicit NULL params), signatureAlgorithm rsaEncryption (NULL)
//   - encapsulated (attached) content: id-data, OCTET STRING = UTF-16LE(plaintext)
//   - certificates [0]: the signer certificate only
//   - one SignerInfo v1, issuerAndSerialNumber, NO signed or unsigned attributes
//   - signature = RSASSA-PKCS1-v1_5(SHA-1(UTF-16LE(plaintext)))
// Output: base64 of the DER ContentInfo. Uses WebCrypto only.
import { children, concat, explicit0, int, nul, octets, oid, raw, readTlv, seq, set } from './der.ts';

const OID_SIGNED_DATA = '1.2.840.113549.1.7.2';
const OID_DATA = '1.2.840.113549.1.7.1';
const OID_SHA1 = '1.3.14.3.2.26';
const OID_RSA = '1.2.840.113549.1.1.1';

export function utf16le(s: string): Uint8Array {
  const out = new Uint8Array(s.length * 2);
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); out[2 * i] = c & 0xff; out[2 * i + 1] = c >> 8; }
  return out;
}

/** issuer Name DER and serialNumber INTEGER DER, copied byte-for-byte from the certificate. */
export function issuerAndSerial(certDer: Uint8Array): { issuer: Uint8Array; serial: Uint8Array } {
  const cert = readTlv(certDer, 0);
  const tbs = children(certDer, cert)[0];
  const f = children(certDer, tbs);
  const i = f[0].tag === 0xa0 ? 1 : 0; // skip [0] version
  return { serial: raw(certDer, f[i]), issuer: raw(certDer, f[i + 2]) };
}

export async function signOrderPlaintext(plaintext: string, key: CryptoKey, certDer: Uint8Array): Promise<string> {
  const content = utf16le(plaintext);
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, content));
  const { issuer, serial } = issuerAndSerial(certDer);
  const sha1Alg = seq(oid(OID_SHA1), nul());
  const signerInfo = seq(int(1), seq(issuer, serial), sha1Alg, seq(oid(OID_RSA), nul()), octets(sig));
  const signedData = seq(
    int(1),
    set(sha1Alg),
    seq(oid(OID_DATA), explicit0(octets(content))),
    explicit0(certDer), // [0] IMPLICIT CertificateSet: tag a0 wrapping the certificate SEQUENCE
    set(signerInfo),
  );
  return b64(seq(oid(OID_SIGNED_DATA), explicit0(signedData)));
}

/** Import an unencrypted PKCS#8 RSA key (DER) for SHA-1 PKCS#1 v1.5 signing. */
export function importSigningKey(pkcs8Der: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('pkcs8', pkcs8Der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-1' }, false, ['sign']);
}

export function pemToDer(pem: string): Uint8Array {
  return unb64(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''));
}

export function b64(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}
export function unb64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export { concat };
