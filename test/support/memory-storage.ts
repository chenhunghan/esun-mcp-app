import type { VaultStorage } from "../../src/vault.js";

/** DurableObjectStorage's key-value calls over a Map, with its sorted list semantics. */
export class MemoryStorage implements VaultStorage {
  data = new Map<string, unknown>();
  async get<T>(key: string) {
    return structuredClone(this.data.get(key)) as T | undefined;
  }
  async put<T>(key: string, value: T) {
    this.data.set(key, structuredClone(value));
  }
  async delete(key: string) {
    return this.data.delete(key);
  }
  async list<T>({ prefix, start, limit, reverse }: { prefix: string; start?: string; limit?: number; reverse?: boolean }) {
    let keys = [...this.data.keys()].filter((k) => k.startsWith(prefix) && (start === undefined || k >= start)).sort();
    if (reverse) keys.reverse();
    if (limit !== undefined) keys = keys.slice(0, limit);
    return new Map(keys.map((k) => [k, structuredClone(this.data.get(k)) as T]));
  }
}
