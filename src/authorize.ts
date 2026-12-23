/**
 * Connecting an app (OAuth authorize): the app's name and where it returns
 * to, and the owner's PIN. The OAuth request travels sealed in the form
 * (15 minutes), so nothing is stored until the PIN is right.
 */
import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import { Sealer } from "./crypto.js";
import { encryptionKey, vaultOf, type Env } from "./env.js";
import { escapeHtml, page } from "./html.js";
import { checkPin, clientKey, pinConfigured, PIN_MIN_LENGTH, sameOrigin } from "./pin.js";

const TTL_MS = 15 * 60_000;

interface Pending {
  authRequest: AuthRequest;
  client: { name: string; verified: boolean; host: string };
  until: number;
}

function sealer(env: Env) {
  return new Sealer(() => encryptionKey(env));
}

function errorPage(message: string, status = 400): Response {
  return page({ title: "Can't connect", body: `<h1>Can't connect</h1><p class="error">${escapeHtml(message)}</p>`, status });
}

function form(p: Pending, sealed: string, error?: string): Response {
  const who = p.client.verified
    ? `<strong>${escapeHtml(p.client.name)}</strong> (verified domain)`
    : `An app calling itself <strong>${escapeHtml(p.client.name)}</strong>`;
  return page({
    title: "Connect an app",
    referrerPolicy: "same-origin",
    status: error ? 400 : 200,
    body: `<h1>Connect an app</h1>
<div class="who">${who} wants to use your E.SUN account through this server. It returns to <code>${escapeHtml(p.client.host)}</code>.</div>
<p class="muted">It will be able to see your holdings, orders and balance, and to prepare orders. Every order still needs your confirmation.</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/authorize">
<input type="hidden" name="tx" value="${escapeHtml(sealed)}">
<label for="pin">Your PIN</label>
<input id="pin" name="pin" type="password" autocomplete="current-password" required autofocus>
<button type="submit">Connect</button>
</form>`,
  });
}

export async function handleAuthorize(request: Request, env: Env): Promise<Response> {
  if (!pinConfigured(env)) return errorPage(`This server has no PIN yet. Set OWNER_PIN (at least ${PIN_MIN_LENGTH} characters) in Cloudflare and deploy again.`, 503);
  if (request.method === "POST") return finish(request, env);
  // Before parsing: a client metadata document URL makes the provider fetch it
  const limited = await vaultOf(env).rateLimit(`authorize:${await clientKey(request)}`, 20, TTL_MS);
  if (!limited.ok) return errorPage("Too many connection attempts. Try again in a few minutes.", 429);
  let authRequest: AuthRequest;
  try {
    authRequest = await env.OAUTH_PROVIDER.parseAuthRequest(request);
  } catch {
    // Never redirect from here: an unknown return address would make this an open redirect
    return errorPage("This connection request isn't valid. Start again from your app.");
  }
  const consent = await env.OAUTH_PROVIDER.describeConsent(authRequest);
  const pending: Pending = {
    authRequest,
    // A registered client's name is whatever it said: only a metadata-document domain is verified
    client: { name: consent.clientDomain ?? consent.clientName ?? "Unknown app", verified: consent.clientDomain !== undefined, host: consent.redirectHost },
    until: Date.now() + TTL_MS,
  };
  return form(pending, await sealer(env).seal("authorize", pending));
}

async function finish(request: Request, env: Env): Promise<Response> {
  if (!sameOrigin(request)) return errorPage("This form must be sent from this server's own page.", 403);
  let data: FormData;
  try {
    data = await request.formData();
  } catch {
    return errorPage("This form couldn't be read.");
  }
  const sealed = String(data.get("tx") ?? "");
  let pending: Pending;
  try {
    pending = await sealer(env).open<Pending>("authorize", sealed);
  } catch {
    return errorPage("This page has expired. Start again from your app.");
  }
  if (pending.until < Date.now()) return errorPage("This page has expired (15 minutes). Start again from your app.");
  const pin = await checkPin(env, request, String(data.get("pin") ?? ""));
  if (!pin.ok) return form(pending, sealed, pin.message);
  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request: pending.authRequest,
    userId: "owner",
    metadata: { client: pending.client.name },
    scope: pending.authRequest.scope,
    props: {},
  });
  return page({
    title: "Connected",
    body: `<h1>Connected</h1><p>Going back to ${escapeHtml(pending.client.host)}…</p><p><a href="${escapeHtml(redirectTo)}">Continue</a> if nothing happens.</p>`,
    refresh: redirectTo,
  });
}
