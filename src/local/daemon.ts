/**
 * The local server: one process for every assistant on this computer, as one
 * Worker is for all of them on Cloudflare. The command an assistant starts
 * connects to it, and starts it first if needed. It ends by itself when
 * nobody needs it.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import { app, type Running } from "./app.js";
import { Objects } from "./objects.js";
import { InUseError, Store } from "./storage.js";
import { serve } from "./web.js";

const CHECK_MS = 30_000;

const databaseFile = (dir: string) => join(dir, "data.sqlite");

/** Relative, since a socket's path can have only about 100 characters: enterFolder() comes first. */
export function socketPath(dir: string): string {
  const id = createHash("sha256").update(dir).digest("hex").slice(0, 16);
  return process.platform === "win32" ? `\\\\.\\pipe\\${app.name}-${id}` : "server.sock";
}

/** The data folder, for this user only. */
export function enterFolder(dir: string): void {
  process.umask(0o077);
  mkdirSync(dir, { recursive: true });
  if (process.platform !== "win32") chmodSync(dir, 0o700);
  process.chdir(dir);
}

/** Resolves when it's ready; false when another process already is the server. */
export async function runDaemon(dir: string, linger = Number(process.env["LOCAL_LINGER_MS"] ?? app.lingerMs)): Promise<boolean> {
  // Nothing is written anywhere, also not by a library: it could hold account data
  for (const method of ["debug", "info", "log", "warn", "error"] as const) console[method] = () => undefined;
  // As on Cloudflare: one that nobody waits for doesn't end the server for everyone
  process.on("unhandledRejection", () => undefined);
  let store: Store;
  try {
    store = new Store(databaseFile(dir));
  } catch (err) {
    if (err instanceof InUseError) return false;
    throw err;
  }

  const objects = new Objects<Running["env"]>(store, app.classes);
  const env = app.env((name) => objects.namespace(name));
  objects.env = env;
  const pin = store.get("local", "pin") as string | undefined;
  if (pin) env.OWNER_PIN = await app.openPin(env, pin);

  /** The last time an assistant left or a page was opened */
  let lastUsed = Date.now();
  /** Page requests at work. One may be sending an order, so the server never ends before it's done. */
  let working = 0;
  let resetting = false;
  const web = await serve(async (request) => {
    if (resetting) return new Response("This server is being reset.", { status: 503 });
    lastUsed = Date.now();
    working++;
    try {
      return await pages(request);
    } finally {
      working--;
    }
  }, Number(store.get("local", "port") ?? 0));
  store.put("local", "port", web.port);
  const running: Running = { env, origin: web.origin };
  const pages = app.pages(running, async (chosen) => {
    // Two pages sent at once: the one kept is the one in use
    if (env.OWNER_PIN) return;
    env.OWNER_PIN = chosen;
    store.put("local", "pin", await app.sealPin(env, chosen));
  });

  const assistants = new Set<Socket>();
  const path = socketPath(dir);
  // Only the holder of the database gets here, so a socket file is left from a crash
  if (process.platform !== "win32") rmSync(path, { force: true });
  const door = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    firstLine(socket, (line, rest) => {
      lastUsed = Date.now();
      if (line === "mcp") {
        assistants.add(socket);
        socket.once("close", () => {
          assistants.delete(socket);
          lastUsed = Date.now();
        });
        serveStdio(() => app.server(running), { transport: new StdioServerTransport(rest, socket) });
      } else if (line === "setup") socket.end(app.setupUrl(running));
      else if (line.startsWith("version ")) {
        // An update: the newer command starts its own server, once nobody uses this one
        if (line === `version ${app.version}` || assistants.size || working) socket.end("stay");
        else stop(socket);
      } else if (line === "reset") reset(socket).catch(() => process.exit(1));
      else socket.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => door.once("error", reject).listen(path, resolve));
  objects.start();

  async function reset(asker: Socket): Promise<void> {
    resetting = true;
    while (working) await delay(50);
    store.clear();
    stop(asker, "done");
  }
  function stop(last?: Socket, answer = ""): void {
    objects.stop();
    // Before the lock goes: the next server makes its own
    if (process.platform !== "win32") rmSync(path, { force: true });
    store.close();
    if (last) last.end(answer, () => process.exit(0));
    else process.exit(0);
  }
  setInterval(() => {
    const alarm = objects.nextAlarm();
    const needed = assistants.size || working || Date.now() - lastUsed < linger || (alarm !== undefined && app.waitsFor(env, alarm));
    if (!needed) stop();
  }, Math.min(CHECK_MS, linger));
  return true;
}

/** Forgets what a server that ended left, also after a crash; false when one is running after all. */
export function clearData(dir: string): boolean {
  const file = databaseFile(dir);
  if (!existsSync(file)) return true;
  try {
    const store = new Store(file);
    store.clear();
    store.close();
  } catch (err) {
    if (err instanceof InUseError) return false;
    // Not a database any more: nothing to open, only to remove
    for (const suffix of ["", "-journal"]) rmSync(file + suffix, { force: true });
  }
  return true;
}

/** What the connection is for, and the rest of what it sends. */
function firstLine(socket: Socket, then: (line: string, rest: PassThrough) => void): void {
  let seen = Buffer.alloc(0);
  const onData = (chunk: Buffer) => {
    seen = Buffer.concat([seen, chunk]);
    const end = seen.indexOf(10);
    if (end < 0) return void (seen.length > 64 && socket.destroy());
    socket.off("data", onData);
    const rest = new PassThrough();
    rest.write(seen.subarray(end + 1));
    socket.pipe(rest);
    then(seen.subarray(0, end).toString(), rest);
  };
  socket.on("data", onData);
}
