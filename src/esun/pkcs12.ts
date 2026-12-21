/**
 * Decodes a PKCS#12 (.p12) certificate file into the PKCS#8 private key and the
 * matching certificate. E.SUN's certificates (issued through TWCA) use the
 * legacy PKCS#12 ciphers, RC2-40 and 3DES, which WebCrypto lacks, so those
 * ciphers and the PKCS#12 key derivation are written out here; PBES2/AES files
 * go through WebCrypto. Runs once, when the owner uploads the file.
 */

export interface DecodedCertificate {
  /** Unencrypted PKCS#8 PrivateKeyInfo DER of the RSA key */
  pkcs8: Uint8Array;
  /** DER of the certificate whose public key matches the private key */
  certificate: Uint8Array;
  /** Subject commonName, "" if none */
  subjectCN: string;
  /** Serial number, uppercase hex without a leading 00 sign byte */
  serialHex: string;
  /** Unix ms */
  notBefore: number;
  /** Unix ms */
  notAfter: number;
}

export type Pkcs12ErrorReason = "format" | "password" | "unsupported";

export class Pkcs12Error extends Error {
  readonly reason: Pkcs12ErrorReason;
  constructor(reason: Pkcs12ErrorReason, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "Pkcs12Error";
    this.reason = reason;
  }
}

const formatError = (detail: string, cause?: unknown) =>
  new Pkcs12Error("format", `Not a valid .p12 certificate file (${detail})`, cause === undefined ? undefined : { cause });
const passwordError = () => new Pkcs12Error("password", "Wrong password for this .p12 certificate file");
const unsupported = (what: string) => new Pkcs12Error("unsupported", `This .p12 file uses ${what}, which isn't supported`);

// Way above anything real (2048 is the norm); stops a corrupt count from burning CPU for minutes.
const MAX_ITERATIONS = 1_000_000;

const OID = {
  data: "1.2.840.113549.1.7.1",
  signedData: "1.2.840.113549.1.7.2",
  envelopedData: "1.2.840.113549.1.7.3",
  encryptedData: "1.2.840.113549.1.7.6",
  keyBag: "1.2.840.113549.1.12.10.1.1",
  shroudedKeyBag: "1.2.840.113549.1.12.10.1.2",
  certBag: "1.2.840.113549.1.12.10.1.3",
  safeContentsBag: "1.2.840.113549.1.12.10.1.6",
  x509Certificate: "1.2.840.113549.1.9.22.1",
  localKeyId: "1.2.840.113549.1.9.21",
  rsaEncryption: "1.2.840.113549.1.1.1",
  pbes2: "1.2.840.113549.1.5.13",
  pbkdf2: "1.2.840.113549.1.5.12",
  pbmac1: "1.2.840.113549.1.5.14",
  hmacWithSha1: "1.2.840.113549.2.7",
  desEde3Cbc: "1.2.840.113549.3.7",
  commonName: "2.5.4.3",
} as const;

const PKCS12_PBE: Record<string, { block: "3des" | "rc2"; keyLength: number }> = {
  "1.2.840.113549.1.12.1.3": { block: "3des", keyLength: 24 },
  "1.2.840.113549.1.12.1.4": { block: "3des", keyLength: 16 },
  "1.2.840.113549.1.12.1.5": { block: "rc2", keyLength: 16 },
  "1.2.840.113549.1.12.1.6": { block: "rc2", keyLength: 5 },
};
const HMAC: Record<string, "SHA-1" | "SHA-256"> = {
  "1.2.840.113549.2.7": "SHA-1",
  "1.2.840.113549.2.9": "SHA-256",
};
const AES_CBC: Record<string, number> = {
  "2.16.840.1.101.3.4.1.2": 16,
  "2.16.840.1.101.3.4.1.22": 24,
  "2.16.840.1.101.3.4.1.42": 32,
};


const SEQUENCE = 0x30;
const SET = 0x31;
const INTEGER = 0x02;
const BIT_STRING = 0x03;
const OCTET_STRING = 0x04;
const OBJECT_ID = 0x06;
const CONTEXT_0 = 0xa0;
const CONTEXT_0_PRIMITIVE = 0x80;
const MAX_DEPTH = 40;

interface Tlv {
  buf: Uint8Array;
  tag: number;
  start: number;
  body: number;
  /** End of the contents, before the end-of-contents marker of an indefinite length */
  bodyEnd: number;
  end: number;
  depth: number;
}

function readTlv(buf: Uint8Array, pos: number, limit: number, depth: number): Tlv {
  if (depth > MAX_DEPTH) throw formatError("nested too deeply");
  if (pos + 2 > limit) throw formatError("truncated");
  const tag = buf[pos]!;
  if (tag === 0 || (tag & 0x1f) === 0x1f) throw formatError("unexpected tag");
  let p = pos + 1;
  const first = buf[p++]!;
  if (first === 0x80) {
    if (!(tag & 0x20)) throw formatError("indefinite length on a primitive value");
    let q = p;
    for (;;) {
      if (q + 2 > limit) throw formatError("truncated");
      if (buf[q] === 0 && buf[q + 1] === 0) return { buf, tag, start: pos, body: p, bodyEnd: q, end: q + 2, depth };
      q = readTlv(buf, q, limit, depth + 1).end;
    }
  }
  let len = first;
  if (first > 0x80) {
    const n = first & 0x7f;
    if (n > 4) throw formatError("length too large");
    if (p + n > limit) throw formatError("truncated");
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[p++]!;
  }
  if (len > limit - p) throw formatError("truncated");
  return { buf, tag, start: pos, body: p, bodyEnd: p + len, end: p + len, depth };
}

/** The single value that must fill `buf` exactly. */
function parseWhole(buf: Uint8Array): Tlv {
  const t = readTlv(buf, 0, buf.length, 0);
  if (t.end !== buf.length) throw formatError("trailing data");
  return t;
}

