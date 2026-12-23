/** The server's own pages on this computer: the page handler behind node:http, on 127.0.0.1 only. */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** Room for the key file and the certificate */
const MAX_BODY = 1024 * 1024;

export type Pages = (request: Request) => Promise<Response>;

/** Starts on `port` if it's free, so links and bookmarks keep working, else on any. */
export async function serve(pages: Pages, port: number): Promise<{ origin: string; port: number }> {
  const server = createServer();
  const listen = (p: number) =>
    new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(p, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
  await listen(port).catch(() => listen(0));
  const actual = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${actual}`;
  server.on("request", (req, res) => {
    // Another name for this address means a website pointed its own domain here
    if (req.headers.host !== `127.0.0.1:${actual}`) return void res.writeHead(403).end("Open this page at its 127.0.0.1 address.");
    answer(req, res, origin, pages).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end("Something went wrong. If you were approving an order, look at today's orders before you try again.");
    });
  });
  return { origin, port: actual };
}

async function answer(req: IncomingMessage, res: ServerResponse, origin: string, pages: Pages): Promise<void> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    // Read to its end all the same, so the browser gets the answer
    if (size <= MAX_BODY) chunks.push(chunk);
  }
  if (size > MAX_BODY) return void res.writeHead(413).end("That's too large.");
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) if (value !== undefined) headers.set(name, String(value));
  // Everyone here has the same address: the limits "per address" count together
  headers.set("CF-Connecting-IP", "127.0.0.1");
  const method = req.method ?? "GET";
  // Joined, not resolved: resolving "//evil.example/setup" gives another host, whose own forms would then pass as ours
  const url = origin + (req.url?.startsWith("/") ? req.url : "/");
  const response = await pages(new Request(url, { method, headers, ...(method !== "GET" && method !== "HEAD" && { body: Buffer.concat(chunks) }) }));
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of response.headers) if (name !== "set-cookie") out[name] = value;
  const cookies = response.headers.getSetCookie();
  if (cookies.length) out["set-cookie"] = cookies;
  res.writeHead(response.status, out);
  res.end(Buffer.from(await response.arrayBuffer()));
}
