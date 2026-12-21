import { createHash, createHmac, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { decodePkcs12, Pkcs12Error } from "../src/esun/pkcs12.js";

const FIXTURES = fileURLToPath(new URL("./fixtures/pkcs12/", import.meta.url).href);
const RESEARCH = fileURLToPath(new URL("./fixtures/esun/cert1/", import.meta.url).href);
const PASSWORD = "certpass";

const fixture = (name: string, dir = FIXTURES) => new Uint8Array(readFileSync(join(dir, name)));
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `openssl x509 -noout -serial -startdate -enddate -subject -nameopt RFC2253` output. */
function expectedInfo(text: string) {
  const field = (name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(text)?.[1] ?? "";
  const date = (s: string) => {
    const m = /^(\w{3}) +(\d+) (\d\d):(\d\d):(\d\d) (\d{4}) GMT$/.exec(s)!;
    return Date.UTC(Number(m[6]), MONTHS.indexOf(m[1]!), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]));
  };
  return {
    serialHex: field("serial"),
    notBefore: date(field("notBefore")),
    notAfter: date(field("notAfter")),
    subjectCN: /(?:^|,)CN=([^,]*)/.exec(field("subject"))?.[1] ?? "",
  };
}

function identity(id: "ee" | "alt") {
  return {
    pkcs8: fixture(`${id}.key.der`),
    certificate: fixture(`${id}.cert.der`),
    ...expectedInfo(readFileSync(join(FIXTURES, `${id}.cert.txt`), "utf8")),
  };
}

function pemBody(pem: string): Uint8Array {
  return new Uint8Array(Buffer.from(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""), "base64"));
}

async function reason(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof Pkcs12Error) return e.reason;
    throw e;
  }
  return "decoded";
}

async function signs(pkcs8: Uint8Array, certificate: Uint8Array): Promise<boolean> {
  const alg = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-1" };
  const key = await crypto.subtle.importKey("pkcs8", pkcs8, alg, false, ["sign"]);
  const spki = new X509Certificate(certificate).publicKey.export({ type: "spki", format: "der" });
  const pub = await crypto.subtle.importKey("spki", spki, alg, false, ["verify"]);
  const message = new TextEncoder().encode("2884 buy 2000 @ 25");
  const signature = await crypto.subtle.sign(alg, key, message);
  return crypto.subtle.verify(alg, pub, signature, message);
}

// Minimal DER writing and reading, to build PFX files openssl can't make
function tlv(tag: number, ...parts: Uint8Array[]): Uint8Array {
  const body = Buffer.concat(parts);
  const n = body.length;
  const len = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : n < 0x10000 ? [0x82, n >> 8, n & 0xff] : [0x83, n >> 16, (n >> 8) & 0xff, n & 0xff];
  return new Uint8Array(Buffer.concat([Buffer.from([tag, ...len]), body]));
}

function oid(dotted: string): Uint8Array {
  const [a, b, ...rest] = dotted.split(".").map(Number);
  const bytes: number[] = [];
  for (const arc of [a! * 40 + b!, ...rest]) {
    const groups = [arc & 0x7f];
    for (let v = Math.floor(arc / 128); v > 0; v = Math.floor(v / 128)) groups.unshift((v & 0x7f) | 0x80);
    bytes.push(...groups);
  }
  return tlv(0x06, Uint8Array.from(bytes));
}

const OIDS = {
  data: "1.2.840.113549.1.7.1",
  keyBag: "1.2.840.113549.1.12.10.1.1",
  shroudedKeyBag: "1.2.840.113549.1.12.10.1.2",
  certBag: "1.2.840.113549.1.12.10.1.3",
  x509Certificate: "1.2.840.113549.1.9.22.1",
  localKeyId: "1.2.840.113549.1.9.21",
  sha1: "1.3.14.3.2.26",
};