function children(t: Tlv): Tlv[] {
  if (!(t.tag & 0x20)) throw formatError("expected a constructed value");
  const out: Tlv[] = [];
  for (let p = t.body; p < t.bodyEnd; ) {
    const c = readTlv(t.buf, p, t.bodyEnd, t.depth + 1);
    out.push(c);
    p = c.end;
  }
  return out;
}

function expect(t: Tlv | undefined, tag: number, what: string): Tlv {
  if (!t || t.tag !== tag) throw formatError(`expected ${what}`);
  return t;
}

function seq(t: Tlv | undefined, what: string): Tlv[] {
  return children(expect(t, SEQUENCE, what));
}

function contents(t: Tlv): Uint8Array {
  return t.buf.subarray(t.body, t.bodyEnd);
}

function encoded(t: Tlv): Uint8Array {
  return t.buf.subarray(t.start, t.end);
}

/** OCTET STRING contents, joining the pieces of a constructed one. */
function octets(t: Tlv | undefined, what: string, primitiveTag = OCTET_STRING): Uint8Array {
  if (t?.tag === primitiveTag) return contents(t);
  if (t?.tag !== (primitiveTag | 0x20)) throw formatError(`expected ${what}`);
  return concat(children(t).map((c) => octets(c, what)));
}

function explicit0(t: Tlv | undefined, what: string): Tlv {
  const inner = children(expect(t, CONTEXT_0, what));
  if (inner.length !== 1) throw formatError(`expected ${what}`);
  return inner[0]!;
}

function oid(t: Tlv | undefined): string {
  const b = contents(expect(t, OBJECT_ID, "an object identifier"));
  if (b.length === 0 || b.length > 64 || b[b.length - 1]! & 0x80) throw formatError("bad object identifier");
  const arcs: number[] = [];
  let v = 0;
  for (const x of b) {
    if (v === 0 && x === 0x80) throw formatError("bad object identifier");
    v = v * 128 + (x & 0x7f);
    if (v > Number.MAX_SAFE_INTEGER / 128) throw formatError("bad object identifier");
    if (!(x & 0x80)) {
      arcs.push(v);
      v = 0;
    }
  }
  const head = arcs[0]!;
  const top = head < 80 ? Math.floor(head / 40) : 2;
  return [top, head - top * 40, ...arcs.slice(1)].join(".");
}

function smallInt(t: Tlv | undefined, what: string): number {
  const b = contents(expect(t, INTEGER, what));
  if (b.length === 0 || b.length > 6 || b[0]! & 0x80) throw formatError(`bad ${what}`);
  let v = 0;
  for (const x of b) v = v * 256 + x;
  return v;
}

function iterationCount(t: Tlv | undefined): number {
  const n = smallInt(t, "iteration count");
  if (n < 1) throw formatError("bad iteration count");
  if (n > MAX_ITERATIONS) throw unsupported(`an iteration count of ${n}`);
  return n;
}

function algorithm(t: Tlv | undefined, what: string): { oid: string; params: Tlv | undefined } {
  const [id, params] = seq(t, what);
  return { oid: oid(id), params };
}

function stripZeros(b: Uint8Array): Uint8Array {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  return b.subarray(i);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}


interface Hash {
  readonly name: "SHA-1" | "SHA-256";
  /** Output length in bytes */
  readonly u: number;
  digest(data: Uint8Array): Uint8Array;
  /** Applies the hash `times` more times to a digest. */
  iterate(digest: Uint8Array, times: number): Uint8Array;
}

function sha1Compress(h: Int32Array, w: Int32Array): void {
  for (let t = 16; t < 80; t++) {
    const x = w[t - 3]! ^ w[t - 8]! ^ w[t - 14]! ^ w[t - 16]!;
    w[t] = (x << 1) | (x >>> 31);
  }
  let a = h[0]!;
  let b = h[1]!;
  let c = h[2]!;
  let d = h[3]!;
  let e = h[4]!;
  let t = 0;
  for (; t < 20; t++) {
    const x = (((a << 5) | (a >>> 27)) + ((b & c) | (~b & d)) + e + 0x5a827999 + w[t]!) | 0;
    e = d;
    d = c;
    c = (b << 30) | (b >>> 2);
    b = a;
    a = x;
  }
  for (; t < 40; t++) {
    const x = (((a << 5) | (a >>> 27)) + (b ^ c ^ d) + e + 0x6ed9eba1 + w[t]!) | 0;
    e = d;
    d = c;
    c = (b << 30) | (b >>> 2);
    b = a;
    a = x;
  }
  for (; t < 60; t++) {
    const x = (((a << 5) | (a >>> 27)) + ((b & c) | (b & d) | (c & d)) + e + 0x8f1bbcdc + w[t]!) | 0;
    e = d;
    d = c;
    c = (b << 30) | (b >>> 2);
    b = a;
    a = x;
  }
  for (; t < 80; t++) {
    const x = (((a << 5) | (a >>> 27)) + (b ^ c ^ d) + e + 0xca62c1d6 + w[t]!) | 0;
    e = d;
    d = c;
    c = (b << 30) | (b >>> 2);
    b = a;
    a = x;
  }
  h[0] = (h[0]! + a) | 0;
  h[1] = (h[1]! + b) | 0;
  h[2] = (h[2]! + c) | 0;
  h[3] = (h[3]! + d) | 0;
  h[4] = (h[4]! + e) | 0;
}

