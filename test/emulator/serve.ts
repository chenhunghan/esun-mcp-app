/**
 * The emulator on a local port, for E.SUN's own SDK or anything else that
 * needs a server: `npm run emulator -- [port]`. Fake credentials only.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EsunEmulator, type EmulatorOptions } from "./emulator.js";

const cert = readFileSync(fileURLToPath(new URL("../fixtures/esun/cert1/cert.pem", import.meta.url).href), "utf8").replace(/-----[^-]+-----|\s+/g, "");

/** The account every emulator run uses; its certificate is test/fixtures/esun/cert1 */
export const FAKE_ACCOUNT: EmulatorOptions = {
  apiKey: "fakekey123456789",
  apiSecret: "fakesecret",
  account: "88400001111",
  password: "fakepw",
  nationalID: "A123456789",
  acct: "99900001111",
  certificate: new Uint8Array(Buffer.from(cert, "base64")),
};

/** With `tls` as E.SUN itself answers: only over HTTPS. */
export async function serve(emulator: EsunEmulator, port = 0, tls?: { key: string; cert: string }): Promise<{ server: Server; base: string }> {
  const answer: RequestListener = (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const headers = Object.entries(req.headers).map(([k, v]): [string, string] => [k, String(v)]);
      emulator.handle(req.method ?? "GET", new URL(req.url ?? "/", "http://127.0.0.1"), headers, Buffer.concat(chunks).toString("utf8")).then(
        (a) => res.writeHead(a.status, { "content-type": "application/json; charset=utf-8" }).end(a.body),
        () => res.writeHead(500).end(),
      );
    });
  };
  const server = tls ? createTlsServer(tls, answer) : createServer(answer);
  server.on("upgrade", (req, socket) => {
    const write = (text: string) => {
      const payload = Buffer.from(text);
      const head = payload.length < 126 ? Buffer.from([0x81, payload.length]) : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff]);
      socket.write(Buffer.concat([head, payload]));
    };
    const waiting: string[] = [];
    let ready = false;
    const stop = emulator.connect(new URL(req.url ?? "/", "http://127.0.0.1").href, (frame) => (ready ? write(frame) : waiting.push(frame)));
    if (!stop) return void socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    ready = true;
    waiting.forEach(write);
    socket.on("data", (b: Buffer) => {
      if ((b[0]! & 0x0f) === 8) socket.end(Buffer.from([0x88, 2, 0x03, 0xe8]));
    });
    socket.on("close", stop);
    socket.on("error", stop);
  });
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  return { server, base: `${tls ? "https" : "http"}://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { base } = await serve(new EsunEmulator(FAKE_ACCOUNT), Number(process.argv[2] ?? 18_080));
  process.stdout.write(`E.SUN emulator at ${base}/api/v1 (fake account ${FAKE_ACCOUNT.account}, password ${FAKE_ACCOUNT.password}, certificate password certpass)\n`);
}
