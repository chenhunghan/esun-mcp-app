import { Client, StreamableHTTPClientTransport, type ClientOptions } from "@modelcontextprotocol/client";
import { createMcpHandler, type AuthInfo } from "@modelcontextprotocol/server";
import type { Account } from "../../src/account.js";
import type { Env } from "../../src/env.js";
import { createServer } from "../../src/server.js";
import { ORIGIN } from "./env.js";

const QUIET = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const authInfo: AuthInfo = { token: "t", clientId: "test-client", scopes: [], extra: { sub: "owner" } };

/** An assistant talking HTTP to the same handler the Worker serves. */
export async function assistantOf(env: Env, account: Account, options: ClientOptions = {}): Promise<Client> {
  const handler = createMcpHandler(() => createServer({ env, origin: ORIGIN, account, version: "test", updatesLink: null }), { logger: QUIET });
  const client = new Client({ name: "test", version: "1" }, options);
  await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { fetch: (url, init) => handler.fetch(new Request(url, init), { authInfo }) }));
  return client;
}

export const text = (r: { content?: unknown }) => (r.content as { type: string; text: string }[])[0]!.text;