// prettier-ignore
const SHA256_K = Int32Array.from([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Compress(h: Int32Array, w: Int32Array): void {
  for (let t = 16; t < 64; t++) {
    const x = w[t - 15]!;
    const y = w[t - 2]!;
    const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
    const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
    w[t] = (w[t - 16]! + s0 + w[t - 7]! + s1) | 0;
  }
  let a = h[0]!;
  let b = h[1]!;
  let c = h[2]!;
  let d = h[3]!;
  let e = h[4]!;
  let f = h[5]!;
  let g = h[6]!;
  let hh = h[7]!;
  for (let t = 0; t < 64; t++) {
    const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
    const t1 = (hh + s1 + ((e & f) ^ (~e & g)) + SHA256_K[t]! + w[t]!) | 0;
    const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
    const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
    hh = g;
    g = f;
    f = e;
    e = (d + t1) | 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) | 0;
  }
  h[0] = (h[0]! + a) | 0;
  h[1] = (h[1]! + b) | 0;
  h[2] = (h[2]! + c) | 0;
  h[3] = (h[3]! + d) | 0;
  h[4] = (h[4]! + e) | 0;
  h[5] = (h[5]! + f) | 0;
  h[6] = (h[6]! + g) | 0;
  h[7] = (h[7]! + hh) | 0;
}

function makeHash(name: Hash["name"], iv: number[], scheduleLength: number, compress: (h: Int32Array, w: Int32Array) => void): Hash {
  const words = iv.length;
  const u = words * 4;
  const h = new Int32Array(words);
  const w = new Int32Array(scheduleLength);
  const output = () => {
    const out = new Uint8Array(u);
    const view = new DataView(out.buffer);
    for (let i = 0; i < words; i++) view.setInt32(i * 4, h[i]!);
    return out;
  };
  return {
    name,
    u,
    digest(data) {
      const blocks = ((data.length + 8) >>> 6) + 1;
      const padded = new Uint8Array(blocks * 64);
      padded.set(data);
      padded[data.length] = 0x80;
      const view = new DataView(padded.buffer);
      view.setUint32(padded.length - 8, Math.floor(data.length / 0x20000000));
      view.setUint32(padded.length - 4, (data.length * 8) >>> 0);
      h.set(iv);
      for (let off = 0; off < padded.length; off += 64) {
        for (let i = 0; i < 16; i++) w[i] = view.getInt32(off + i * 4);
        compress(h, w);
      }
      return output();
    },
    iterate(digest, times) {
      if (times === 0) return digest;
      const view = new DataView(digest.buffer, digest.byteOffset, u);
      for (let i = 0; i < words; i++) h[i] = view.getInt32(i * 4);
      // A u-byte message is one block; its padding never changes, and compress() leaves w[0..15] alone.
      w.fill(0, words, 16);
      w[words] = 0x80000000 | 0;
      w[15] = u * 8;
      for (let n = 0; n < times; n++) {
        for (let i = 0; i < words; i++) w[i] = h[i]!;
        h.set(iv);
        compress(h, w);
      }
      return output();
    },
  };
}

const SHA1 = makeHash("SHA-1", [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0], 80, sha1Compress);
const SHA256 = makeHash(
  "SHA-256",
  [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19],
  64,
  sha256Compress,
);
const MAC_HASH: Record<string, Hash> = {
  "1.3.14.3.2.26": SHA1,
  "2.16.840.1.101.3.4.2.1": SHA256,
};

/** RFC 7292 appendix B.2; `id` 1 derives a key, 2 an IV, 3 a MAC key. */
function pkcs12Kdf(hash: Hash, password: Uint8Array, salt: Uint8Array, id: number, iterations: number, n: number): Uint8Array {
  const v = 64;
  const u = hash.u;
  const stretch = (src: Uint8Array) => {
    const out = new Uint8Array(v * Math.ceil(src.length / v));
    for (let i = 0; i < out.length; i++) out[i] = src[i % src.length]!;
    return out;
  };
  const s = stretch(salt);
  const p = stretch(password);
  const di = new Uint8Array(v + s.length + p.length);
  di.fill(id, 0, v);
  di.set(s, v);
  di.set(p, v + s.length);
  const block = di.subarray(v);
  const out = new Uint8Array(n);
  for (let off = 0; ; ) {
    const a = hash.iterate(hash.digest(di), iterations - 1);
    out.set(a.subarray(0, Math.min(u, n - off)), off);
    off += u;
    if (off >= n) return out;
    for (let j = 0; j < block.length; j += v) {
      let carry = 1;
      for (let k = v - 1; k >= 0; k--) {
        carry += block[j + k]! + a[k % u]!;
        block[j + k] = carry & 0xff;
        carry >>>= 8;
      }
    }
  }
}


/** Decrypts the 8-byte block at src[off] into dst[off]. */
type BlockDecrypt = (src: Uint8Array, off: number, dst: Uint8Array) => void;

// prettier-ignore
const DES_IP = [
  58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38, 30, 22, 14, 6, 64, 56, 48, 40, 32, 24, 16, 8,
  57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3, 61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7,
];
// prettier-ignore
const DES_P = [16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10, 2, 8, 24, 14, 32, 27, 3, 9, 19, 13, 30, 6, 22, 11, 4, 25];
// prettier-ignore
const DES_PC1 = [
  57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35, 27, 19, 11, 3, 60, 52, 44, 36,
  63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 28, 20, 12, 4,
];
// prettier-ignore
const DES_PC2 = [
  14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10, 23, 19, 12, 4, 26, 8, 16, 7, 27, 20, 13, 2,
  41, 52, 31, 37, 47, 55, 30, 40, 51, 45, 33, 48, 44, 49, 39, 56, 34, 53, 46, 42, 50, 36, 29, 32,
];
const DES_SHIFTS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];
// prettier-ignore
const DES_S = [
  [14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7, 0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8,
    4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0, 15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13],
  [15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10, 3, 13, 4, 7, 15, 2, 8, 14, 12, 0, 1, 10, 6, 9, 11, 5,
    0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15, 13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9],
  [10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8, 13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1,
    13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7, 1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12],
  [7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15, 13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9,
    10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4, 3, 15, 0, 6, 10, 1, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14],
  [2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9, 14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6,
    4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14, 11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3],
  [12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11, 10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8,
    9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6, 4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13],
  [4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1, 13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6,
    1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2, 6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12],
  [13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7, 1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2,
    7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8, 2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11],
];

interface DesTables {
  ip: [Int32Array, Int32Array];
  fp: [Int32Array, Int32Array];
  /** S-box output already run through P, per S-box and 6-bit input */
  sp: Int32Array;
}
let desTables: DesTables | undefined;

