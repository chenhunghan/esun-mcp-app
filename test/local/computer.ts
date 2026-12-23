/**
 * The owner's own computer: the built command with a data folder of its own,
 * and around it the emulator over HTTPS. Nothing it does leaves this computer.
 */
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Browser, CERTIFICATE_PASSWORD } from "../e2e/browser.js";
import { nextMorning, PIN } from "../e2e/worker.js";
import { EsunEmulator } from "../emulator/emulator.js";
import { FAKE_ACCOUNT, serve } from "../emulator/serve.js";

/** Short: a socket's path has a limit, though the server shouldn't depend on it */
const folder = () => mkdtempSync(join(tmpdir(), "esun-"));

let built: { command: string; dir: string } | undefined;
/** Builds the command, once for each test file. */
export function build(): string {
  if (!built) {
    const dir = folder();
    execFileSync(process.execPath, ["scripts/build-local.mjs", dir]);
    built = { command: join(dir, "index.js"), dir };
    process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
  }
  return built.command;
}

export const until = async (what: string, check: () => boolean | Promise<boolean>, ms = 10_000) => {
  for (const end = Date.now() + ms; !(await check()); await new Promise((r) => setTimeout(r, 25))) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
  }
};

export const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** As a crash or a power cut would, if it's still running. */
export function end(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // It ended by itself
  }
}

