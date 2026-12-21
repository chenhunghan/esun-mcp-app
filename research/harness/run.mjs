// Drive the native CoreSdk against the fake server.
// Usage: node run.mjs --core <trade-core.darwin-arm64.node> --api http://127.0.0.1:18080/api/v1 \
//        --cert <file.p12> --certpass certpass [--sdktype trade] [--aid A123456789] \
//        [--key fakekey] [--secret fakesecret] -- <call> [<call> ...]
// A call is  method  or  method:<json array of args>,  e.g.  login:["A123456789","pw"]
// Safety: refuses to run unless apiurl and all proxy env vars point at 127.0.0.1/localhost.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const argv = process.argv.slice(2);
const dd = argv.indexOf('--');
const opts = {}; const head = dd >= 0 ? argv.slice(0, dd) : argv;
for (let i = 0; i < head.length; i += 2) opts[head[i].slice(2)] = head[i + 1];
const calls = dd >= 0 ? argv.slice(dd + 1) : [];

const isLocal = (u) => { try { return ['127.0.0.1', 'localhost'].includes(new URL(u).hostname); } catch { return false; } };
if (!isLocal(opts.api)) throw new Error('apiurl must be localhost');
for (const v of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'])
  if (!isLocal(process.env[v])) throw new Error(`env ${v} must point at the local sink`);
if (process.env.NO_PROXY || process.env.no_proxy) throw new Error('NO_PROXY must be unset');

const core = require(opts.core);
const sdk = new core.CoreSdk(opts.api, opts.sdktype ?? 'trade', opts.aid ?? 'A123456789', opts.cert, opts.certpass ?? 'certpass', opts.key ?? 'fakekey', opts.secret ?? 'fakesecret');
for (const c of calls) {
  const i = c.indexOf(':');
  const name = i < 0 ? c : c.slice(0, i);
  const args = i < 0 ? [] : JSON.parse(c.slice(i + 1));
  try {
    const out = name === 'convertWsObject' ? core.convertWsObject(...args) : sdk[name](...args);
    console.log(JSON.stringify({ call: name, args, ok: true, out }));
  } catch (e) {
    console.log(JSON.stringify({ call: name, args, ok: false, err: String(e && e.message || e), code: e && e.code }));
  }
}