/** Byte-indexed lookup tables for a 64-bit permutation (1-based source bit per output bit). */
function permutationTables(perm: number[]): [Int32Array, Int32Array] {
  const hi = new Int32Array(8 * 256);
  const lo = new Int32Array(8 * 256);
  perm.forEach((from, k) => {
    const src = from - 1;
    const byte = src >> 3;
    const shift = 7 - (src & 7);
    for (let v = 0; v < 256; v++) {
      if (!((v >> shift) & 1)) continue;
      const i = byte * 256 + v;
      if (k < 32) hi[i] = hi[i]! | (1 << (31 - k));
      else lo[i] = lo[i]! | (1 << (63 - k));
    }
  });
  return [hi, lo];
}

function getDesTables(): DesTables {
  if (desTables) return desTables;
  const inverse: number[] = [];
  DES_IP.forEach((from, k) => (inverse[from - 1] = k + 1));
  const sp = new Int32Array(8 * 64);
  for (let s = 0; s < 8; s++) {
    for (let x = 0; x < 64; x++) {
      const row = ((x >> 4) & 2) | (x & 1);
      const pre = DES_S[s]![row * 16 + ((x >> 1) & 15)]! << (28 - 4 * s);
      let out = 0;
      DES_P.forEach((from, k) => {
        if ((pre >>> (32 - from)) & 1) out |= 1 << (31 - k);
      });
      sp[s * 64 + x] = out;
    }
  }
  desTables = { ip: permutationTables(DES_IP), fp: permutationTables(inverse), sp };
  return desTables;
}

function permute([hi, lo]: [Int32Array, Int32Array], a: number, b: number): [number, number] {
  let x = 0;
  let y = 0;
  for (let i = 0; i < 4; i++) {
    const p = i * 256 + ((a >>> (24 - 8 * i)) & 0xff);
    const q = (i + 4) * 256 + ((b >>> (24 - 8 * i)) & 0xff);
    x |= hi[p]! | hi[q]!;
    y |= lo[p]! | lo[q]!;
  }
  return [x, y];
}

/** 16 round keys of eight 6-bit groups each. */
function desSubkeys(key: Uint8Array, off: number): Uint8Array {
  const bit = (n: number) => (key[off + (n >> 3)]! >> (7 - (n & 7))) & 1;
  const pc1 = DES_PC1.map((n) => bit(n - 1));
  const c = pc1.slice(0, 28);
  const d = pc1.slice(28);
  const ks = new Uint8Array(128);
  DES_SHIFTS.forEach((shift, round) => {
    for (let i = 0; i < shift; i++) {
      c.push(c.shift()!);
      d.push(d.shift()!);
    }
    const cd = [...c, ...d];
    DES_PC2.forEach((from, i) => {
      const j = round * 8 + Math.floor(i / 6);
      ks[j] = ks[j]! | (cd[from - 1]! << (5 - (i % 6)));
    });
  });
  return ks;
}

function desBlock(t: DesTables, ks: Uint8Array, decrypt: boolean, a: number, b: number): [number, number] {
  const sp = t.sp;
  let [l, r] = permute(t.ip, a, b);
  for (let round = 0; round < 16; round++) {
    const k = (decrypt ? 15 - round : round) * 8;
    // E expansion: rotating R right by one lines up each 6-bit group with a shift
    const x = (r >>> 1) | (r << 31);
    const f =
      sp[((x >>> 26) & 63) ^ ks[k]!]! |
      sp[64 + (((x >>> 22) & 63) ^ ks[k + 1]!)]! |
      sp[128 + (((x >>> 18) & 63) ^ ks[k + 2]!)]! |
      sp[192 + (((x >>> 14) & 63) ^ ks[k + 3]!)]! |
      sp[256 + (((x >>> 10) & 63) ^ ks[k + 4]!)]! |
      sp[320 + (((x >>> 6) & 63) ^ ks[k + 5]!)]! |
      sp[384 + (((x >>> 2) & 63) ^ ks[k + 6]!)]! |
      sp[448 + ((((x << 2) | (x >>> 30)) & 63) ^ ks[k + 7]!)]!;
    const next = l ^ f;
    l = r;
    r = next;
  }
  return permute(t.fp, r, l);
}

/** 3DES-EDE with a 24-byte key, or a 16-byte two-key one. */
function tripleDes(key: Uint8Array): BlockDecrypt {
  const t = getDesTables();
  const k1 = desSubkeys(key, 0);
  const k2 = desSubkeys(key, 8);
  const k3 = key.length >= 24 ? desSubkeys(key, 16) : k1;
  return (src, off, dst) => {
    const view = new DataView(src.buffer, src.byteOffset + off, 8);
    let [a, b] = desBlock(t, k3, true, view.getInt32(0), view.getInt32(4));
    [a, b] = desBlock(t, k2, false, a, b);
    [a, b] = desBlock(t, k1, true, a, b);
    const out = new DataView(dst.buffer, dst.byteOffset + off, 8);
    out.setInt32(0, a);
    out.setInt32(4, b);
  };
}

