// Request signing for the E.SUN trading API (everything except login).
//   signature = hex( HMAC-SHA256( key = apiSecret,
//                                 msg = apiKey + timestamp + nonce + path + body ) )
//   timestamp = Unix seconds (UTC), decimal string
//   nonce     = 10 random chars from [A-Za-z0-9]
//   path      = request path relative to the configured API base URL, without the query
//               string (e.g. "/inventory/transactions" for .../api/v1/inventory/transactions?queryType=2)
//   body      = exact request body string ("" for GET)
const enc = new TextEncoder();
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

export function makeNonce(len = 10): string {
  const out: string[] = [];
  const buf = new Uint8Array(1);
  while (out.length < len) {
    crypto.getRandomValues(buf);
    if (buf[0] < 248) out.push(ALNUM[buf[0] % 62]); // 248 = 4*62, avoids modulo bias
  }
  return out.join('');
}

export async function hmacSignature(apiKey: string, apiSecret: string, timestamp: string, nonce: string, path: string, body: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', enc.encode(apiSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(apiKey + timestamp + nonce + path + body)));
  return Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');
}
