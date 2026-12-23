/**
 * The server as it's deployed, running in Cloudflare's local runtime. The
 * bundle and its bindings come from wrangler and wrangler.jsonc. Around it:
 * every request it makes to E.SUN or Fugle goes to the emulator and any other
 * is refused, and its clock is moved to trading hours.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { convertV4MiniflareOptions, Miniflare, Response, WebSocketPair, type Request, type WebSocket } from "miniflare";
import { unstable_getMiniflareWorkerOptions } from "wrangler";
import type { EsunVault } from "../../src/vault-do.js";
import { EsunEmulator } from "../emulator/emulator.js";
import { FAKE_ACCOUNT } from "../emulator/serve.js";

export const PIN = "246810";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const TAIPEI = 8 * HOUR;
const EMULATED = new Set(["esuntradingapi-simulation.esunsec.com.tw", "api.fugle.tw"]);

/** The next weekday's 10:00 in Taiwan: ahead of the real clock, so nothing the server stores has expired. */
export function nextMorning(): number {
  const now = Date.now();
  for (let t = now - ((now + TAIPEI) % DAY) + 10 * HOUR; ; t += DAY) {
    const weekday = new Date(t + TAIPEI).getUTCDay();
    if (t > now && weekday >= 1 && weekday <= 5) return t;
  }
}

// Evaluated before the server's bundle. Alarms ring by the real clock, so they're moved back.
const clock = (ahead: number) => `
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...args) { if (args.length) super(...args); else super(RealDate.now() + ${ahead}); }
  static now() { return RealDate.now() + ${ahead}; }
};
`;
const entry = (ahead: number) => `
import "./clock.js";
import * as app from "./index.js";
export { EsunSession, EsunVault } from "./index.js";
export class EsunStream extends app.EsunStream {
  constructor(ctx, env) {
    const setAlarm = ctx.storage.setAlarm.bind(ctx.storage);
    ctx.storage.setAlarm = (at, ...rest) => setAlarm(at - ${ahead}, ...rest);
    super(ctx, env);
  }
}
export default app.default;
`;

/** The files wrangler would upload. */
function build(): { path: string; contents: string }[] {
  const dir = mkdtempSync(join(tmpdir(), "esun-e2e-"));
  try {
    const run = spawnSync(process.execPath, [join("node_modules", "wrangler", "bin", "wrangler.js"), "deploy", "--dry-run", "--outdir", dir], { encoding: "utf8", env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
    if (run.status !== 0) throw new Error(`wrangler couldn't build the Worker:\n${run.stdout}${run.stderr}`);
    return readdirSync(dir)
      .filter((f) => f !== "README.md" && !f.endsWith(".map"))
      .map((path) => ({ path, contents: readFileSync(join(dir, path), "utf8") }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

export async function startWorker() {
  const ahead = nextMorning() - Date.now();
  const now = () => Date.now() + ahead;
  const emulator = new EsunEmulator({ ...FAKE_ACCOUNT, now });
  /** The paths the server asked E.SUN and Fugle for */
  const requests: string[] = [];
  /** Requests to anywhere else: always a mistake */
  const strays: string[] = [];
  const sockets = new Set<WebSocket>();

  const outside = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (!EMULATED.has(url.hostname)) {
      strays.push(`${req.method} ${url.host}${url.pathname}`);
      return new Response("Blocked by the test", { status: 599 });
    }
    requests.push(url.pathname);
    if (req.headers.get("Upgrade") !== "websocket") {
      const a = await emulator.handle(req.method, url, [...req.headers] as [string, string][], await req.text());
      return new Response(a.body, { status: a.status, headers: { "content-type": "application/json; charset=utf-8" } });
    }
    const { 0: theirs, 1: ours } = new WebSocketPair();
    const waiting: string[] = [];
    let open = false;
    const stop = emulator.connect(url.href, (frame) => (open ? ours.send(frame) : waiting.push(frame)));
    if (!stop) return new Response(null, { status: 401 });
    ours.accept();
    open = true;
    waiting.forEach((frame) => ours.send(frame));
    sockets.add(ours);
    ours.addEventListener("close", () => {
      sockets.delete(ours);
      stop();
    });
    return new Response(null, { status: 101, webSocket: theirs });
  };

  const { workerOptions } = unstable_getMiniflareWorkerOptions("wrangler.jsonc");
  const options = convertV4MiniflareOptions({
    ...workerOptions,
    modules: [
      { type: "ESModule", path: "entry.js", contents: entry(ahead) },
      { type: "ESModule", path: "clock.js", contents: clock(ahead) },
      ...build().map((m) => ({ type: m.path.endsWith(".js") ? ("ESModule" as const) : ("Text" as const), ...m })),
    ],
    // Over a developer's own .dev.vars, which wrangler reads too
    bindings: { ...(workerOptions.bindings as Record<string, string>), OWNER_PIN: PIN, ESUN_DEMO: "", TOKEN_ENCRYPTION_KEY: "" },
    outboundService: outside,
    // Fixed, so the server keeps its address over a restart
    host: "127.0.0.1",
    port: await freePort(),
  });
  const mf = new Miniflare(options);
  const origin = (await mf.ready).origin;
  return {
    origin,
    emulator,
    strays,
    count: (path: string) => requests.filter((r) => r.endsWith(path)).length,
    connections: () => sockets.size,
    /** How many order updates are recorded, without the check that asking an app's way would start */
    updatesRecorded: async (): Promise<number> => {
      const vaults = (await mf.getDurableObjectNamespace("VAULT")) as unknown as DurableObjectNamespace<EsunVault>;
      return vaults.get(vaults.idFromName("owner")).lastEventSeq();
    },
    /** E.SUN closes its end of the order stream. */
    dropConnections: () => {
      for (const ws of sockets) ws.close(1001, "going away");
    },
    /** Everything starts over with only what it stored, as after a deploy. */
    restart: async () => {
      await mf.setOptions(options);
      if ((await mf.ready).origin !== origin) throw new Error("The server came back at another address");
    },
    stop: () => mf.dispose(),
  };
}
