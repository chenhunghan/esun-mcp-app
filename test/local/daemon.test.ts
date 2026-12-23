import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair, PassThrough } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { McpServer } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearData, keepPin, lockData, serveAssistant } from "../../src/local/daemon.js";
import { testEnv } from "../support/env.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "esun-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("a data file that can't be opened", () => {
  it("is deleted by a reset, but never while another process has the folder", () => {
    const file = join(dir, "data.sqlite");
    const other = lockData(dir)!;
    writeFileSync(file, "not a database".repeat(1000));
    expect(clearData(dir)).toBe(false);
    expect(existsSync(file)).toBe(true);
    other.release();
    expect(clearData(dir)).toBe(true);
    expect(existsSync(file)).toBe(false);
    lockData(dir)!.release();
  });

  it("is left as it is when it isn't broken", () => {
    const file = join(dir, "data.sqlite");
    const backup = new DatabaseSync(file);
    backup.exec("BEGIN EXCLUSIVE");
    expect(() => clearData(dir)).toThrow("locked");
    expect(existsSync(file)).toBe(true);
    backup.close();
    lockData(dir)!.release();
  });
});

describe("the PIN chosen on the first page", () => {
  const disk = (commit: () => void) => {
    const kept: unknown[] = [];
    return { kept, store: { put: (_: string, __: string, value: unknown) => void kept.push(value), commit } };
  };

  it("is in use only once it's on the disk", async () => {
    const env = testEnv({ OWNER_PIN: undefined });
    const inUse: unknown[] = [];
    await keepPin(disk(() => inUse.push(env.OWNER_PIN)).store, env, "123456");
    expect(inUse).toEqual([undefined]);
    expect(env.OWNER_PIN).toBe("123456");

    const other = testEnv({ OWNER_PIN: undefined });
    const full = disk(() => {
      throw new Error("disk full");
    });
    await expect(keepPin(full.store, other, "123456")).rejects.toThrow("disk full");
    expect(other.OWNER_PIN).toBeUndefined();
  });

  it("is the first of two sent at once", async () => {
    const env = testEnv({ OWNER_PIN: undefined });
    const { kept, store } = disk(() => undefined);
    const saved = await Promise.all([keepPin(store, env, "123456"), keepPin(store, env, "654321")]);
    expect(kept).toHaveLength(1);
    // Each page can say whether its own was
    expect(saved).toEqual([env.OWNER_PIN === "123456", env.OWNER_PIN === "654321"]);
  });
});

describe("an assistant's session", () => {
  it("ends when its connection breaks off, without waiting for an end of what it sends", async () => {
    const [ours, theirs] = duplexPair();
    let ended = 0;
    serveAssistant(ours, ours.pipe(new PassThrough()), () => {
      const server = new McpServer({ name: "t", version: "1" });
      server.server.onclose = () => ended++;
      return server;
    });
    const answer = new Promise((r) => theirs.once("data", r));
    theirs.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } })}\n`);
    await answer;
    ours.destroy();
    await new Promise((r) => setTimeout(r, 50));
    expect(ended).toBe(1);
  });
});
