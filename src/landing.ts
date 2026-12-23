/**
 * `/`: how to add this server to an assistant, one step at a time, with the
 * address (or on the owner's own computer the command) to copy. Public: it
 * shows nothing about the account.
 */
import { demoMode } from "./backend.js";
import { keyBytes } from "./crypto.js";
import type { Env } from "./env.js";
import { ask, copyScript, escapeHtml, page, pick } from "./html.js";
import { pinConfigured, PIN_MIN_LENGTH } from "./pin.js";

/** Each assistant's own page and buttons, as its help pages had them on 2026-12-23 */
const ASSISTANTS = {
  chatgpt: {
    name: "ChatGPT",
    open: "https://chatgpt.com/plugins",
    steps: ["Press <b>+</b>, then <b>Add custom MCP server</b>.", "Give it a name, and paste.", "Press <b>I understand and want to continue</b>, then <b>Create as a plugin</b>."],
  },
  claude: {
    name: "Claude",
    open: "https://claude.ai/customize/connectors",
    steps: ["Press <b>+ Add</b>, then <b>Add custom connector</b>.", "Paste, and press <b>Continue</b>.", "Press <b>Add</b>, then <b>Connect</b>."],
  },
  muse: { name: "Muse" },
  other: { name: "Another one" },
} as const;
type Assistant = keyof typeof ASSISTANTS;

const COMMAND = "npx -y esun-mcp-app";
const IN_A_TERMINAL = ["Open a terminal.", "Paste, and press <b>Enter</b>.", "Start your assistant again."];
/** The same for a server on the owner's own computer, which each assistant starts by itself */
const ON_THIS_COMPUTER = {
  desktop: {
    name: "Claude Desktop",
    copy: `{ "mcpServers": { "esun": { "command": "npx", "args": ["-y", "esun-mcp-app"] } } }`,
    steps: ["In Claude Desktop, open <b>Settings</b>, then <b>Developer</b>.", "Press <b>Edit Config</b>, and open that file.", "Put what you copied in place of <b>{}</b>, save, and start Claude again."],
    more: ask("There's more in my file", `Then keep it. Inside its "mcpServers", add only the part that starts with "esun" and ends with "}".`),
  },
  code: { name: "Claude Code", copy: `claude mcp add --scope user esun -- ${COMMAND}`, steps: IN_A_TERMINAL, more: "" },
  codex: { name: "Codex", copy: `codex mcp add esun -- ${COMMAND}`, steps: IN_A_TERMINAL, more: "" },
  other: { name: "Another one", copy: COMMAND, steps: ["In your assistant's settings, add a <b>local MCP server</b>.", "Paste what you copied as its command."], more: "" },
} as const;
type OnThisComputer = keyof typeof ON_THIS_COMPUTER;

/** What the owner has to fix before anything here works, or null. Only they see this. */
export async function notReady(env: Env): Promise<Response | null> {
  const fix = (title: string, steps: string[]) =>
    page({ title, status: 503, body: `<ol>${steps.map((s) => `<li>${s}</li>`).join("")}</ol><div class="end"><a class="go" href="/">I've done it</a></div>` });
  if (!pinConfigured(env)) {
    return fix("One step left: choose a PIN", [
      "In the Cloudflare dashboard, open this Worker.",
      "Go to <b>Settings</b>, then <b>Variables and Secrets</b>.",
      `Add a secret named <b>OWNER_PIN</b>: your PIN, at least ${PIN_MIN_LENGTH} characters.`,
      "Press <b>Deploy</b>.",
    ]);
  }
  const key = env.TOKEN_ENCRYPTION_KEY?.trim();
  const badKey = !!key && !(await keyBytes(key).catch(() => null));
  return badKey
    ? fix("Your server's own key is too short", [
        "In the Cloudflare dashboard, open this Worker.",
        "Go to <b>Settings</b>, then <b>Variables and Secrets</b>.",
        "Delete <b>TOKEN_ENCRYPTION_KEY</b>, and the server makes its own. Or set it to 64 hex characters: <b>openssl rand -hex 32</b>.",
      ])
    : null;
}

