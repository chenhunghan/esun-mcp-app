/**
 * The local server: one process for every assistant on this computer, as one
 * Worker is for all of them on Cloudflare. The command an assistant starts
 * connects to it, and starts it first if needed. It ends by itself when
 * nobody needs it.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { PassThrough, type Duplex, type Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import { app, type Running } from "./app.js";
import { Objects } from "./objects.js";
import { InUseError, isBroken, Lock, Store } from "./storage.js";
import { serve } from "./web.js";

const CHECK_MS = 30_000;
/** The answer to a command that can go on with this server. One byte, so it never comes in parts. */
export const STAYS = "y";
export const SERVER_ID_LENGTH = 64;

const databaseFile = (dir: string) => join(dir, "data.sqlite");

const idFile = (dir: string) => join(dir, "server.id");

/**
 * What the running server answers to "hello", new each time one starts. Only
 * this user can read it. On Windows any user could take the server's place
 * while it's off, since a pipe isn't in the folder.
 */
export function serverId(dir: string): string {
  try {
    return readFileSync(idFile(dir), "utf8");
  } catch {
    return "";
  }
}

/** For the one process that may use the data, until it ends; null when another has it. */
export function lockData(dir: string): Lock | null {
  try {
    return new Lock(join(dir, "lock"));
  } catch (err) {
    if (err instanceof InUseError) return null;
    throw err;
  }
}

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
  const lock = lockData(dir);
  if (!lock) return false;
  const store = new Store(databaseFile(dir));

  const objects = new Objects<Running["env"]>(store, app.classes);
  const env = app.env((name) => objects.namespace(name));
  objects.env = env;
  const pin = store.get("local", "pin") as string | undefined;
  if (pin) env.OWNER_PIN = await app.openPin(env, pin);

  /** The last time an assistant left or a page was opened */
  let lastUsed = Date.now();
  /** Page requests at work. One may be sending an order, so the server never ends before it's done. */
  let working = 0;
  let ending = false;
  const web = await serve(async (request) => {
    if (ending) return new Response("This server is ending.", { status: 503 });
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
  const pages = app.pages(running, (chosen) => keepPin(store, env, chosen));

  /** The commands told to go on with this server: it doesn't end for a newer version, or by itself, while one is connected */
  const users = new Set<Socket>();
  const path = socketPath(dir);
  const id = randomBytes(SERVER_ID_LENGTH / 2).toString("hex");
  writeFileSync(idFile(dir), id);
  // Only the holder of the lock gets here, so a socket file is left from a crash
  if (process.platform !== "win32") rmSync(path, { force: true });
  const door = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    hear(socket, socket);
  });
  await new Promise<void>((resolve, reject) => door.once("error", reject).listen(path, resolve));
  objects.start();

  function hear(socket: Socket, from: Readable): void {
    nextLine(socket, from, (line, rest) => {
      // Nothing begins here any more: the command starts a new server once this one has ended
      if (ending) return void socket.destroy();
      lastUsed = Date.now();
      if (line === "hello") {
        socket.write(id);
        hear(socket, rest);
      } else if (line.startsWith("version ")) {
        // An update, or an older version that the owner named: that command starts its own server, once nobody uses this one
        if (line !== `version ${app.version}` && !users.size && !working) return stop(socket);
        // Counted before it's told so, on the connection it goes on with: nothing can end the server in between
        users.add(socket);
        socket.once("close", () => {
          users.delete(socket);
          lastUsed = Date.now();
        });
        socket.write(STAYS);
        hear(socket, rest);
      } else if (line === "mcp") serveAssistant(socket, rest, () => app.server(running));
      else if (line === "setup") socket.end(app.setupUrl(running));
      else if (line === "reset") reset(socket).catch(() => process.exit(1));
      else socket.destroy();
    });
  }
  async function reset(asker: Socket): Promise<void> {
    ending = true;
    while (working) await delay(50);
    store.clear();
    stop(asker, "done");
  }
  function stop(last?: Socket, answer = ""): void {
    ending = true;
    objects.stop();
    // Before the lock goes: the next server makes its own
    if (process.platform !== "win32") rmSync(path, { force: true });
    store.close();
    // Needed here also to keep it: an object nothing refers to is collected, which releases it
    lock!.release();
    if (last) last.end(answer, () => process.exit(0));
    else process.exit(0);
  }
  setInterval(() => {
    const alarm = objects.nextAlarm();
    const needed = users.size || working || Date.now() - lastUsed < linger || (alarm !== undefined && app.waitsFor(env, alarm));
    if (!needed) stop();
  }, Math.min(CHECK_MS, linger));
  return true;
}

/** The first PIN chosen is the one in use, once it's on the disk; false for any other. */
export async function keepPin(store: Pick<Store, "put" | "commit">, env: Running["env"], chosen: string): Promise<boolean> {
  const sealed = await app.sealPin(env, chosen);
  // Another page was sent at the same time
  if (env.OWNER_PIN) return false;
  store.put("local", "pin", sealed);
  store.commit();
  env.OWNER_PIN = chosen;
  return true;
}

/** One assistant's session. It ends with the connection, also when that breaks off: else its subscriptions would go on asking E.SUN. */
export function serveAssistant(socket: Duplex, input: PassThrough, server: () => McpServer | Promise<McpServer>): void {
  const session = serveStdio(server, { transport: new StdioServerTransport(input, socket) });
  socket.once("close", () => void session.close().catch(() => undefined));
}

/** Forgets what a server that ended left, also after a crash; false when one is running after all. */
export function clearData(dir: string): boolean {
  const lock = lockData(dir);
  if (!lock) return false;
  const file = databaseFile(dir);
  try {
    if (!existsSync(file)) return true;
    const store = new Store(file);
    try {
      store.clear();
    } finally {
      store.close();
    }
  } catch (err) {
    if (!isBroken(err)) throw err;
    for (const suffix of ["", "-journal"]) rmSync(file + suffix, { force: true });
  } finally {
    lock.release();
  }
  return true;
}

/** The next line a command says, and the rest of what it sends. */
function nextLine(socket: Socket, from: Readable, then: (line: string, rest: PassThrough) => void): void {
  let seen = Buffer.alloc(0);
  const onData = (chunk: Buffer) => {
    seen = Buffer.concat([seen, chunk]);
    const end = seen.indexOf(10);
    if (end < 0) return void (seen.length > 64 && socket.destroy());
    from.off("data", onData);
    const rest = new PassThrough();
    rest.write(seen.subarray(end + 1));
    from.pipe(rest);
    then(seen.subarray(0, end).toString(), rest);
  };
  from.on("data", onData);
}
