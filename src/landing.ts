/**
 * `/`: how to add this server to an assistant, with the address (or on the
 * owner's own computer the command) to copy. Public: it shows nothing about
 * the account.
 */
import { demoMode } from "./backend.js";
import { keyBytes } from "./crypto.js";
import type { Env } from "./env.js";
import { copyScript, escapeHtml, page } from "./html.js";
import { pinConfigured, PIN_MIN_LENGTH } from "./pin.js";

export const DISCLAIMER =
  "Independent open-source project, not affiliated with E.SUN Securities (玉山證券) or Fugle. Trading involves risk: every order is yours.";

function addToAssistant(env: Env, url: string): string {
  if (env.OWN_COMPUTER) {
    const command = "npx -y esun-mcp-app";
    return `<li><strong>Add it to your assistant</strong>
<p>Skip this if an assistant on this computer already uses it. Else add a local MCP server with this command:</p>
<code class="url">${command}</code>
<button type="button" data-copy="${command}">Copy command</button></li>`;
  }
  return `<li><strong>Copy this server's address</strong>
<code class="url">${escapeHtml(url)}</code>
<button type="button" data-copy="${escapeHtml(url)}">Copy address</button></li>
<li><strong>Add it to your assistant</strong>
<p><em>Claude:</em> Customize → Connectors → Add custom connector, paste the address. <em>ChatGPT:</em> developer mode, then add an app with this address and OAuth. Other MCP clients: a remote server with OAuth.</p>
<p>A page opens to connect: enter your PIN.</p></li>`;
}

export async function landing(request: Request, env: Env, version: string): Promise<Response> {
  const origin = new URL(request.url).origin;
  const url = `${origin}/mcp`;
  const badKey =
    !!env.TOKEN_ENCRYPTION_KEY?.trim() &&
    (await keyBytes(env.TOKEN_ENCRYPTION_KEY).then(
      () => false,
      () => true,
    ));
  const warning = !pinConfigured(env)
    ? env.OWN_COMPUTER
      ? `<p class="error" role="alert">Almost ready: this server has no PIN yet. <a href="/setup">Choose one</a> first.</p>`
      : `<p class="error" role="alert">Almost ready: this server has no PIN yet. In the Cloudflare dashboard, open this Worker → Settings → Variables and Secrets, and add a secret named <code>OWNER_PIN</code> with a PIN only you know, at least ${PIN_MIN_LENGTH} characters long.</p>`
    : badKey
      ? `<p class="error" role="alert">Not ready: the optional <code>TOKEN_ENCRYPTION_KEY</code> secret is too short. Use 64 hex characters (<code>openssl rand -hex 32</code>), or delete it to let the server make its own key.</p>`
      : "";
  return page({
    title: "Set up esun-mcp-app",
    body: `<h1>Your E.SUN MCP server</h1>${warning}
${demoMode(env) ? `<p class="muted">Demo mode: made-up holdings and orders, nothing reaches E.SUN.</p>` : ""}
<p>Ask your AI assistant about your 玉山證券 account: holdings, orders, fills, settlements, and prepare limit orders that you approve.</p>
<ol class="steps">
<li><strong>Add your E.SUN key</strong>
<p>Open <a href="/setup">Setup</a>, enter your PIN, and upload <code>config.ini</code> and the <code>.p12</code> certificate from E.SUN's API key page. Orders stay off until you turn them on there.</p></li>
${addToAssistant(env, url)}
<li><strong>Try it</strong>
<p>Ask: <em>"What do I hold at E.SUN, and what are today's open orders?"</em></p></li>
</ol>
<p class="muted">${DISCLAIMER} · esun-mcp-app ${escapeHtml(version)}</p>`,
    script: await copyScript(),
  });
}
