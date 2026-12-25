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
const names = (text: string) => [...new Set(text.match(/\besun_\w+/g))].sort();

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

it("lets Muse use what only reads, and has it ask before anything else", async () => {
  const [text, all] = [await guide(), await tools()];
  const reads = (only: boolean) => all.filter((t) => (t.annotations?.readOnlyHint === true) === only).map((t) => t.name).sort();
  expect(names(part(text, "Allow the tools that only read"))).toEqual(reads(true));
  expect(names(part(text, "Ask the user each time"))).toEqual(reads(false));
  expect(names(text)).toEqual(all.map((t) => t.name).sort());
  expect(names(part(text, "Check"))).toEqual(["esun_holdings"]);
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
  expect(part(await guide(), "Ask the user each time")).toContain("Never allow these without asking, also not in a routine:");
  expect(part(await guide(), "Check")).toContain("routine");
});

it("is what the message for Muse points to", async () => {
  const message = `It's at ${ORIGIN}. Follow ${ORIGIN}/muse.md for the setup.`;
  expect((await (await visit(`${ORIGIN}/?for=muse`)).text()).replaceAll("&#39;", "'")).toContain(message);
});
