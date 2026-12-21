import type { VaultStorage } from "../src/vault.js";

/** Durable Object storage over a model's own map, so the checker sees every write as state. */
export function memoryStorage(store: Map<string, unknown>): VaultStorage {
  return {
    get: async <T,>(key: string) => store.get(key) as T | undefined,
    put: async <T,>(key: string, value: T) => {
      store.set(key, value);
    },
    delete: async (key: string) => store.delete(key),
    list: async <T,>(options: { prefix: string }) =>
      new Map(
        [...store.keys()]
          .filter((k) => k.startsWith(options.prefix))
          .sort()
          .map((k) => [k, store.get(k) as T]),
      ),
  };
}
