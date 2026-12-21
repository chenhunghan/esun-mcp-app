// Verifies the TS implementation against requests captured from the official native core.
// Run: node test/vectors.test.ts [vectorsDir]   (Node >= 23 runs .ts directly)
// Only the test uses node:fs; src/ is WebCrypto + fetch only.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { hmacSignature } from '../src/sign.ts';
import { importSigningKey, pemToDer, signOrderPlaintext, b64 } from '../src/cms.ts';
import { newOrderPlaintext, modifyVolumePlaintext, modifyPricePlaintext, orderTime } from '../src/order.ts';
import { EsunClient } from '../src/client.ts';

const dir = process.argv[2] ?? new URL('../../vectors/', import.meta.url).pathname;
const reqs = readFileSync(dir + '/requests.jsonl', 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const results = readFileSync(dir + '/sdk-results.jsonl', 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const hdrs = (e: any) => { const h: Record<string, string> = {}; for (let i = 0; i < e.rawHeaders.length; i += 2) h[e.rawHeaders[i]] = e.rawHeaders[i + 1]; return h; };
const BASE = '/api/v1';
let n = 0;

// 1. HMAC signature of every signed request
for (const e of reqs) {
  const h = hdrs(e);
  if (!h.signature) continue;
  const path = e.path.startsWith(BASE) ? e.path.slice(BASE.length) : e.path;
  assert.equal(await hmacSignature(h.key, 'fakesecret', h.timestamp, h.nonce, path, e.bodyUtf8), h.signature, `hmac ${e.method} ${e.url}`);
  n++;
}
console.log(`ok  HMAC re-derived for ${n} captured requests`);

// 2. CMS SignedData, byte-for-byte, and plaintext reconstruction
const key = await importSigningKey(pemToDer(readFileSync(dir + '/cert1/key.pem', 'utf8')));
const cert = pemToDer(readFileSync(dir + '/cert1/cert.pem', 'utf8'));
const orderCalls = results.filter((r) => ['order', 'modifyVolume', 'modifyPrice'].includes(r.call));
const orderReqs = reqs.filter((e) => /\/trade\/(order|modifyVolume|modifyPrice)$/.test(e.path));
assert.equal(orderCalls.length, orderReqs.length);
for (let i = 0; i < orderReqs.length; i++) {
  const body = JSON.parse(orderReqs[i].bodyUtf8);
  assert.equal(await signOrderPlaintext(body.plaintext, key, cert), body.signature, `cms ${orderReqs[i].path}`);
  const parts = body.plaintext.split('_');
  const time = parts[17], ip = parts[18];
  const c = orderCalls[i];
  const expected = c.call === 'order' ? newOrderPlaintext(c.args[0], time, ip)
    : c.call === 'modifyVolume' ? modifyVolumePlaintext(c.args[0], c.args[1], time, ip)
    : modifyPricePlaintext(c.args[0], c.args[1], c.args[2], time, ip);
  assert.equal(expected, body.plaintext, `plaintext ${c.call}`);
  if (c.call === 'order') assert.equal(body.memo, c.args[1] ?? '');
}
console.log(`ok  CMS SignedData byte-identical and plaintext rebuilt for ${orderReqs.length} order/modify requests`);
assert.equal(orderTime(new Date(Date.UTC(2024, 11, 31, 1, 30, 15, 123))), '20241231093015123');

// 3. Client request shape vs captured login + getInventories (same header names/order, valid signature)
const captured = (p: string) => reqs.find((e) => e.path === p)!;
const sent: { url: string; init: RequestInit }[] = [];
const fakeFetch = async (url: any, init: any) => {
  sent.push({ url: String(url), init });
  const e = reqs.find((r) => 'http://127.0.0.1:18080' + r.path === String(url).split('?')[0]);
  return new Response(e.response.body, { status: e.response.status });
};
const client = new EsunClient({ apiUrl: 'http://127.0.0.1:18080/api/v1', apiKey: 'fakekey', apiSecret: 'fakesecret', fetch: fakeFetch as any });
const s = await client.login('A123456789', 'fakepw');
assert.deepEqual(s, { token: 'TOK123', ip: '1.2.3.4', nationalID: 'A123456789', volumeUnit: { '9999': 100 } });
const inv = await client.getInventories();
assert.equal(inv.data.stksums[0].stkNo, '2884');
const names = (init: RequestInit) => (init.headers as [string, string][]).map(([k]) => k);
const capNames = (e: any) => Object.keys(hdrs(e)).filter((k) => !['content-length', 'accept', 'host'].includes(k));
assert.deepEqual(names(sent[0].init), capNames(captured('/api/v1/User/Login')));
assert.deepEqual(JSON.parse(new TextDecoder().decode(sent[0].init.body as Uint8Array)), JSON.parse(captured('/api/v1/User/Login').bodyUtf8));
assert.deepEqual(names(sent[1].init), capNames(captured('/api/v1/inventory/inventories')));
const h1 = Object.fromEntries(sent[1].init.headers as [string, string][]);
assert.equal(await hmacSignature('fakekey', 'fakesecret', h1.timestamp, h1.nonce, '/inventory/inventories', ''), h1.signature);
assert.match(h1.nonce, /^[A-Za-z0-9]{10}$/);
for (const k of ['vendor', 'platform', 'sdk_type', 'sdktype', 'sdk_version', 'sdkversion', 'authorization', 'key'])
  assert.equal(h1[k], hdrs(captured('/api/v1/inventory/inventories'))[k], k);
console.log('ok  client login + getInventories match captured request shape');
console.log('all vector tests passed');