// prettier-ignore
const RC2_PI = Uint8Array.from([
  0xd9, 0x78, 0xf9, 0xc4, 0x19, 0xdd, 0xb5, 0xed, 0x28, 0xe9, 0xfd, 0x79, 0x4a, 0xa0, 0xd8, 0x9d,
  0xc6, 0x7e, 0x37, 0x83, 0x2b, 0x76, 0x53, 0x8e, 0x62, 0x4c, 0x64, 0x88, 0x44, 0x8b, 0xfb, 0xa2,
  0x17, 0x9a, 0x59, 0xf5, 0x87, 0xb3, 0x4f, 0x13, 0x61, 0x45, 0x6d, 0x8d, 0x09, 0x81, 0x7d, 0x32,
  0xbd, 0x8f, 0x40, 0xeb, 0x86, 0xb7, 0x7b, 0x0b, 0xf0, 0x95, 0x21, 0x22, 0x5c, 0x6b, 0x4e, 0x82,
  0x54, 0xd6, 0x65, 0x93, 0xce, 0x60, 0xb2, 0x1c, 0x73, 0x56, 0xc0, 0x14, 0xa7, 0x8c, 0xf1, 0xdc,
  0x12, 0x75, 0xca, 0x1f, 0x3b, 0xbe, 0xe4, 0xd1, 0x42, 0x3d, 0xd4, 0x30, 0xa3, 0x3c, 0xb6, 0x26,
  0x6f, 0xbf, 0x0e, 0xda, 0x46, 0x69, 0x07, 0x57, 0x27, 0xf2, 0x1d, 0x9b, 0xbc, 0x94, 0x43, 0x03,
  0xf8, 0x11, 0xc7, 0xf6, 0x90, 0xef, 0x3e, 0xe7, 0x06, 0xc3, 0xd5, 0x2f, 0xc8, 0x66, 0x1e, 0xd7,
  0x08, 0xe8, 0xea, 0xde, 0x80, 0x52, 0xee, 0xf7, 0x84, 0xaa, 0x72, 0xac, 0x35, 0x4d, 0x6a, 0x2a,
  0x96, 0x1a, 0xd2, 0x71, 0x5a, 0x15, 0x49, 0x74, 0x4b, 0x9f, 0xd0, 0x5e, 0x04, 0x18, 0xa4, 0xec,
  0xc2, 0xe0, 0x41, 0x6e, 0x0f, 0x51, 0xcb, 0xcc, 0x24, 0x91, 0xaf, 0x50, 0xa1, 0xf4, 0x70, 0x39,
  0x99, 0x7c, 0x3a, 0x85, 0x23, 0xb8, 0xb4, 0x7a, 0xfc, 0x02, 0x36, 0x5b, 0x25, 0x55, 0x97, 0x31,
  0x2d, 0x5d, 0xfa, 0x98, 0xe3, 0x8a, 0x92, 0xae, 0x05, 0xdf, 0x29, 0x10, 0x67, 0x6c, 0xba, 0xc9,
  0xd3, 0x00, 0xe6, 0xcf, 0xe1, 0x9e, 0xa8, 0x2c, 0x63, 0x16, 0x01, 0x3f, 0x58, 0xe2, 0x89, 0xa9,
  0x0d, 0x38, 0x34, 0x1b, 0xab, 0x33, 0xff, 0xb0, 0xbb, 0x48, 0x0c, 0x5f, 0xb9, 0xb1, 0xcd, 0x2e,
  0xc5, 0xf3, 0xdb, 0x47, 0xe5, 0xa5, 0x9c, 0x77, 0x0a, 0xa6, 0x20, 0x68, 0xfe, 0x7f, 0xc1, 0xad,
]);

/** RFC 2268, with the effective key length equal to the key length as PKCS#12 uses it. */
function rc2(key: Uint8Array): BlockDecrypt {
  const bits = key.length * 8;
  const l = new Uint8Array(128);
  l.set(key);
  for (let i = key.length; i < 128; i++) l[i] = RC2_PI[(l[i - 1]! + l[i - key.length]!) & 0xff]!;
  const t8 = (bits + 7) >> 3;
  l[128 - t8] = RC2_PI[l[128 - t8]! & (0xff >> (8 * t8 - bits))]!;
  for (let i = 127 - t8; i >= 0; i--) l[i] = RC2_PI[l[i + 1]! ^ l[i + t8]!]!;
  const k = new Uint16Array(64);
  for (let i = 0; i < 64; i++) k[i] = l[2 * i]! | (l[2 * i + 1]! << 8);
  return (src, off, dst) => {
    let r0 = src[off]! | (src[off + 1]! << 8);
    let r1 = src[off + 2]! | (src[off + 3]! << 8);
    let r2 = src[off + 4]! | (src[off + 5]! << 8);
    let r3 = src[off + 6]! | (src[off + 7]! << 8);
    let j = 63;
    const unmix = (rounds: number) => {
      for (let n = 0; n < rounds; n++) {
        r3 = (((r3 >>> 5) | (r3 << 11)) - k[j--]! - (r2 & r1) - (~r2 & r0)) & 0xffff;
        r2 = (((r2 >>> 3) | (r2 << 13)) - k[j--]! - (r1 & r0) - (~r1 & r3)) & 0xffff;
        r1 = (((r1 >>> 2) | (r1 << 14)) - k[j--]! - (r0 & r3) - (~r0 & r2)) & 0xffff;
        r0 = (((r0 >>> 1) | (r0 << 15)) - k[j--]! - (r3 & r2) - (~r3 & r1)) & 0xffff;
      }
    };
    const unmash = () => {
      r3 = (r3 - k[r2 & 63]!) & 0xffff;
      r2 = (r2 - k[r1 & 63]!) & 0xffff;
      r1 = (r1 - k[r0 & 63]!) & 0xffff;
      r0 = (r0 - k[r3 & 63]!) & 0xffff;
    };
    unmix(5);
    unmash();
    unmix(6);
    unmash();
    unmix(5);
    dst.set([r0 & 0xff, r0 >>> 8, r1 & 0xff, r1 >>> 8, r2 & 0xff, r2 >>> 8, r3 & 0xff, r3 >>> 8], off);
  };
}

function cbcDecrypt(decryptBlock: BlockDecrypt, iv: Uint8Array, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length);
  for (let off = 0; off < data.length; off += 8) {
    decryptBlock(data, off, out);
    const prev = off === 0 ? iv : data.subarray(off - 8, off);
    for (let i = 0; i < 8; i++) out[off + i] = out[off + i]! ^ prev[i]!;
  }
  return out;
}

/** PKCS#7 padding; a mismatch after a legacy cipher almost always means the wrong key. */
function unpad(d: Uint8Array): Uint8Array {
  const n = d[d.length - 1]!;
  if (n < 1 || n > 8) throw passwordError();
  for (let i = d.length - n; i < d.length; i++) if (d[i] !== n) throw passwordError();
  return d.subarray(0, d.length - n);
}


