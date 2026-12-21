// Proxy sink: point HTTP_PROXY/HTTPS_PROXY/ALL_PROXY here.
// reqwest sends even 127.0.0.1 traffic through the proxy, so the sink forwards a
// plain-HTTP request ONLY when its absolute-form target is 127.0.0.1/localhost on an
// allowed port (--allow 18080,18081). Everything else (CONNECT, external hosts) is
// logged as a LEAK ATTEMPT and refused; nothing ever leaves the machine.
// Usage: node proxy-sink.mjs --port 18099 --log sink.log --allow 18080
import net from 'node:net';
import fs from 'node:fs';
const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, arr) => (v.startsWith('--') ? a.concat([[v.slice(2), arr[i + 1]]]) : a), []));
const port = Number(args.port || 18099);
const logFile = args.log || 'sink.log';
const allow = new Set(String(args.allow || '18080').split(',').map(Number));
const log = (s) => fs.appendFileSync(logFile, `${new Date().toISOString()} ${s}\n`);
net.createServer((sock) => {
  sock.on('error', () => {});
  sock.once('data', (d) => {
    const first = d.toString('latin1').split('\r\n')[0];
    const [method, target] = first.split(' ');
    let u = null; try { u = new URL(target); } catch {}
    const local = u && u.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(u.hostname) && allow.has(Number(u.port || 80));
    if (method !== 'CONNECT' && local) {
      log(`forward ${first}`);
      const up = net.connect(Number(u.port || 80), '127.0.0.1', () => { up.write(d); sock.pipe(up); up.pipe(sock); });
      up.on('error', () => sock.destroy());
      return;
    }
    log(`LEAK ATTEMPT REFUSED from ${sock.remotePort}\n${d.toString('latin1').slice(0, 4096)}\n----`);
    console.error('[sink] REFUSED: ' + first);
    sock.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  });
}).listen(port, '127.0.0.1', () => console.error(`[sink] listening on 127.0.0.1:${port}`));
