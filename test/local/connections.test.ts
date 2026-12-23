import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createTls, type Server as TlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { fetchOnce, LocalStream } from "../../src/local/connections.js";
import type { StreamConnection } from "../../src/stream.js";

const servers: (Server | TlsServer)[] = [];
const sockets = new Set<Socket>();
const listen = async <S extends Server | TlsServer>(server: S): Promise<{ server: S; port: number }> => {
  servers.push(server);
  server.on("connection", (s: Socket) => sockets.add(s.on("close", () => sockets.delete(s))));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, port: (server.address() as AddressInfo).port };
};
afterEach(() => {
  for (const s of sockets) s.destroy();
  for (const s of servers.splice(0)) s.close();
});

describe("requests to E.SUN from this computer", () => {
  let tls: { key: string; cert: string };
  let requests: { method: string; headers: Record<string, unknown>; body: string }[];
  beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), "esun-"));
    const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=test", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert], { stdio: "ignore" });
    tls = { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
    rmSync(dir, { recursive: true, force: true });
    // Only this process, and it talks only to the server below
    vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
  });
  afterAll(() => void vi.unstubAllEnvs());

  const server = async (answer: (res: import("node:http").ServerResponse, n: number) => void) => {
    requests = [];
    const { port } = await listen(
      createTls(tls, (req, res) => {
        let body = "";
        req.on("data", (d) => (body += d));
        req.on("end", () => {
          requests.push({ method: req.method!, headers: req.headers, body });
          answer(res, requests.length);
        });
      }),
    );
    return `https://127.0.0.1:${port}/api/v1/trade/order`;
  };
  const order = { method: "POST", headers: [["authorization", "Bearer t"], ["content-type", "application/json"]] as [string, string][], body: new TextEncoder().encode('{"an":"order"}') };

  it("carries the request, and gives the answer", async () => {
    const url = await server((res) => res.writeHead(400, { "content-type": "application/json" }).end('{"error":"é"}'));
    const res = await fetchOnce(url, order);
    expect([res.status, await res.text()]).toEqual([400, '{"error":"é"}']);
    // It reads no compressed answer, so it must ask for none: saying nothing allows any
    expect(requests).toMatchObject([{ method: "POST", body: '{"an":"order"}', headers: { authorization: "Bearer t", "user-agent": "node", "accept-encoding": "identity" } }]);
  });

  it("goes out once, also when the answer asks for another try", async () => {
    // Node's own fetch sends it again after a 421
    for (const status of [421, 408, 429, 503]) {
      const url = await server((res, n) => res.writeHead(n === 1 ? status : 200).end());
      expect((await fetchOnce(url, order)).status).toBe(status);
      expect(requests).toHaveLength(1);
    }
    const redirect = await server((res) => res.writeHead(307, { location: "/elsewhere" }).end());
    expect((await fetchOnce(redirect, order)).status).toBe(307);
    expect(requests).toHaveLength(1);
  });

  it("goes out once when the connection breaks before the answer", async () => {
    const url = await server((res) => res.destroy());
    await expect(fetchOnce(url, order)).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 100));
    expect(requests).toHaveLength(1);
  });

  it("gives up when it's told to, with the reason", async () => {
    const url = await server(() => undefined);
    await expect(fetchOnce(url, { ...order, signal: AbortSignal.timeout(100) })).rejects.toMatchObject({ name: "TimeoutError" });
    // Also while the answer is still coming
    const slow = await server((res) => void res.writeHead(200).write("half"));
    const res = await fetchOnce(slow, { ...order, signal: AbortSignal.timeout(200) });
    await expect(res.text()).rejects.toThrow();
  });
});

describe("the order stream from this computer", () => {
  class Stream extends LocalStream {
    dial = (url: string, ms: number): Promise<StreamConnection> => this.openSocket(url, ms);
  }
  const dial = (port: number, ms = 5000) => new Stream({ storage: {} } as never, {} as never).dial(`ws://127.0.0.1:${port}/ws?token=t`, ms);

  it("tells nothing until it's accepted, then everything, also what came first", async () => {
    const { server, port } = await listen(createServer());
    server.close();
    const wss = new WebSocketServer({ port, host: "127.0.0.1" });
    const closed = new Promise((r) => wss.once("connection", (ws) => ws.once("close", r)));
    wss.once("connection", (ws) => {
      ws.send("first");
      setTimeout(() => ws.send(Buffer.from("second")), 50);
    });
    await new Promise((r) => wss.once("listening", r));
    const { status, webSocket } = await dial(port);
    expect(status).toBe(101);
    await new Promise((r) => setTimeout(r, 100));
    const heard: unknown[] = [];
    webSocket!.accept();
    webSocket!.addEventListener("message", (e) => heard.push(e.data));
    await vi.waitFor(() => expect(heard).toHaveLength(2));
    expect(heard[0]).toBe("first");
    expect(new TextDecoder().decode(heard[1] as ArrayBuffer)).toBe("second");
    webSocket!.close(1000);
    await closed;
    wss.close();
  });

  it("says with which status it was refused", async () => {
    const { port } = await listen(createServer((s) => s.once("data", () => s.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n"))));
    expect(await dial(port)).toEqual({ status: 401, webSocket: null });
  });

  it("gives up a server that doesn't answer, and leaves no connection behind", async () => {
    const { port } = await listen(createServer((s) => s.resume()));
    await expect(dial(port, 200)).rejects.toThrow();
    await vi.waitFor(() => expect(sockets.size).toBe(0));
  });

  it("fails when nothing listens", async () => {
    const { server, port } = await listen(createServer());
    await new Promise((r) => server.close(r));
    await expect(dial(port)).rejects.toThrow("ECONNREFUSED");
  });
});
