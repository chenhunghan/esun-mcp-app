/** Just enough DER to build the order signature and read a certificate's issuer and serial. */

export interface Tlv {
  tag: number;
  start: number;
  headerLen: number;
  len: number;
  end: number;
}

export class DerError extends Error {
  constructor(message = "malformed DER") {
    super(message);
    this.name = "DerError";
  }
}

export function readTlv(buf: Uint8Array, off: number): Tlv {
  const tag = buf[off];
  let len = buf[off + 1];
  if (tag === undefined || len === undefined) throw new DerError();
  let headerLen = 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4) throw new DerError("unsupported DER length");
    len = 0;
    for (let i = 0; i < n; i++) {
      const b = buf[off + 2 + i];
      if (b === undefined) throw new DerError();
      len = len * 256 + b;
    }
    headerLen = 2 + n;
  }
  const end = off + headerLen + len;
  if (end > buf.length) throw new DerError();
  return { tag, start: off, headerLen, len, end };
}

export function children(buf: Uint8Array, t: Tlv): Tlv[] {
  const out: Tlv[] = [];
  for (let p = t.start + t.headerLen; p < t.end; ) {
    const c = readTlv(buf, p);
    out.push(c);
    p = c.end;
  }
  return out;
}

export const raw = (buf: Uint8Array, t: Tlv): Uint8Array => buf.subarray(t.start, t.end);

function encodeLength(n: number): number[] {
  if (n < 0x80) return [n];
  const b: number[] = [];
  while (n > 0) {
    b.unshift(n & 0xff);
    n = Math.floor(n / 256);
  }
  return [0x80 | b.length, ...b];
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function tlv(tag: number, ...content: Uint8Array[]): Uint8Array {
  const body = concat(...content);
  return concat(new Uint8Array([tag, ...encodeLength(body.length)]), body);
}

export const seq = (...c: Uint8Array[]) => tlv(0x30, ...c);
export const set = (...c: Uint8Array[]) => tlv(0x31, ...c);
export const octets = (b: Uint8Array) => tlv(0x04, b);
export const explicit0 = (...c: Uint8Array[]) => tlv(0xa0, ...c);
export const nul = () => new Uint8Array([0x05, 0x00]);
/** Small non-negative integers only (CMS versions) */
export const int = (n: number) => tlv(0x02, new Uint8Array([n]));

export function oid(dotted: string): Uint8Array {
  const p = dotted.split(".").map(Number);
  const bytes: number[] = [p[0]! * 40 + p[1]!];
  for (const v of p.slice(2)) {
    const b: number[] = [v & 0x7f];
    for (let x = Math.floor(v / 128); x > 0; x = Math.floor(x / 128)) b.unshift(0x80 | (x & 0x7f));
    bytes.push(...b);
  }
  return tlv(0x06, new Uint8Array(bytes));
}
