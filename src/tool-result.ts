import type { CallToolResult, inputRequired } from "@modelcontextprotocol/server";
import { RateLimitedError } from "./account.js";
import { UnsealError } from "./crypto.js";
import { EsunError, LOGIN_REFUSED, LOGIN_UNREADABLE, NotConfiguredError, type Money } from "./esun/client.js";
import { OrderRuleError } from "./esun/rules.js";

export function ok(text: string, structured: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text }], structuredContent: structured };
}

/** An answer about the account in fields. They say whose money it is, also when there's nothing else in them. */
export function about(money: Money | null, answer: Record<string, unknown>, when: Record<string, unknown> = {}): CallToolResult {
  return ok(json({ money, ...answer }), { money, ...answer, ...when });
}

/** The same for one in words. */
export function told(text: string, money: Money | undefined, structured: Record<string, unknown>): CallToolResult {
  return money ? ok(`${text}\n\nmoney: ${money}`, { money, ...structured }) : ok(text, structured);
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
    if (err instanceof UnsealError || (err instanceof EsunError && err.code === LOGIN_UNREADABLE)) return fail(`The saved E.SUN key can't be opened (the server's key changed). The owner adds it again at ${origin}/setup.`);
    if (err instanceof EsunError && err.code === LOGIN_REFUSED) return fail(`${err.message} The owner opens ${origin}/setup and chooses "E.SUN login", then types the password again or presses "See if it works".`);
    if (err instanceof EsunError) return fail(`E.SUN: ${err.message.slice(0, 300)}${err.code ? ` (${err.code})` : ""}`);
    return fail("Something went wrong talking to E.SUN. This call sent nothing. Try again in a moment.");
  }
}

export function json(value: unknown): string {
  return JSON.stringify(value, null, 1);
}
