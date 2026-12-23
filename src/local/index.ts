/**
 * The command an assistant starts (`npx -y esun-mcp-app`): connects it to the
 * local server over stdio, starting that first if it isn't running. For an
 * assistant it writes nothing of its own to stdout, which belongs to MCP.
 *
 *   esun-mcp-app        for assistants
 *   esun-mcp-app setup  opens the page where the owner adds the E.SUN key and turns orders on
 *   esun-mcp-app reset  forgets everything kept on this computer
 */
import { spawn } from "node:child_process";
import { connect, type Socket } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app } from "./app.js";
import { clearData, enterFolder, runDaemon, socketPath } from "./daemon.js";

const START_MS = 15_000;
const ANSWER_MS = 10_000;
/** Longer than an order being sent can take: a reset waits for it */
const RESET_MS = 120_000;
const atMost = (ms: number) => Number(process.env["LOCAL_ANSWER_MS"] ?? ms);

const base = resolve(process.env[app.dirVariable] ?? join(homedir(), `.${app.name}`));
const dir = join(base, app.subfolder);

const dial = () =>
  new Promise<Socket | null>((done) => {
    const socket = connect(socketPath(dir));
    socket.once("connect", () => done(socket)).once("error", () => done(null));
  });

/** What the server says, "" when it ends instead, null when it's there but says nothing in time. */
async function ask(socket: Socket, what: string, ms: number): Promise<string | null> {
  let answer = "";
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    socket.destroy();
  }, ms);
  socket.write(`${what}\n`);
  try {
    for await (const chunk of socket) answer += String(chunk);
  } catch {
    answer = "";
  }
  clearTimeout(timer);
  return late ? null : answer;
}

const noAnswer = () => new Error(`${app.name} is running but doesn't answer. Restart this computer and try again.`);

/** A connection to a server that stays while it's open; null when there's none, or when it ends to make room for this version. */
async function enter(): Promise<Socket | null> {
  const socket = await dial();
  if (!socket) return null;
  return new Promise((done, fail) => {
    const timer = setTimeout(() => {
      socket.destroy();
      fail(noAnswer());
    }, atMost(ANSWER_MS));
    const answered = (stays: boolean) => {
      clearTimeout(timer);
      done(stays ? socket : null);
    };
    socket.once("data", () => answered(true)).once("close", () => answered(false));
    socket.write(`version ${app.version}\n`);
  });
}

/** A connection to the server, started if needed. */
async function reach(): Promise<Socket> {
  const running = await enter();
  if (running) return running;
  let error = "";
  let ended: number | undefined;
  const start = () => {
    ended = undefined;
    // On its own, so it outlives this assistant. Its first error comes back here.
    const child = spawn(process.execPath, [process.argv[1]!, "serve"], {
      detached: true,
      cwd: homedir(),
      env: { ...process.env, [app.dirVariable]: base },
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    child.stderr.on("data", (d: Buffer) => (error += d));
    child.once("error", (err) => {
      error = err.message;
      ended = 1;
    });
    // "close", not "exit": by then its error has arrived
    child.once("close", (code) => (ended = code ?? 1));
    return child;
  };
  let child = start();
  for (const end = Date.now() + START_MS; Date.now() < end && !ended; await delay(50)) {
    const socket = await enter();
    if (socket) {
      child.stderr.destroy();
      child.unref();
      return socket;
    }
    // Another process had the data: it's starting too, or was just ending
    if (ended === 0) child = start();
  }
  throw new Error(`${app.name} couldn't start. ${error.trim()}`.trim());
}

function openInBrowser(url: string): void {
  const [command, ...args] =
    process.platform === "darwin" ? ["open", url] : process.platform === "win32" ? ["rundll32", "url.dll,FileProtocolHandler", url] : ["xdg-open", url];
  spawn(command!, args, { stdio: "ignore", detached: true })
    .once("error", () => undefined)
    .unref();
}

async function reset(): Promise<void> {
  // The running server erases its own data: from outside, it could go on with what it has open
  for (const end = Date.now() + atMost(RESET_MS); Date.now() < end; await delay(50)) {
    const running = await dial();
    if (running ? (await ask(running, "reset", end - Date.now())) === "done" : clearData(dir)) return;
  }
  throw new Error(`${app.name} is running but didn't answer in time, so your data may still be there. Restart this computer and run reset again.`);
}

async function main(command: string | undefined): Promise<void> {
  if (command !== undefined && !["setup", "reset", "serve"].includes(command)) {
    throw new Error(`Unknown command "${command}". Use setup, reset, or none (for an assistant).`);
  }
  enterFolder(dir);
  if (command === "serve") {
    if (!(await runDaemon(dir))) process.exit(0);
    return;
  }
  if (command === "setup") {
    const url = await ask(await reach(), "setup", atMost(ANSWER_MS));
    if (!url) throw noAnswer();
    console.log(`Opening ${url}\nIf no page opens, open that address in a browser on this computer.`);
    openInBrowser(url);
    return;
  }
  if (command === "reset") {
    await reset();
    console.log("Done. Your PIN, E.SUN key and order settings are deleted from this computer.");
    return;
  }
  const socket = await reach();
  socket.write("mcp\n");
  process.stdin.pipe(socket).pipe(process.stdout);
  let done = false;
  process.stdin.once("end", () => (done = true));
  socket.once("close", () => process.exit(done ? 0 : 1));
}

main(process.argv[2]).catch((err: unknown) => {
  // Not console.error: the server silences it
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