const dataInfo = (content: Uint8Array) => tlv(0x30, oid(OIDS.data), tlv(0xa0, tlv(0x04, content)));
const attrs = (id?: Uint8Array) => (id ? [tlv(0x31, tlv(0x30, oid(OIDS.localKeyId), tlv(0x31, tlv(0x04, id))))] : []);
const keyBag = (pkcs8: Uint8Array, id?: Uint8Array) => tlv(0x30, oid(OIDS.keyBag), tlv(0xa0, pkcs8), ...attrs(id));
const shroudedKeyBag = (epki: Uint8Array) => tlv(0x30, oid(OIDS.shroudedKeyBag), tlv(0xa0, epki));
const certBag = (der: Uint8Array, id?: Uint8Array) =>
  tlv(0x30, oid(OIDS.certBag), tlv(0xa0, tlv(0x30, oid(OIDS.x509Certificate), tlv(0xa0, tlv(0x04, der)))), ...attrs(id));
/** A PFX without a MAC holding one unencrypted SafeContents. */
const pfx = (...bags: Uint8Array[]) => tlv(0x30, tlv(0x02, Uint8Array.of(3)), dataInfo(tlv(0x30, dataInfo(tlv(0x30, ...bags)))));

interface Node {
  tag: number;
  start: number;
  body: number;
  end: number;
}

function readNode(buf: Uint8Array, pos: number): Node {
  const tag = buf[pos]!;
  let len = buf[pos + 1]!;
  let body = pos + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[body++]!;
  }
  return { tag, start: pos, body, end: body + len };
}

function nodes(buf: Uint8Array, from = 0, to = buf.length): Node[] {
  const out: Node[] = [];
  for (let p = from; p < to; p = out[out.length - 1]!.end) out.push(readNode(buf, p));
  return out;
}

/** BER pieces of an OCTET STRING (or [0] IMPLICIT one): constructed, indefinite length, in small chunks. */
function chunked(tag: number, content: Uint8Array): Uint8Array {
  const pieces: Uint8Array[] = [];
  for (let i = 0; i < content.length; i += 100) pieces.push(tlv(0x04, content.subarray(i, i + 100)));
  return new Uint8Array(Buffer.concat([Buffer.from([tag | 0x20, 0x80]), ...pieces, Buffer.from([0, 0])]));
}

/** An AuthenticatedSafe or SafeContents: SEQUENCE OF SEQUENCE starting with an OID. Certificates and keys don't look like this. */
function holdsPkcs12(content: Uint8Array): boolean {
  try {
    const [top] = nodes(content);
    if (top?.tag !== 0x30 || top.end !== content.length) return false;
    const first = nodes(content, top.body, top.end)[0];
    return first?.tag === 0x30 && content[first.body] === 0x06;
  } catch {
    return false;
  }
}

/** Re-encodes DER the way Windows and Java tools do: indefinite lengths and constructed OCTET STRINGs. */
function toBer(buf: Uint8Array, from = 0, to = buf.length): Uint8Array {
  const out: Uint8Array[] = [];
  for (const n of nodes(buf, from, to)) {
    const content = buf.subarray(n.body, n.end);
    if (n.tag & 0x20) out.push(Uint8Array.of(n.tag, 0x80), toBer(buf, n.body, n.end), Uint8Array.of(0, 0));
    else if (n.tag === 0x04 || n.tag === 0x80) out.push(chunked(n.tag, holdsPkcs12(content) ? toBer(content) : content));
    else out.push(buf.subarray(n.start, n.end));
  }
  return new Uint8Array(Buffer.concat(out));
}

/** BMPString with the two-byte terminator. */
function bmp(password: string): Buffer {
  const pw = Buffer.alloc(password.length * 2 + 2);
  for (let i = 0; i < password.length; i++) pw.writeUInt16BE(password.charCodeAt(i), i * 2);
  return pw;
}

