/** What the Durable Objects keep, in one SQLite file that only one process uses. */
import type { DatabaseSync } from "node:sqlite";
import { deserialize, serialize } from "node:v8";

export class InUseError extends Error {}

export interface ListOptions {
  prefix?: string;
  start?: string;
  limit?: number;
}

/** Not imported at the top: older Node versions don't have it, and some that do print a warning when it loads. */
function sqlite(): typeof import("node:sqlite") {
  const warn = process.emitWarning;
  process.emitWarning = () => undefined;
  try {
    const found = process.getBuiltinModule?.("node:sqlite");
    if (found) return found;
  } finally {
    process.emitWarning = warn;
  }
  throw new Error(`It needs Node.js 24 or newer, and this is ${process.version}. Get the newest from https://nodejs.org.`);
}

/**
 * - An order marked as being sent must still be marked after a power cut, or it
 *   could be confirmed again. On a Mac only fullfsync makes the disk write it.
 * - What was removed or replaced, such as an old key, doesn't stay readable in
 *   the file (secure_delete) or in its journal (journal_mode).
 */
const SETTINGS = "PRAGMA locking_mode = EXCLUSIVE; PRAGMA synchronous = FULL; PRAGMA fullfsync = ON; PRAGMA secure_delete = ON; PRAGMA journal_mode = TRUNCATE";

/** Whether the file isn't a database any more, so there's nothing in it to read. */
export const isBroken = (err: unknown): boolean => [11, 26].includes(((err as { errcode?: number }).errcode ?? 0) & 0xff);

/**
 * Held by the one process that may use or delete the data, until it ends,
 * however it ends. A file of its own, always empty: a broken data file can't
 * be locked, and deleting it must not hit the new one of a server that just started.
 */
export class Lock {
  private db: DatabaseSync;

  /** Throws InUseError while another process has it. */
  constructor(file: string) {
    this.db = new (sqlite().DatabaseSync)(file);
    try {
      this.db.exec("BEGIN EXCLUSIVE");
    } catch (err) {
      this.db.close();
      if (/locked|busy/i.test(String(err))) throw new InUseError();
      throw err;
    }
  }

  release(): void {
    this.db.close();
  }
}

export class Store {
  private db: DatabaseSync;
  private writing = false;

  /** Only for the holder of the Lock. */
  constructor(file: string) {
    this.db = new (sqlite().DatabaseSync)(file);
    try {
      this.db.exec(`${SETTINGS};
        CREATE TABLE IF NOT EXISTS kv (object TEXT, key TEXT, value BLOB NOT NULL, PRIMARY KEY (object, key)) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS alarms (object TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID;
      `);
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  /**
   * What one step writes is kept whole or not at all, as on Cloudflare: a crash
   * leaves no half-done step. A failed write that nobody waits for ends the
   * process, so nothing goes on from what isn't stored.
   */
  private write(sql: string, ...values: (string | number | Uint8Array)[]): number {
    if (!this.writing) {
      this.db.exec("BEGIN");
      this.writing = true;
      setImmediate(() => this.commit());
    }
    return Number(this.db.prepare(sql).run(...values).changes);
  }

  /** Puts what was written on the disk. Called before anyone hears that it was. */
  commit(): void {
    if (!this.writing) return;
    this.writing = false;
    try {
      this.db.exec("COMMIT");
    } catch (err) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw err;
    }
  }

  get(object: string, key: string): unknown {
    const row = this.db.prepare("SELECT value FROM kv WHERE object = ? AND key = ?").get(object, key);
    return row && deserialize(row["value"] as Uint8Array);
  }
  put(object: string, key: string, value: unknown): void {
    this.write("INSERT OR REPLACE INTO kv VALUES (?, ?, ?)", object, key, serialize(value));
  }
  delete(object: string, key: string): boolean {
    return this.write("DELETE FROM kv WHERE object = ? AND key = ?", object, key) > 0;
  }
  list(object: string, { prefix = "", start = "", limit = -1 }: ListOptions): Map<string, unknown> {
    const rows = this.db.prepare("SELECT key, value FROM kv WHERE object = ? AND key >= ? AND substr(key, 1, length(?)) = ? ORDER BY key LIMIT ?").all(object, start, prefix, prefix, limit);
    return new Map(rows.map((r) => [r["key"] as string, deserialize(r["value"] as Uint8Array)]));
  }

  alarms(): Map<string, number> {
    return new Map(this.db.prepare("SELECT object, at FROM alarms").all().map((r) => [r["object"] as string, r["at"] as number]));
  }
  setAlarm(object: string, at: number | null): void {
    if (at === null) this.write("DELETE FROM alarms WHERE object = ?", object);
    else this.write("INSERT OR REPLACE INTO alarms VALUES (?, ?)", object, at);
  }

  /** Forgets everything. The file stays, so no other process can slip in with the old data. */
  clear(): void {
    this.commit();
    this.db.exec("DELETE FROM kv; DELETE FROM alarms; VACUUM");
  }

  close(): void {
    this.commit();
    this.db.close();
  }
}
