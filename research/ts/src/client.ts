// Minimal E.SUN trading API client (login + signed queries + order signing), WebCrypto + fetch only.
import { hmacSignature, makeNonce } from './sign.ts';
import { signOrderPlaintext } from './cms.ts';
import { newOrderPlaintext, orderTime, type OrderObject } from './order.ts';

export type ClientConfig = {
  apiUrl: string;            // e.g. https://esuntradingapi.esunsec.com.tw/api/v1
  apiKey: string;
  apiSecret: string;
  sdkType?: string;          // "trade" (Node/Python trade SDK) or "marketdata"
  sdkVersion?: string;       // "2.2.0"
  fetch?: typeof fetch;
  now?: () => Date;
  nonce?: () => string;
};

export type Session = { token: string; ip: string; nationalID: string; volumeUnit: Record<string, number> };

const te = new TextEncoder();

export class EsunClient {
  cfg: Required<Omit<ClientConfig, 'fetch'>> & { fetch: typeof fetch };
  session: Session | null = null;
  constructor(cfg: ClientConfig) {
    this.cfg = { sdkType: 'trade', sdkVersion: '2.2.0', now: () => new Date(), nonce: makeNonce, ...cfg, fetch: cfg.fetch ?? fetch.bind(globalThis) };
    this.cfg.apiUrl = this.cfg.apiUrl.replace(/\/+$/, '');
  }

  private sdkHeaders(): [string, string][] {
    const { sdkType, sdkVersion } = this.cfg;
    return [['vendor', 'FG'], ['platform', 'javascript'], ['sdk_type', sdkType], ['sdktype', sdkType], ['sdk_version', sdkVersion], ['sdkversion', sdkVersion]];
  }

  async login(account: string, password: string): Promise<Session> {
    const body = JSON.stringify({ account, password });
    const res = await this.cfg.fetch(this.cfg.apiUrl + '/User/Login', {
      method: 'POST',
      headers: [['key', this.cfg.apiKey], ...this.sdkHeaders(), ['content-type', 'application/json']],
      body: te.encode(body),
    });
    const j = await parse(res);
    const d = j.data;
    if (!d || typeof d.token !== 'string' || typeof d.nationalID !== 'string') throw new Error('A00004: response error');
    this.session = { token: d.token, ip: typeof d.ip === 'string' ? d.ip : '', nationalID: d.nationalID, volumeUnit: d.volumeUnitNot1000Mapping ?? {} };
    return this.session;
  }

  /** Signed request. path is relative to apiUrl, may include a query string (not signed). */
  async request(method: 'GET' | 'POST', path: string, body = ''): Promise<any> {
    if (!this.session) throw new Error(': Must login first');
    const ts = String(Math.floor(this.cfg.now().getTime() / 1000));
    const nonce = this.cfg.nonce();
    const sig = await hmacSignature(this.cfg.apiKey, this.cfg.apiSecret, ts, nonce, path.split('?')[0], body);
    const headers: [string, string][] = [
      ...(method === 'POST' ? [['content_type', 'application/json'] as [string, string]] : []),
      ['key', this.cfg.apiKey], ['signature', sig], ['timestamp', ts], ['nonce', nonce],
      ...this.sdkHeaders(), ['authorization', 'Bearer ' + this.session.token],
    ];
    // Uint8Array body: fetch adds no Content-Type, matching the SDK (which sends only "content_type").
    const res = await this.cfg.fetch(this.cfg.apiUrl + path, { method, headers, body: method === 'POST' ? te.encode(body) : undefined });
    return parse(res);
  }

  getInventories() { return this.request('GET', '/inventory/inventories'); }
  getOrderResults() { return this.request('GET', '/trade/orderResult'); }
  getBalance() { return this.request('GET', '/user/BankBalance'); }
  getSettlements() { return this.request('GET', '/inventory/settlements'); }
  getTradeStatus() { return this.request('GET', '/user/TradeStatus'); }
  getMarketStatus() { return this.request('GET', '/util/MarketTime'); }
  getMachineTime() { return this.request('GET', '/util/machineTime'); }
  getKeyInfo() { return this.request('GET', '/user/KeyInfo'); }
  getTransactionsByDate(start: string, end: string) { return this.request('GET', `/inventory/transactions?queryType=0&queryStarted=${start}&queryEnded=${end}`); }
  getOrderResultHistory(start: string, end: string, market = '0') { return this.request('GET', `/trade/orderResultHistory?market=${market}&queryStarted=${start}&queryEnded=${end}`); }

  /** Places an order (CMS-signed). key/cert: the account's certificate (see cms.ts). */
  async order(o: OrderObject, memo: string, key: CryptoKey, certDer: Uint8Array) {
    if (!this.session) throw new Error(': Must login first');
    const plaintext = newOrderPlaintext(o, orderTime(this.cfg.now()), this.session.ip);
    const signature = await signOrderPlaintext(plaintext, key, certDer);
    return this.request('POST', '/trade/order', JSON.stringify({ memo, plaintext, signature }));
  }
}

async function parse(res: Response): Promise<any> {
  const text = await res.text();
  let j: any;
  try { j = JSON.parse(text); } catch { throw new Error('A00001: response parse Error'); }
  if (!res.ok) {
    if (j && j.error && j.error.code !== undefined) throw new Error(`${j.error.code}: ${j.error.message}`);
    throw new Error(`HTTP ${res.status}`);
  }
  return j;
}