type Cipher =
  | { kind: "pkcs12"; block: "3des" | "rc2"; keyLength: number; salt: Uint8Array; iterations: number }
  | { kind: "pbes2"; block: "aes" | "3des"; keyLength: number; kdf: Pbkdf2; iv: Uint8Array };

interface Password {
  /** BMPString with the two-byte terminator, for the PKCS#12 KDF */
  bmp: Uint8Array;
  /** UTF-8, for PBKDF2 (what OpenSSL uses) */
  utf8: Uint8Array;
}

interface KeyEntry {
  pkcs8?: Uint8Array;
  encrypted?: { cipher: Cipher; data: Uint8Array };
  localKeyId?: Uint8Array;
}

interface Bags {
  keys: KeyEntry[];
  certs: { der: Uint8Array; localKeyId?: Uint8Array }[];
  encrypted: { cipher: Cipher; data: Uint8Array }[];
}

interface Pbkdf2 {
  prf: "SHA-1" | "SHA-256";
  salt: Uint8Array;
  iterations: number;
  keyLength: number | undefined;
}

function readPbkdf2(t: Tlv | undefined): Pbkdf2 {
  const kdf = algorithm(t, "a key derivation function");
  if (kdf.oid !== OID.pbkdf2) throw unsupported(`the key derivation function ${kdf.oid}`);
  const params = seq(kdf.params, "PBKDF2 parameters");
  const salt = octets(params[0], "a PBKDF2 salt");
  const iterations = iterationCount(params[1]);
  let rest = params.slice(2);
  let keyLength: number | undefined;
  if (rest[0]?.tag === INTEGER) {
    keyLength = smallInt(rest[0], "key length");
    rest = rest.slice(1);
  }
  const prfOid = rest[0] ? algorithm(rest[0], "a PBKDF2 PRF").oid : OID.hmacWithSha1;
  const prf = HMAC[prfOid];
  if (!prf) throw unsupported(`the PBKDF2 PRF ${prfOid}`);
  return { prf, salt, iterations, keyLength };
}

async function pbkdf2(kdf: Pbkdf2, password: Uint8Array, length: number): Promise<Uint8Array> {
  const base = await crypto.subtle.importKey("raw", password, "PBKDF2", false, ["deriveBits"]);
  const params = { name: "PBKDF2", hash: kdf.prf, salt: kdf.salt, iterations: kdf.iterations };
  return new Uint8Array(await crypto.subtle.deriveBits(params, base, length * 8));
}

function readCipher(t: Tlv | undefined): Cipher {
  const alg = algorithm(t, "an encryption algorithm");
  const legacy = PKCS12_PBE[alg.oid];
  if (legacy) {
    const [salt, iterations] = seq(alg.params, "PBE parameters");
    return { kind: "pkcs12", ...legacy, salt: octets(salt, "a salt"), iterations: iterationCount(iterations) };
  }
  if (alg.oid !== OID.pbes2) throw unsupported(`the encryption algorithm ${alg.oid}`);
  const [kdfT, schemeT] = seq(alg.params, "PBES2 parameters");
  const kdf = readPbkdf2(kdfT);
  const scheme = algorithm(schemeT, "an encryption scheme");
  const iv = octets(scheme.params, "an IV");
  const aes = AES_CBC[scheme.oid];
  const [block, length, ivLength] = aes ? (["aes", aes, 16] as const) : scheme.oid === OID.desEde3Cbc ? (["3des", 24, 8] as const) : [];
  if (!block) throw unsupported(`the cipher ${scheme.oid}`);
  if (iv.length !== ivLength || (kdf.keyLength !== undefined && kdf.keyLength !== length)) throw formatError("bad PBES2 parameters");
  return { kind: "pbes2", block, keyLength: length, kdf, iv };
}

async function decrypt(cipher: Cipher, data: Uint8Array, password: Password): Promise<Uint8Array> {
  const blockSize = cipher.block === "aes" ? 16 : 8;
  if (data.length === 0 || data.length % blockSize) throw formatError("encrypted data has a bad length");
  if (cipher.kind === "pkcs12") {
    const key = pkcs12Kdf(SHA1, password.bmp, cipher.salt, 1, cipher.iterations, cipher.keyLength);
    const iv = pkcs12Kdf(SHA1, password.bmp, cipher.salt, 2, cipher.iterations, 8);
    return unpad(cbcDecrypt(cipher.block === "rc2" ? rc2(key) : tripleDes(key), iv, data));
  }
  const key = await pbkdf2(cipher.kdf, password.utf8, cipher.keyLength);
  if (cipher.block === "3des") return unpad(cbcDecrypt(tripleDes(key), cipher.iv, data));
  let aes: CryptoKey;
  try {
    aes = await crypto.subtle.importKey("raw", key, "AES-CBC", false, ["decrypt"]);
  } catch {
    throw unsupported(`AES-${cipher.keyLength * 8}`);
  }
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CBC", iv: cipher.iv }, aes, data));
  } catch {
    throw passwordError();
  }
}

/** Structure errors in decrypted data mean the decryption key was wrong. */
function decrypted<T>(read: () => T): T {
  try {
    return read();
  } catch (e) {
    if (e instanceof Pkcs12Error && e.reason === "format") throw passwordError();
    throw e;
  }
}

function readLocalKeyId(attrs: Tlv | undefined): Uint8Array | undefined {
  if (!attrs) return undefined;
  for (const attr of children(expect(attrs, SET, "bag attributes"))) {
    const [id, values] = seq(attr, "a bag attribute");
    if (oid(id) !== OID.localKeyId) continue;
    const first = children(expect(values, SET, "attribute values"))[0];
    return first ? octets(first, "a local key id") : undefined;
  }
  return undefined;
}

