// Fake E.SUN API server. Logs every request in full (JSONL) and answers from a
// responses file that is re-read on each request, so responses can be tuned live.
// Usage: node fake-server.mjs --port 18080 --log requests.jsonl --responses responses.json
// responses.json: { "POST /api/v1/foo": {"status":200,"headers":{},"json":{...}} | {"body":"raw"} , "*": {...} }
// Keys are matched as "METHOD path" (path without query), then "path", then "*".
import http from 'node:http';
import fs from 'node:fs';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, arr) => (v.startsWith('--') ? a.concat([[v.slice(2), arr[i + 1]]]) : a), []));
const port = Number(args.port || 18080);
const logFile = args.log || 'requests.jsonl';
const respFile = args.responses;

function pick(method, path) {
  let table = {};
  if (respFile && fs.existsSync(respFile)) table = JSON.parse(fs.readFileSync(respFile, 'utf8'));
  return table[`${method} ${path}`] ?? table[path] ?? table['*'] ?? { status: 200, json: {} };
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://x');
    const r = pick(req.method, url.pathname);
    const body = r.json !== undefined ? JSON.stringify(r.json) : (r.body ?? '');
    const entry = {
      t: new Date().toISOString(),
      method: req.method, url: req.url, path: url.pathname, query: Object.fromEntries(url.searchParams),
      httpVersion: req.httpVersion, rawHeaders: req.rawHeaders,
      bodyUtf8: raw.toString('utf8'), bodyB64: raw.toString('base64'),
      response: { status: r.status ?? 200, body },
    };
    fs.appendFileSync(logFile, JSON.stringify(entry) + '\n');
    console.error(`[fake] ${req.method} ${req.url} (${raw.length} bytes) -> ${r.status ?? 200}`);
    res.writeHead(r.status ?? 200, { 'content-type': 'application/json', ...(r.headers || {}) });
    res.end(body);
  });
});
server.listen(port, '127.0.0.1', () => console.error(`[fake] listening on 127.0.0.1:${port}`));
