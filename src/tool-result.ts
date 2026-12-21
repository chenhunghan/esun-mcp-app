import type { CallToolResult, inputRequired } from "@modelcontextprotocol/server";
import { RateLimitedError } from "./account.js";
import { UnsealError } from "./crypto.js";
import { EsunError, NotConfiguredError } from "./esun/client.js";
import { OrderRuleError } from "./esun/rules.js";

export function ok(text: string, structured: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text }], structuredContent: structured };
}

export function fail(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

/** Errors as the assistant may see them: never raw internals. */
export async function guarded(origin: string, run: () => Promise<CallToolResult | ReturnType<typeof inputRequired>>) {
  try {
    return await run();
  } catch (err) {
    if (err instanceof NotConfiguredError) return fail(`No E.SUN key is set up on this server yet. The owner adds it at ${origin}/setup.`);
    if (err instanceof RateLimitedError || err instanceof OrderRuleError) return fail(err.message);
    if (err instanceof UnsealError) return fail(`The saved E.SUN key can't be opened (the server's key changed). The owner adds it again at ${origin}/setup.`);
    if (err instanceof EsunError) return fail(`E.SUN: ${err.message.slice(0, 300)}${err.code ? ` (${err.code})` : ""}`);
    return fail("Something went wrong talking to E.SUN. Nothing was sent. Try again in a moment.");
  }
}

export function json(value: unknown): string {
  return JSON.stringify(value, null, 1);
}