function readSafeContents(t: Tlv, bags: Bags): void {
  for (const bag of seq(t, "safe contents")) {
    const [idT, valueT, attrs] = seq(bag, "a safe bag");
    const id = oid(idT);
    const value = explicit0(valueT, "a bag value");
    switch (id) {
      case OID.keyBag:
        bags.keys.push({ pkcs8: encoded(expect(value, SEQUENCE, "a private key")), localKeyId: readLocalKeyId(attrs) });
        break;
      case OID.shroudedKeyBag: {
        const [alg, data] = seq(value, "an encrypted private key");
        bags.keys.push({ encrypted: { cipher: readCipher(alg), data: octets(data, "an encrypted private key") }, localKeyId: readLocalKeyId(attrs) });
        break;
      }
      case OID.certBag: {
        const [type, cert] = seq(value, "a certificate bag");
        if (oid(type) !== OID.x509Certificate) break;
        bags.certs.push({ der: octets(explicit0(cert, "a certificate"), "a certificate"), localKeyId: readLocalKeyId(attrs) });
        break;
      }
      case OID.safeContentsBag:
        readSafeContents(value, bags);
        break;
    }
  }
}

type Mac =
  | { kind: "pkcs12"; hash: Hash; digest: Uint8Array; salt: Uint8Array; iterations: number }
  | { kind: "pbmac1"; hmac: "SHA-1" | "SHA-256"; digest: Uint8Array; kdf: Pbkdf2 & { keyLength: number } };

function readMac(t: Tlv): Mac {
  const [digestInfo, salt, iterations] = seq(t, "MAC data");
  const [algT, digestT] = seq(digestInfo, "a MAC digest");
  const alg = algorithm(algT, "a MAC algorithm");
  const digest = octets(digestT, "a MAC digest");
  // RFC 9579: PBMAC1 carries its own salt and count, so MacData's are ignored
  if (alg.oid === OID.pbmac1) {
    const [kdfT, schemeT] = seq(alg.params, "PBMAC1 parameters");
    const kdf = readPbkdf2(kdfT);
    const schemeOid = algorithm(schemeT, "a MAC algorithm").oid;
    const hmac = HMAC[schemeOid];
    if (!hmac) throw unsupported(`the PBMAC1 MAC algorithm ${schemeOid}`);
    if (!kdf.keyLength || kdf.keyLength > 64) throw formatError("bad PBMAC1 key length");
    return { kind: "pbmac1", hmac, digest, kdf: { ...kdf, keyLength: kdf.keyLength } };
  }
  const hash = MAC_HASH[alg.oid];
  if (!hash) throw unsupported(`the MAC algorithm ${alg.oid}`);
  if (digest.length !== hash.u) throw formatError("bad MAC length");
  return { kind: "pkcs12", hash, digest, salt: octets(salt, "a MAC salt"), iterations: iterations ? iterationCount(iterations) : 1 };
}

function readPfx(p12: Uint8Array): { authSafe: Uint8Array; mac: Mac | undefined; bags: Bags } {
  const pfx = seq(parseWhole(p12), "a PFX");
  if (pfx.length < 2 || pfx.length > 3) throw formatError("bad PFX");
  if (smallInt(pfx[0], "version") !== 3) throw unsupported("a PFX version other than 3");
  const [typeT, contentT] = seq(pfx[1], "a content info");
  const type = oid(typeT);
  if (type === OID.signedData) throw unsupported("public-key integrity mode");
  if (type !== OID.data) throw formatError("unexpected content type");
  const authSafe = octets(explicit0(contentT, "authenticated safe"), "authenticated safe");
  const bags: Bags = { keys: [], certs: [], encrypted: [] };
  for (const info of seq(parseWhole(authSafe), "authenticated safe")) {
    const [infoTypeT, infoT] = seq(info, "a content info");
    const infoType = oid(infoTypeT);
    if (infoType === OID.data) {
      readSafeContents(parseWhole(octets(explicit0(infoT, "safe contents"), "safe contents")), bags);
    } else if (infoType === OID.encryptedData) {
      const [, encryptedInfo] = seq(explicit0(infoT, "encrypted data"), "encrypted data");
      const [, alg, data] = seq(encryptedInfo, "encrypted content info");
      bags.encrypted.push({ cipher: readCipher(alg), data: octets(data, "encrypted content", CONTEXT_0_PRIMITIVE) });
    } else if (infoType === OID.envelopedData) {
      throw unsupported("public-key privacy mode");
    } else {
      throw unsupported(`the content type ${infoType}`);
    }
  }
  return { authSafe, mac: pfx[2] && readMac(pfx[2]), bags };
}

function passwordCandidates(password: string): Password[] {
  const utf8 = new TextEncoder().encode(password);
  const bmp = new Uint8Array(password.length * 2 + 2);
  for (let i = 0; i < password.length; i++) {
    const c = password.charCodeAt(i);
    bmp[2 * i] = c >> 8;
    bmp[2 * i + 1] = c & 0xff;
  }
  // An empty password is either two zero bytes (the RFC) or no bytes at all; OpenSSL tries both
  return password ? [{ bmp, utf8 }] : [{ bmp: new Uint8Array(0), utf8 }, { bmp, utf8 }];
}

async function macMatches(mac: Mac, authSafe: Uint8Array, password: Password): Promise<boolean> {
  const raw =
    mac.kind === "pkcs12"
      ? pkcs12Kdf(mac.hash, password.bmp, mac.salt, 3, mac.iterations, mac.hash.u)
      : await pbkdf2(mac.kdf, password.utf8, mac.kdf.keyLength);
  const hash = mac.kind === "pkcs12" ? mac.hash.name : mac.hmac;
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash }, false, ["sign"]);
  return equal(new Uint8Array(await crypto.subtle.sign("HMAC", key, authSafe)), mac.digest);
}

function readPrivateKey(der: Uint8Array): { pkcs8: Uint8Array; modulus: Uint8Array } {
  const [version, alg, key] = seq(parseWhole(der), "a private key");
  smallInt(version, "private key version");
  const algOid = algorithm(alg, "a private key algorithm").oid;
  if (algOid !== OID.rsaEncryption) throw unsupported(`a non-RSA private key (${algOid})`);
  const rsa = seq(parseWhole(octets(key, "an RSA private key")), "an RSA private key");
  return { pkcs8: der.slice(), modulus: stripZeros(contents(expect(rsa[1], INTEGER, "an RSA modulus"))) };
}

