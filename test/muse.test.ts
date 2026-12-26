import { expect, it } from "vitest";
import { Account } from "../src/account.js";
import { FakeEsun } from "../src/esun/fake.js";
import worker from "../src/index.js";
import { assistantOf } from "./support/client.js";
import { ORIGIN, testEnv } from "./support/env.js";
import { testServer } from "./support/person.js";

const { env } = testServer();
const visit = (url: string) => worker.fetch(new Request(url) as never, env, { waitUntil: () => undefined } as unknown as ExecutionContext);
const guide = async (origin = ORIGIN) => (await visit(`${origin}/muse.md`)).text();

/** What stands under this heading, up to the next one. */
function part(text: string, heading: string): string {
  const found = text.split(/^## /m).find((p) => p.startsWith(`${heading}\n`));
  if (!found) throw new Error(`No part "${heading}"`);
  return found;
}

async function tools() {
  const testing = testEnv();
  return (await (await assistantOf(testing, new Account(testing, new FakeEsun()))).listTools()).tools;
}

it("gives Muse this server's own addresses, each for its field, to anyone who asks", async () => {
  const res = await visit(`${ORIGIN}/muse.md`);
  expect([res.status, res.headers.get("Content-Type")]).toEqual([200, "text/markdown; charset=utf-8"]);
  const text = await res.text();
  for (const line of [
    "Save it as `custom.esun`",
    `MCP endpoint and resource: \`${ORIGIN}/mcp\``,
    `\`authorization_url\`: \`${ORIGIN}/authorize\``,
    `\`registration_url\`: \`${ORIGIN}/register\`, never \`/token\``,
    `Token: \`${ORIGIN}/token\`, for exchanging the code after sign-in and for refreshing access`,
    `API host: \`${new URL(ORIGIN).host}\``,
  ]) expect(text).toContain(line);
  expect(new Set(text.match(/https?:\/\/[^/`\s]+/g))).toEqual(new Set([ORIGIN]));
});

it("names the addresses that the server says for signing in", async () => {
  const said = (await (await visit(`${ORIGIN}/.well-known/oauth-authorization-server`)).json()) as Record<string, string>;
  const text = await guide();
  for (const at of ["authorization_endpoint", "registration_endpoint", "token_endpoint"]) expect(text).toContain(`\`${said[at]}\``);
});

it("follows the address it's asked at, and answers at no odd one", async () => {
  expect(await guide("https://stocks.example.com")).toContain("`https://stocks.example.com/mcp`");
  for (const at of ["/muse.md", "/?for=muse"]) expect((await visit(`https://a\`b.example${at}`)).status).toBe(404);
});

it("leaves the list of tools to the server, and has Muse ask before anything that doesn't only read", async () => {
  const [text, all] = [await guide(), await tools()];
  // The server gives the list of tools: one in the guide misses what an update adds, and so does an allow-list
  expect(all.filter(({ name }) => text.includes(name))).toEqual([]);
  expect(text).not.toMatch(/allow-?list|\ballow\s+(?:these|it|them|all|the)\b|allowed for good/i);
  const ask = part(text, "Ask the user each time");
  for (const said of ["to buy or sell", "change the price", "cancel", "also in a routine", "any tool that isn't marked as only reading"]) expect(ask).toContain(said);
});

it("tells every assistant to be proactive about information, in routines too, and never about orders", async () => {
  const testing = testEnv();
  const app = await assistantOf(testing, new Account(testing, new FakeEsun()));
  const said = app.getInstructions()!;
  const about = part(await guide(), "Be proactive");
  for (const text of [said, about]) {
    expect(text).toMatch(/without waiting to be asked/);
    expect(text).toMatch(/Use the reading tools on your own initiative, without asking first, also in a routine/);
    expect(text).toMatch(/Not orders, price changes or cancels: /);
  }
  expect(said.match(/Be proactive[^\n]*?ask each time\./)![0].split(" ").length).toBeLessThanOrEqual(60);
  expect(part(await guide(), "Check")).toContain("routine");
});

it("is what the message for Muse points to", async () => {
  const message = `It's at ${ORIGIN}. Follow ${ORIGIN}/muse.md for the setup.`;
  expect((await (await visit(`${ORIGIN}/?for=muse`)).text()).replaceAll("&#39;", "'")).toContain(message);
});
