/**
 * Connecting an app (OAuth authorize): who gets access, and the owner's PIN.
 * The OAuth request travels sealed in the form (15 minutes), so nothing is
 * stored until the PIN is right. Without an E.SUN login yet, the same visit
 * goes on to setting it up and lets the app in at the end.
 */
import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import { demoMode } from "./backend.js";
import { Sealer } from "./crypto.js";
import { encryptionKey, vaultOf, type Env } from "./env.js";
import { escapeHtml, page, pinField, TICK } from "./html.js";
import { notReady } from "./landing.js";
import { checkPin, clientKey, pinIsDigits, sameOrigin } from "./pin.js";
import { startVisit } from "./setup-visit.js";

const TTL_MS = 15 * 60_000;

/** Whoever holds the address gets the access, so the name comes from there and never from what an app calls itself. */
const KNOWN: Record<string, string> = {
  "https://claude.ai/api/mcp/auth_callback": "Claude",
  "https://claude.com/api/mcp/auth_callback": "Claude",
  "https://chatgpt.com/connector_platform_oauth_redirect": "ChatGPT",
  "https://agent.meta.ai/api/hatch/oauth/callback": "Muse",
};

interface App {
  /** As shown here and in the list of assistants */
  name: string;
  from: "known" | "this computer" | "unknown";
}

export interface Connecting {
  authRequest: AuthRequest;
  app: App;
}

interface Pending extends Connecting {
  until: number;
}

/** What the form is sealed as. Earlier versions used "authorize" for one with other contents. */
const FORM = "connect-app";

function sealer(env: Env) {
  return new Sealer(() => encryptionKey(env));
}

function errorPage(title: string, whatNext: string, status = 400): Response {
  return page({ title, body: `<p>${escapeHtml(whatNext)}</p>`, status });
}

function form({ app }: Connecting, env: Env, sealed: string, error?: string): Response {
  const name = escapeHtml(app.name);
  const [who, about] = {
    known: [app.name, `<p>Only if you just asked for this in ${name}.</p>`],
    "this computer": ["an app on this computer", `<p>It calls itself ${name}. Only if you asked for this just now.</p>`],
    unknown: [app.name, `<p class="warn">We don't know this app. Go on only if you're setting it up yourself.</p>`],
  }[app.from] as [string, string];
  return page({
    title: `Let ${who} see your E.SUN account?`,
    ...(error && { error, status: 400 }),
    referrerPolicy: "same-origin",
    // True whatever the owner chose in the settings, which this page can't show: anyone can open it
    body: `${about}<p>It can't buy or sell unless your settings allow it.</p>
<form method="post" action="/authorize"><input type="hidden" name="tx" value="${escapeHtml(sealed)}">
<div class="fields">${pinField({ digits: pinIsDigits(env), wrong: !!error })}</div>
<div class="end"><button class="go">Allow</button><a class="quiet" href="/authorize?no">No</a></div></form>`,
  });
}

/** Lets the app in and goes back to it. Only after the PIN, for the app that was on the page with it. */
export async function letIn(env: Env, { authRequest, app }: Connecting): Promise<Response> {
  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request: authRequest,
    userId: "owner",
    metadata: { client: app.name },
    scope: authRequest.scope,
    props: {},
  });
  const back = app.from === "known" ? app.name : "your app";
  return page({
    title: `Done. Go back to ${back}.`,
    above: TICK,
    body: `<div class="end"><a class="go" href="${escapeHtml(redirectTo)}">Go back to ${escapeHtml(back)}</a></div>`,
    refresh: redirectTo,
  });
}

export async function handleAuthorize(request: Request, env: Env): Promise<Response> {
  if (request.method === "GET" && new URL(request.url).search === "?no") return errorPage("OK, nothing was connected.", "You can close this page.", 200);
  const waiting = await notReady(env);
  if (waiting) return waiting;
  if (request.method === "POST") return finish(request, env);
  // Before parsing: a client metadata document URL makes the provider fetch it
  const limited = await vaultOf(env).rateLimit(`authorize:${await clientKey(request)}`, 20, TTL_MS);
  if (!limited.ok) return errorPage("That was a lot of tries", "Wait 15 minutes, then connect again from your assistant.", 429);
  let authRequest: AuthRequest;
  try {
    authRequest = await env.OAUTH_PROVIDER.parseAuthRequest(request);
  } catch {
    // Never redirect from here: an unknown return address would make this an open redirect
    return errorPage("That link doesn't work", "Go back to your assistant and connect again.");
  }
  const consent = await env.OAUTH_PROVIDER.describeConsent(authRequest);
  const known = KNOWN[authRequest.redirectUri];
  const app: App = known
    ? { name: known, from: "known" }
    : consent.redirectIsLoopback
      ? { name: consent.clientDomain ?? consent.clientName, from: "this computer" }
      : { name: consent.redirectHost, from: "unknown" };
  const pending: Pending = { authRequest, app, until: Date.now() + TTL_MS };
  return form(pending, env, await sealer(env).seal(FORM, pending));
}

async function finish(request: Request, env: Env): Promise<Response> {
  if (!sameOrigin(request)) return errorPage("That didn't come from this page", "Go back to your assistant and connect again.", 403);
  let sealed: string;
  let pin: string;
  try {
    const data = await request.formData();
    sealed = String(data.get("tx") ?? "");
    pin = String(data.get("pin") ?? "");
  } catch {
    return errorPage("Something went wrong", "Go back to your assistant and connect again.");
  }
  const pending = await sealer(env)
    .open<Pending>(FORM, sealed)
    .catch(() => null);
  if (!pending || pending.until < Date.now()) return errorPage("This took too long", "Go back to your assistant and connect again.");
  const checked = await checkPin(env, request, pin);
  if (!checked.ok) return form(pending, env, sealed, checked.message);
  const connecting: Connecting = { authRequest: pending.authRequest, app: pending.app };
  if (demoMode(env) || (await vaultOf(env).credentials())) return letIn(env, connecting);
  return new Response(null, { status: 303, headers: { Location: "/setup?at=key", "Cache-Control": "no-store", "Set-Cookie": await startVisit(env, connecting) } });
}