/** RFC 7292 B.2 with node:crypto, independent of the code under test. */
function pkcs12Kdf(pw: Uint8Array, salt: Uint8Array, id: number, iterations: number, n: number): Buffer {
  const fill = (b: Uint8Array) => Buffer.from(Array.from({ length: 64 * Math.ceil(b.length / 64) }, (_, i) => b[i % b.length]!));
  const i = Buffer.concat([fill(salt), fill(pw)]);
  let a = createHash("sha1").update(Buffer.alloc(64, id)).update(i).digest();
  for (let k = 1; k < iterations; k++) a = createHash("sha1").update(a).digest();
  expect(n).toBeLessThanOrEqual(20);
  return a.subarray(0, n);
}

/** The PFX as BER all the way down to the encrypted parts, with a fresh SHA-1 MAC (keyed from `pw`) over the re-encoded content. */
function berPfx(der: Uint8Array, pw: Uint8Array, reencode = toBer): Uint8Array {
  const [top] = nodes(der);
  const [, authSafeInfo, macData] = nodes(der, top!.body, top!.end);
  const [, wrapper] = nodes(der, authSafeInfo!.body, authSafeInfo!.end);
  const [octetString] = nodes(der, wrapper!.body, wrapper!.end);
  const authSafe = reencode(der.subarray(octetString!.body, octetString!.end));
  const [, saltT, iterT] = nodes(der, macData!.body, macData!.end);
  const salt = der.subarray(saltT!.body, saltT!.end);
  const iterations = Buffer.from(der.subarray(iterT!.body, iterT!.end)).readUIntBE(0, iterT!.end - iterT!.body);
  const mac = createHmac("sha1", pkcs12Kdf(pw, salt, 3, iterations, 20)).update(authSafe).digest();
  const newMac = tlv(0x30, tlv(0x30, tlv(0x30, oid(OIDS.sha1), tlv(0x05)), tlv(0x04, mac)), tlv(0x04, salt), der.subarray(iterT!.start, iterT!.end));
  const info = Buffer.concat([Buffer.from([0x30, 0x80]), oid(OIDS.data), Buffer.from([0xa0, 0x80]), chunked(0x04, authSafe), Buffer.from([0, 0, 0, 0])]);
  return new Uint8Array(Buffer.concat([Buffer.from([0x30, 0x80, 0x02, 0x01, 0x03]), info, newMac, Buffer.from([0, 0])]));
}

function patched(file: Uint8Array, find: string, replace: string): Uint8Array {
  const at = Buffer.from(file).lastIndexOf(Buffer.from(find, "hex"));
  expect(at).toBeGreaterThanOrEqual(0);
  const out = file.slice();
  out.set(Buffer.from(replace, "hex"), at);
  return out;
}

const FILES: { file: string; id: "ee" | "alt"; password?: string; what: string }[] = [
  { file: "legacy-rc2-3des.p12", id: "ee", what: "RC2-40 certificates, 3DES key, SHA-1 MAC (E.SUN/TWCA style)" },
  { file: "legacy-sha256-mac.p12", id: "ee", what: "RC2-40 certificates, 3DES key, SHA-256 MAC" },
  { file: "3des.p12", id: "ee", what: "3DES only" },
  { file: "2des.p12", id: "ee", what: "two-key 3DES" },
  { file: "rc2-128.p12", id: "ee", what: "RC2-128" },
  { file: "rc2-40.p12", id: "ee", what: "RC2-40 for the key too" },
  { file: "with-ca.p12", id: "ee", what: "an extra CA certificate" },
  { file: "iter1.p12", id: "ee", what: "iteration count 1" },
  { file: "nomac.p12", id: "ee", what: "no MAC" },
  { file: "noenc.p12", id: "ee", what: "an unencrypted keyBag and certificate" },
  { file: "aes256.p12", id: "ee", what: "PBES2 AES-256-CBC, SHA-256 MAC (OpenSSL 3 default)" },
  { file: "aes192.p12", id: "ee", what: "PBES2 AES-192-CBC" },
  { file: "aes128-sha1-mac.p12", id: "ee", what: "PBES2 AES-128-CBC, SHA-1 MAC" },
  { file: "pbes2-3des.p12", id: "ee", what: "PBES2 DES-EDE3-CBC" },
  { file: "pbmac1.p12", id: "ee", what: "PBMAC1 (RFC 9579)" },
  { file: "empty-password.p12", id: "ee", password: "", what: "an empty password, legacy" },
  { file: "empty-password-aes.p12", id: "ee", password: "", what: "an empty password, PBES2" },
  { file: "alt-legacy.p12", id: "alt", what: "a UTF-8 CN, a serial with the sign byte, GeneralizedTime" },
];

