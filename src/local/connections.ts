/** How this server reaches E.SUN from Node, where Cloudflare's own ways don't exist or would do more than asked. */
import { request } from "node:https";
import { Readable } from "node:stream";
import WebSocket from "ws";
import { EsunSession } from "../session.js";
import { EsunStream, type StreamConnection } from "../stream.js";

/** What Node's fetch says of itself: E.SUN's servers are known to answer it. But a compressed answer wouldn't be read here. */
const LIKE_FETCH = { accept: "*/*", "accept-language": "*", "sec-fetch-mode": "cors", "user-agent": "node", "accept-encoding": "identity" };

/**
 * fetch, but each request goes out once, on a connection of its own. Node's
 * fetch sends one again by itself after an HTTP 421, and E.SUN makes a second
 * order of the same bytes sent twice.
 */
export const fetchOnce = (url: string, init: RequestInit = {}): Promise<Response> =>
  new Promise((resolve, reject) => {
    const { signal } = init;
    const headers = { ...Object.fromEntries(init.headers as [string, string][]), ...LIKE_FETCH };
    const req = request(url, { method: init.method ?? "GET", headers, agent: false, ...(signal && { signal }) }, (res) => {
      const status = res.statusCode!;
      try {
        const empty = status === 204 || status === 205 || status === 304;
        if (empty) res.resume();
        resolve(new Response(empty ? null : (Readable.toWeb(res) as unknown as ReadableStream), { status }));
      } catch (err) {
        res.destroy();
        reject(err);
      }
    });
    req.on("error", (err) => reject(signal?.aborted ? signal.reason : err));
    req.end(init.body as Uint8Array | null | undefined);
  });

export class LocalSession extends EsunSession {
  protected override fetchEsun(url: string, init?: RequestInit): Promise<Response> {
    return fetchOnce(url, init);
  }
}

export class LocalStream extends EsunStream {
  /** With the ws package: Node's own WebSocket hides the status of a refusal, and can't give up a connection that doesn't open. */
  protected override openSocket(url: string, timeoutMs: number): Promise<StreamConnection> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { perMessageDeflate: false, headers: { "user-agent": LIKE_FETCH["user-agent"] } });
      ws.binaryType = "arraybuffer";
      const timer = setTimeout(() => ws.terminate(), timeoutMs);
      const settled = (c: StreamConnection) => {
        clearTimeout(timer);
        resolve(c);
      };
      ws.once("open", () => {
        // Nothing is read until accept(), so the first message isn't missed
        ws.pause();
        settled({ status: 101, webSocket: Object.assign(ws, { accept: () => ws.resume() }) as unknown as StreamConnection["webSocket"] });
      });
      ws.once("unexpected-response", (req, res) => {
        req.destroy();
        settled({ status: res.statusCode ?? 0, webSocket: null });
      });
      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }
}