interface Certificate {
  serialHex: string;
  notBefore: number;
  notAfter: number;
  subjectCN: string;
  modulus: Uint8Array | undefined;
}

function readTime(t: Tlv | undefined): number {
  const utc = t?.tag === 0x17;
  if (!t || (!utc && t.tag !== 0x18)) throw formatError("expected a certificate time");
  const s = String.fromCharCode(...contents(t));
  const m = utc
    ? /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(s)
    : /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.(\d{1,3})\d*)?Z$/.exec(s);
  if (!m) throw formatError("bad certificate time");
  let year = Number(m[1]);
  // RFC 5280: two-digit years 50-99 are 19xx
  if (utc) year += year >= 50 ? 1900 : 2000;
  const ms = Number((m[7] ?? "").padEnd(3, "0"));
  return Date.UTC(year, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), ms);
}

function readString(t: Tlv): string {
  const b = contents(t);
  switch (t.tag) {
    case 0x0c:
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(b);
      } catch (e) {
        throw formatError("bad UTF-8 in certificate", e);
      }
    case 0x13:
    case 0x14:
    case 0x16:
      return String.fromCharCode(...b);
    case 0x1e: {
      if (b.length % 2) throw formatError("bad BMPString in certificate");
      let s = "";
      for (let i = 0; i < b.length; i += 2) s += String.fromCharCode((b[i]! << 8) | b[i + 1]!);
      return s;
    }
    case 0x1c: {
      if (b.length % 4) throw formatError("bad UniversalString in certificate");
      const view = new DataView(b.buffer, b.byteOffset, b.length);
      let s = "";
      for (let i = 0; i < b.length; i += 4) s += String.fromCodePoint(view.getUint32(i));
      return s;
    }
    default:
      throw unsupported("a certificate name string type");
  }
}

function readCertificate(der: Uint8Array): Certificate {
  const [tbsT] = seq(parseWhole(der), "a certificate");
  const tbs = seq(tbsT, "a certificate");
  const i = tbs[0]?.tag === CONTEXT_0 ? 1 : 0;
  const serial = stripZeros(contents(expect(tbs[i], INTEGER, "a serial number")));
  const [notBefore, notAfter] = seq(tbs[i + 3], "a validity period");
  let subjectCN = "";
  for (const rdn of children(expect(tbs[i + 4], SEQUENCE, "a subject name"))) {
    for (const atv of children(expect(rdn, SET, "a subject name"))) {
      const [type, value] = seq(atv, "a subject name attribute");
      // The last CN is the most specific one
      if (oid(type) === OID.commonName && value) subjectCN = readString(value);
    }
  }
  const [spkiAlg, spkiKey] = seq(tbs[i + 5], "a public key");
  let modulus: Uint8Array | undefined;
  if (algorithm(spkiAlg, "a public key algorithm").oid === OID.rsaEncryption) {
    const bits = contents(expect(spkiKey, BIT_STRING, "a public key"));
    if (bits[0] !== 0) throw formatError("bad public key");
    modulus = stripZeros(contents(expect(seq(parseWhole(bits.subarray(1)), "an RSA public key")[0], INTEGER, "an RSA modulus")));
  }
  return {
    serialHex: [...serial].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase(),
    notBefore: readTime(notBefore),
    notAfter: readTime(notAfter),
    subjectCN,
    modulus,
  };
}

async function decode(p12: Uint8Array, password: string): Promise<DecodedCertificate> {
  const { authSafe, mac, bags } = readPfx(p12);
  const candidates = passwordCandidates(password);
  let pw = candidates[0]!;
  if (mac) {
    let match: Password | undefined;
    for (const candidate of candidates) {
      if (await macMatches(mac, authSafe, candidate)) {
        match = candidate;
        break;
      }
    }
    if (!match) throw passwordError();
    pw = match;
  }
  for (const { cipher, data } of bags.encrypted) {
    const plain = await decrypt(cipher, data, pw);
    decrypted(() => readSafeContents(parseWhole(plain), bags));
  }
  if (bags.keys.length === 0) throw formatError("no private key");
  const certs = bags.certs.map((c) => {
    let parsed: Certificate | undefined;
    try {
      parsed = readCertificate(c.der);
    } catch {
      // An unreadable extra certificate shouldn't block the one that matches the key
    }
    return { ...c, parsed };
  });
  for (const entry of bags.keys) {
    const der = entry.encrypted ? await decrypt(entry.encrypted.cipher, entry.encrypted.data, pw) : entry.pkcs8!;
    const key = entry.encrypted ? decrypted(() => readPrivateKey(der)) : readPrivateKey(der);
    const id = entry.localKeyId;
    const cert =
      certs.find((c) => c.parsed?.modulus && equal(c.parsed.modulus, key.modulus)) ??
      certs.find((c) => !c.parsed?.modulus && id && c.localKeyId && equal(c.localKeyId, id));
    if (!cert) continue;
    const info = cert.parsed ?? readCertificate(cert.der);
    return {
      pkcs8: key.pkcs8,
      certificate: cert.der.slice(),
      subjectCN: info.subjectCN,
      serialHex: info.serialHex,
      notBefore: info.notBefore,
      notAfter: info.notAfter,
    };
  }
  throw formatError(bags.certs.length ? "no certificate matches the private key" : "no certificate");
}

/**
 * Decodes a .p12 file. Throws Pkcs12Error: "password" for a wrong password
 * (the MAC is checked before anything is decrypted), "format" for a damaged or
 * non-PKCS#12 file, "unsupported" for anything else it can't read (public-key
 * modes, RC4, PBMAC1, non-RSA keys, ...).
 */
export async function decodePkcs12(p12: Uint8Array, password: string): Promise<DecodedCertificate> {
  try {
    return await decode(p12, password);
  } catch (e) {
    if (e instanceof Pkcs12Error) throw e;
    throw formatError("unreadable structure", e);
  }
}