export async function landing(request: Request, env: Env, version: string): Promise<Response> {
  const url = new URL(request.url);
  const chosen = url.searchParams.get("for") ?? "";
  const copied = url.searchParams.has("add");
  if (env.OWN_COMPUTER) {
    if (!Object.hasOwn(ON_THIS_COMPUTER, chosen)) return first(env, version);
    return copied ? addHere(chosen as OnThisComputer) : copyHere(chosen as OnThisComputer);
  }
  const waiting = await notReady(env);
  if (waiting) return waiting;
  if (!Object.hasOwn(ASSISTANTS, chosen)) return first(env, version);
  return copied ? add(chosen as Assistant) : copy(chosen as Assistant, `${url.origin}/mcp`);
}

async function copyHere(assistant: OnThisComputer): Promise<Response> {
  const { copy: text, name } = ON_THIS_COMPUTER[assistant];
  return page({
    title: assistant === "desktop" ? "Copy this text" : "Copy this command",
    body: `<p>It adds E.SUN to ${assistant === "other" ? "your assistant" : name}.</p>
<p class="say">${escapeHtml(text)}</p>
<div class="end"><a class="go" href="/?for=${assistant}&amp;add" data-copy="${escapeHtml(text)}">Copy</a><a class="quiet" href="/">Back</a></div>`,
    script: await copyScript(),
  });
}

function addHere(assistant: OnThisComputer): Response {
  const { name, steps, more } = ON_THIS_COMPUTER[assistant];
  return page({
    title: assistant === "other" ? "Add it to your assistant" : `Add it to ${name}`,
    body: `<ol>${steps.map((s) => `<li>${s}</li>`).join("")}</ol>
<div class="end"><a class="go" href="/setup">Next</a><a class="quiet" href="/?for=${assistant}">Copy it again</a>${more}</div>`,
  });
}

function first(env: Env, version: string): Response {
  return page({
    title: "Which assistant do you use?",
    ...(demoMode(env) && { above: `<p class="note">Demo, a made-up account</p>` }),
    body: `<div class="fields">${Object.entries(env.OWN_COMPUTER ? ON_THIS_COMPUTER : ASSISTANTS)
      .map(([id, a]) => pick(a.name, undefined, { href: `/?for=${id}` }))
      .join("")}</div>
<div class="end"><a class="quiet" href="/setup">Settings</a>${ask(
      "Who made this?",
      `An independent open-source project, not E.SUN Securities (玉山證券) or Fugle. Trading has risks, and every order is yours. esun-mcp-app ${escapeHtml(version)}.`,
    )}</div>`,
  });
}

async function copy(assistant: Assistant, address: string): Promise<Response> {
  const { name } = ASSISTANTS[assistant];
  const muse = assistant === "muse";
  const text = muse ? `Add my E.SUN account as a custom connector. Its address is ${address} and it signs in with OAuth. Then send me the sign-in link.` : address;
  return page({
    title: muse ? "Copy this message" : "Copy your address",
    body: `<p>${assistant === "other" ? "Your assistant" : name} ${muse ? "sets it up for you" : "asks for it next"}.</p>
<p class="say">${escapeHtml(text)}</p>
<div class="end"><a class="go" href="/?for=${assistant}&amp;add" data-copy="${escapeHtml(text)}">Copy</a><a class="quiet" href="/">Back</a></div>`,
    script: await copyScript(),
  });
}

function add(assistant: Assistant): Response {
  const a = ASSISTANTS[assistant];
  const again = `<a class="quiet" href="/?for=${assistant}">Copy it again</a>`;
  if ("steps" in a) {
    return page({
      title: `Add it in ${a.name}`,
      body: `<ol>${a.steps.map((s) => `<li>${s}</li>`).join("")}</ol>
<div class="end"><a class="go" href="${a.open}" target="_blank" rel="noopener">Open ${a.name}</a>${again}</div>`,
    });
  }
  return assistant === "muse"
    ? page({ title: "Paste it in Muse", body: `<p>Then open the link Muse gives you.</p><div class="end">${again}</div>` })
    : page({ title: "Paste it in your assistant", body: `<p>Paste it where your assistant asks for a connector's address.</p><div class="end">${again}</div>` });
}