export async function startComputer(extra: Record<string, string> = {}) {
  const command = build();
  const root = folder();
  const dir = join(root, "data");
  const bin = join(root, "bin");
  mkdirSync(bin);
  // Instead of a browser window, a line in a file
  for (const name of ["open", "xdg-open"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "$1" >> '${root}/opened'\n`);
    chmodSync(join(bin, name), 0o755);
  }
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "3650", "-subj", "/CN=E.SUN emulator", "-addext", "subjectAltName=DNS:esuntradingapi-simulation.esunsec.com.tw,DNS:api.fugle.tw", "-keyout", join(root, "key.pem"), "-out", join(root, "ca.pem")], { stdio: "ignore" });

  const ahead = nextMorning() - Date.now();
  const emulator = new EsunEmulator({ ...FAKE_ACCOUNT, now: () => Date.now() + ahead });
  /** Runs before the emulator sees a request, and after it answered, to stop time there; or answers instead of it */
  const gate = { before: async (_path: string): Promise<void> => {}, after: async (_path: string): Promise<void> => {}, status: new Map<string, number>() };
  const requests: string[] = [];
  const handle = emulator.handle.bind(emulator);
  emulator.handle = async (method, url, headers, body) => {
    requests.push(url.pathname);
    await gate.before(url.pathname);
    for (const [path, status] of gate.status) if (url.pathname.endsWith(path)) return { status, body: "" };
    const answer = await handle(method, url, headers, body);
    await gate.after(url.pathname);
    return answer;
  };
  const esun = await serve(emulator, 0, { key: readFileSync(join(root, "key.pem"), "utf8"), cert: readFileSync(join(root, "ca.pem"), "utf8") });

  const env: Record<string, string> = {
    PATH: bin,
    HOME: root,
    ESUN_DIR: dir,
    NODE_OPTIONS: `--import=${resolve("test/local/preload.mjs")}`,
    NODE_EXTRA_CA_CERTS: join(root, "ca.pem"),
    TEST_AHEAD_MS: String(ahead),
    TEST_ESUN_PORT: new URL(esun.base).port,
    TEST_NOTES: root,
    ...extra,
  };
  const notes = (name: string) => (existsSync(join(root, name)) ? readFileSync(join(root, name), "utf8").split("\n").filter(Boolean) : []);
  const servers = () => notes("servers").map(Number).filter(running);
  const clients: Client[] = [];
  const children: ChildProcessWithoutNullStreams[] = [];
  const sockets: Socket[] = [];

  return {
    command,
    dir,
    env,
    ahead,
    emulator,
    gate,
    esun: esun.server,
    count: (path: string) => requests.filter((r) => r.endsWith(path)).length,
    /** Addresses outside E.SUN and Fugle it tried to reach: always a mistake */
    strays: () => notes("strays"),
    opened: () => notes("opened"),
    /** Every server process that's running: never more than one */
    servers,
    server: () => {
      const [pid, ...others] = servers();
      if (!pid || others.length) throw new Error(`Expected one server, got ${others.length + (pid ? 1 : 0)}`);
      return pid;
    },

    start(args: string[] = [], more: Record<string, string> = {}): ChildProcessWithoutNullStreams {
      const child = spawn(process.execPath, [command, ...args], { env: { ...env, ...more } });
      children.push(child);
      return child;
    },

    /** Runs the command as in a terminal. */
    run(args: string[], more: Record<string, string> = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
      return new Promise((done) => {
        const child = this.start(args, more);
        let [stdout, stderr] = ["", ""];
        child.stdout.on("data", (d) => (stdout += d));
        child.stderr.on("data", (d) => (stderr += d));
        child.once("close", (code) => done({ code, stdout, stderr }));
      });
    },

    /** A connection to the server, as the command makes it; null when there's no server. */
    async dial() {
      if (!existsSync(join(dir, "server.sock"))) return null;
      // Relative, as a socket's path can have only about 100 characters
      const here = process.cwd();
      process.chdir(dir);
      const socket = connect("server.sock");
      process.chdir(here);
      sockets.push(socket);
      const seen = { answer: "", ended: false };
      socket.on("data", (d) => (seen.answer += d)).on("error", () => undefined).on("close", () => (seen.ended = true));
      await until("the connection", () => !socket.connecting);
      return {
        seen,
        say: async (line: string) => {
          seen.answer = "";
          socket.write(`${line}\n`);
          await until("the server to say something", () => seen.answer !== "" || seen.ended);
        },
        end: () => void socket.destroy(),
      };
    },
    /** Whether the server stays when a command of this version comes. */
    async staysFor(version: string): Promise<boolean> {
      const c = await this.dial();
      await c?.say(`version ${version}`);
      c?.end();
      return !!c && c.seen.answer !== "";
    },

    /** An assistant that starts the command. */
    async assistant(more: Record<string, string> = {}, options?: ConstructorParameters<typeof Client>[1]): Promise<Client> {
      const client = new Client({ name: "e2e", version: "1" }, options);
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [command], env: { ...env, ...more } }));
      clients.push(client);
      return client;
    },

    /** The owner in the settings, after choosing the PIN or typing it. */
    async owner(more: Record<string, string> = {}): Promise<Browser> {
      const { stdout, stderr } = await this.run(["setup"], more);
      const url = /http:\S+/.exec(stdout)?.[0];
      if (!url) throw new Error(`No setup page: ${stdout}${stderr}`);
      const owner = new Browser(new URL(url).origin);
      const isNew = (await owner.open("/setup")).html.includes("Choose a PIN");
      await owner.submit("/setup", isNew ? { "new-pin": PIN, again: PIN } : { action: "pin", pin: PIN });
      return owner;
    },

    async stop(): Promise<void> {
      await Promise.all(clients.map((c) => c.close().catch(() => undefined)));
      for (const child of children) child.kill("SIGKILL");
      for (const socket of sockets) socket.destroy();
      for (const pid of servers()) end(pid);
      esun.server.closeAllConnections();
      await new Promise((r) => esun.server.close(r));
      await until("the server to end", () => servers().length === 0);
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

export type Computer = Awaited<ReturnType<typeof startComputer>>;

/** Turns orders on with these limits. */
export async function allowOrders(owner: Browser, day = "500000", order = "200000"): Promise<void> {
  await owner.submit("/setup", { action: "day", amount: day });
  await owner.submit("/setup", { action: "order", amount: order });
}
/** What the approval page takes there */
export const PASSWORD = { "certificate-password": CERTIFICATE_PASSWORD };
