import { SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import { afterEach, expect, it, vi } from "vitest";
import { encryptionKey, type Env } from "../src/env.js";
import { copyScript } from "../src/html.js";
import { skills } from "../src/skills.js";

// Cloudflare never settles what a request waited for once it has ended. What a
// module keeps for all of them must not be such a promise.
const never = () => new Promise<never>(() => {});

afterEach(() => void vi.restoreAllMocks());

it("the encryption key reaches the next request, and is then kept", async () => {
  let loads = 0;
  const keyring = { generatedKey: () => (++loads === 1 ? never() : Promise.resolve("ab".repeat(32))) };
  const env = { VAULT: { idFromName: (name: string) => name, get: () => keyring } } as unknown as Env;
  void encryptionKey(env);
  expect(await encryptionKey(env)).toBe("ab".repeat(32));
  await encryptionKey(env);
  expect(loads).toBe(2);
});

it("the guidance for assistants reaches the next request", async () => {
  vi.spyOn(SkillsExtension, "load").mockImplementationOnce(never);
  void skills("your PIN", false);
  expect(await skills("your PIN", false)).toBe(await skills("your PIN", false));
});

it("a page with a copy button reaches the next visitor", async () => {
  vi.spyOn(crypto.subtle, "digest").mockImplementationOnce(never);
  void copyScript();
  expect((await copyScript()).sha256).toMatch(/^[\w+/]{43}=$/);
});