describe("decodePkcs12", () => {
  it.each(FILES)("decodes $file: $what", async ({ file, id, password }) => {
    const want = identity(id);
    const got = await decodePkcs12(fixture(file), password ?? PASSWORD);
    expect(hex(got.pkcs8)).toBe(hex(want.pkcs8));
    expect(hex(got.certificate)).toBe(hex(want.certificate));
    expect(got).toMatchObject({ subjectCN: want.subjectCN, serialHex: want.serialHex, notBefore: want.notBefore, notAfter: want.notAfter });
  });

  it("reads the expected certificate fields", async () => {
    const ee = await decodePkcs12(fixture("legacy-rc2-3des.p12"), PASSWORD);
    expect(ee.subjectCN).toBe("A123456789-00-00");
    expect(ee.serialHex).toBe("1A2B3C4D5E6F");
    const alt = await decodePkcs12(fixture("alt-legacy.p12"), PASSWORD);
    expect(alt.subjectCN).toBe("王小明-00-00");
    expect(alt.serialHex).toBe("80112233445566778899");
    expect(new Date(alt.notAfter).getUTCFullYear()).toBeGreaterThan(2050);
  });

  it.each(["legacy.p12", "modern.p12"])("decodes the research vector %s", async (file) => {
    const got = await decodePkcs12(fixture(file, RESEARCH), PASSWORD);
    expect(hex(got.pkcs8)).toBe(hex(pemBody(readFileSync(join(RESEARCH, "key.pem"), "utf8"))));
    expect(hex(got.certificate)).toBe(hex(pemBody(readFileSync(join(RESEARCH, "cert.pem"), "utf8"))));
    // openssl x509 -noout -subject -serial -dates
    expect(got).toMatchObject({
      subjectCN: "A123456789",
      serialHex: "7720DD32B00422529FBB130139273BFBADC527E8",
      notBefore: Date.UTC(2026, 11, 21, 13, 57, 21),
      notAfter: Date.UTC(2036, 11, 18, 13, 57, 21),
    });
    expect(await signs(got.pkcs8, got.certificate)).toBe(true);
  });

  it.each(["legacy-rc2-3des.p12", "aes256.p12", "alt-legacy.p12"])("gives a key that WebCrypto imports and signs with for the certificate (%s)", async (file) => {
    const got = await decodePkcs12(fixture(file), PASSWORD);
    expect(await signs(got.pkcs8, got.certificate)).toBe(true);
  });

  it("picks the certificate that matches the key, whatever the order", async () => {
    const ee = identity("ee");
    const ca = fixture("ca.cert.der");
    const got = await decodePkcs12(pfx(certBag(ca), keyBag(ee.pkcs8), certBag(ee.certificate)), "");
    expect(hex(got.certificate)).toBe(hex(ee.certificate));
    expect(got.subjectCN).toBe("A123456789-00-00");
  });

  it("falls back to localKeyId when no certificate has an RSA key to compare", async () => {
    const ee = identity("ee");
    const ec = fixture("ec.cert.der");
    const id = Uint8Array.of(1, 2, 3, 4);
    const got = await decodePkcs12(pfx(keyBag(ee.pkcs8, id), certBag(fixture("ca.cert.der"), Uint8Array.of(9)), certBag(ec, id)), "");
    expect(hex(got.certificate)).toBe(hex(ec));
    expect(got.subjectCN).toBe("EC Only");
    await expect(reason(decodePkcs12(pfx(keyBag(ee.pkcs8), certBag(ec)), ""))).resolves.toBe("format");
  });

  it("refuses a file whose certificates don't match the key, or that lacks one", async () => {
    const ee = identity("ee");
    await expect(reason(decodePkcs12(pfx(keyBag(ee.pkcs8), certBag(fixture("ca.cert.der"))), ""))).resolves.toBe("format");
    await expect(reason(decodePkcs12(pfx(keyBag(ee.pkcs8)), ""))).resolves.toBe("format");
    await expect(reason(decodePkcs12(pfx(certBag(ee.certificate)), ""))).resolves.toBe("format");
  });

  it("decrypts a PBES2 key with the HMAC-SHA1 PRF", async () => {
    const ee = identity("ee");
    const got = await decodePkcs12(pfx(shroudedKeyBag(fixture("ee.key.pbes2-sha1.der")), certBag(ee.certificate)), PASSWORD);
    expect(hex(got.pkcs8)).toBe(hex(ee.pkcs8));
    await expect(reason(decodePkcs12(pfx(shroudedKeyBag(fixture("ee.key.pbes2-sha1.der")), certBag(ee.certificate)), "nope"))).resolves.toBe("password");
  });

  it.each(["legacy-rc2-3des.p12", "nomac.p12"])("reads BER with indefinite lengths and constructed OCTET STRINGs (%s)", async (file) => {
    const der = fixture(file);
    const ber = file === "nomac.p12" ? toBer(der) : berPfx(der, bmp(PASSWORD));
    // Indefinite-length constructed OCTET STRINGs, and fewer definite lengths than SEQUENCEs
    expect(Buffer.from(ber).includes(Buffer.from("2480", "hex"))).toBe(true);
    expect(Buffer.from(ber).includes(Buffer.from("3080", "hex"))).toBe(true);
    const got = await decodePkcs12(ber, PASSWORD);
    expect(hex(got.pkcs8)).toBe(hex(identity("ee").pkcs8));
    expect(hex(got.certificate)).toBe(hex(identity("ee").certificate));
    await expect(reason(decodePkcs12(ber, "wrong"))).resolves.toBe("password");
  });

  it.each(FILES.map((f) => f.file))("says 'password' for a wrong password (%s)", async (file) => {
    await expect(reason(decodePkcs12(fixture(file), file.startsWith("empty") ? PASSWORD : "certpas"))).resolves.toBe("password");
  });

  it("says 'password' for an empty password when the file has one", async () => {
    await expect(reason(decodePkcs12(fixture("legacy-rc2-3des.p12"), ""))).resolves.toBe("password");
  });

  it("checks the MAC before trusting anything", async () => {
    const file = fixture("noenc.p12");
    const [top] = nodes(file);
    const [, , macData] = nodes(file, top!.body, top!.end);
    const [digestInfo] = nodes(file, macData!.body, macData!.end);
    const [, digest] = nodes(file, digestInfo!.body, digestInfo!.end);
    const tampered = file.slice();
    tampered[digest!.end - 1] = tampered[digest!.end - 1]! ^ 1;
    await expect(reason(decodePkcs12(tampered, PASSWORD))).resolves.toBe("password");
  });

  it("accepts both encodings of an empty password: no bytes, or the RFC's two zero bytes", async () => {
    const same = (b: Uint8Array) => b;
    const noBytes = berPfx(fixture("noenc.p12"), new Uint8Array(0), same);
    const zeros = berPfx(fixture("noenc.p12"), Uint8Array.of(0, 0), same);
    for (const file of [noBytes, zeros]) {
      expect(hex((await decodePkcs12(file, "")).certificate)).toBe(hex(identity("ee").certificate));
      await expect(reason(decodePkcs12(file, PASSWORD))).resolves.toBe("password");
    }
  });

  it("says 'format' for truncated, empty, padded or foreign files", async () => {
    const file = fixture("legacy-rc2-3des.p12");
    for (let n = 0; n < file.length; n += 37) await expect(reason(decodePkcs12(file.subarray(0, n), PASSWORD))).resolves.toBe("format");
    await expect(reason(decodePkcs12(file.subarray(0, file.length - 1), PASSWORD))).resolves.toBe("format");
    await expect(reason(decodePkcs12(new Uint8Array(Buffer.concat([file, Buffer.from([0])])), PASSWORD))).resolves.toBe("format");
    await expect(reason(decodePkcs12(fixture("ee.cert.der"), PASSWORD))).resolves.toBe("format");
    await expect(reason(decodePkcs12(new TextEncoder().encode("-----BEGIN CERTIFICATE-----\n"), PASSWORD))).resolves.toBe("format");
    const notSequence = file.slice();
    notSequence[0] = 0x31;
    await expect(reason(decodePkcs12(notSequence, PASSWORD))).resolves.toBe("format");
  });

  it("never crashes or hangs on damaged files", async () => {
    const files = [fixture("legacy-rc2-3des.p12"), fixture("aes256.p12"), fixture("nomac.p12"), toBer(fixture("nomac.p12"))];
    let seed = 12345;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const outcomes = new Set<string>();
    for (let i = 0; i < 300; i++) {
      const file = files[i % files.length]!.slice();
      // Bias towards the structure-heavy start of the file, where a flip changes tags and lengths
      for (let k = 0; k < 1 + (i % 3); k++) {
        const at = Math.floor(random() ** 2 * file.length);
        file[at] = file[at]! ^ (1 << Math.floor(random() * 8));
      }
      const outcome = await reason(decodePkcs12(file, PASSWORD));
      outcomes.add(outcome);
      expect(["format", "password", "unsupported", "decoded"]).toContain(outcome);
    }
    expect(outcomes).toContain("format");
    expect(outcomes).toContain("password");
  });

  it("says 'unsupported' for an unknown cipher or MAC algorithm", async () => {
    const legacy = fixture("legacy-rc2-3des.p12");
    // pbeWithSHAAnd40BitRC2-CBC (.6) to the unassigned .7, before the MAC is checked
    await expect(reason(decodePkcs12(patched(legacy, "2a864886f70d010c0106", "2a864886f70d010c0107"), PASSWORD))).resolves.toBe("unsupported");
    // pbeWithSHAAnd3-KeyTripleDES-CBC to pbeWithSHAAnd128BitRC4 on the key bag of a file without a MAC
    await expect(reason(decodePkcs12(patched(fixture("nomac.p12"), "2a864886f70d010c0103", "2a864886f70d010c0101"), PASSWORD))).resolves.toBe("unsupported");
    // SHA-1 to an unknown digest in the MAC
    await expect(reason(decodePkcs12(patched(legacy, "2b0e03021a", "2b0e03021b"), PASSWORD))).resolves.toBe("unsupported");
    // AES-256-CBC to AES-256-GCM
    await expect(reason(decodePkcs12(patched(fixture("aes256.p12"), "60864801650304012a", "60864801650304012e"), PASSWORD))).resolves.toBe("unsupported");
  });

  it("refuses an absurd iteration count instead of spinning", async () => {
    const der = fixture("legacy-rc2-3des.p12");
    const [top] = nodes(der);
    const [version, authSafe, macData] = nodes(der, top!.body, top!.end);
    const [digest, salt] = nodes(der, macData!.body, macData!.end);
    const slice = (n: Node) => der.subarray(n.start, n.end);
    const mac = tlv(0x30, slice(digest!), slice(salt!), tlv(0x02, Uint8Array.of(0x7f, 0xff, 0xff, 0xff)));
    const started = performance.now();
    await expect(reason(decodePkcs12(tlv(0x30, slice(version!), slice(authSafe!), mac), PASSWORD))).resolves.toBe("unsupported");
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
