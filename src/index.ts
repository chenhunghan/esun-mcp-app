/**
 * esun-mcp-app: an E.SUN Securities (玉山證券) MCP server as a self-hosted
 * Cloudflare Worker, with `/mcp` behind OAuth. Never logs requests, tool
 * arguments or results.
 */
import { OAuthProvider, type OAuthResourceAuth } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler, type AuthInfo } from "@modelcontextprotocol/server";
import pkg from "../package.json" with { type: "json" };
import updateWorkflow from "../docs/update-esun-mcp-app.yml";
import { handleAuthorize, letIn } from "./authorize.js";
import { accountFor } from "./backend.js";
import { vaultOf, type Env } from "./env.js";
import { museGuide } from "./muse.js";
import { clientKey } from "./pin.js";
import { createServer } from "./server.js";
import { site } from "./site.js";
import { handleUpdates, updatesLink } from "./updates.js";

export { EsunSession } from "./session.js";
export { EsunStream } from "./stream.js";
export { EsunVault } from "./vault-do.js";

/** Grants live while they're used: each refresh extends them by this much. */
const GRANT_IDLE_TTL = 30 * 86_400;

/** Each registration is a KV write; a person connects a few apps. */
const REGISTRATIONS = {
  perIp: { limit: 5, windowMs: 3_600_000 },
  all: { limit: 10, windowMs: 3_600_000 },
};

const QUIET = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };

async function limitRegistration(request: Request, env: Env): Promise<Response | null> {
  const vault = vaultOf(env);
  const key = await clientKey(request);
  // Per-address bucket first, so a refused address doesn't use up everyone's total
  for (const [bucket, { limit, windowMs }] of [
    [`register:${key}`, REGISTRATIONS.perIp],
    ["register", REGISTRATIONS.all],
  ] as const) {
    const r = await vault.rateLimit(bucket, limit, windowMs);
    if (!r.ok) {
      return Response.json(
        { error: "too_many_requests", error_description: "Too many client registrations" },
        { status: 429, headers: { "Retry-After": String(Math.ceil(r.retryAfterMs / 1000)) } },
      );
    }
  }
  return null;
}

const mcp: ExportedHandler<Env> & { fetch: NonNullable<ExportedHandler<Env>["fetch"]> } = {
  async fetch(request, env, ctx) {
    const auth = (ctx as ExecutionContext & { auth?: OAuthResourceAuth }).auth;
    const authInfo: AuthInfo | undefined = auth && {
      token: auth.token,
      clientId: auth.clientId ?? "unknown",
      scopes: auth.scope,
      ...(auth.expiresAt !== undefined && { expiresAt: auth.expiresAt }),
      extra: { sub: auth.userId ?? "owner" },
    };
    const origin = new URL(request.url).origin;
    const link = await updatesLink(env, origin);
    const account = accountFor(env);
    const handler = createMcpHandler(() => createServer({ env, origin, account, version: pkg.version, updatesLink: link }), {
      logger: QUIET,
    });
    return handler.fetch(request, authInfo ? { authInfo } : undefined);
  },
};

/** The pages, with those only a deployed server has */
const pages: ExportedHandler<Env> = {
  async fetch(request, env, ctx) {
    const { pathname, origin } = new URL(request.url);
    if (pathname === "/authorize") return handleAuthorize(request, env);
    if (pathname === "/muse.md" && request.method === "GET") {
      return new Response(museGuide(origin), { headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
    }
    if (pathname.startsWith("/updates/") && request.method === "GET") return handleUpdates(request, env, updateWorkflow);
    return site(request, env, { ctx, letIn, updatesLink });
  },
};

/** `npm run dev`: the only place without HTTPS */
const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** The address goes into texts to copy, one of them for an assistant to follow */
const PLAIN = /^[a-z0-9._-]+$|^\[::1\]$/;

/**
 * Tokens are bound to the URL clients connect to, which is the deployer's
 * own (*.workers.dev or a custom domain): one provider per origin.
 */
const providers = new Map<string, OAuthProvider<Env>>();

function providerFor(origin: string): OAuthProvider<Env> {
  let provider = providers.get(origin);
  if (!provider) {
    provider = new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: mcp,
      defaultHandler: pages,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/token",
      clientRegistrationEndpoint: "/register",
      clientIdMetadataDocumentEnabled: true,
      // A kept copy is a KV write per document URL, which anyone can vary
      clientIdMetadataDocumentFallback: false,
      resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin] },
      refreshTokenTTL: GRANT_IDLE_TTL,
      refreshTokenIdleTTL: GRANT_IDLE_TTL,
    });
    if (providers.size > 8) providers.clear();
    providers.set(origin, provider);
  }
  return provider;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // workers.dev answers plain HTTP too, which would carry the PIN and the E.SUN key readable
    if (url.protocol === "http:" && !LOCAL.has(url.hostname)) {
      url.protocol = "https:";
      return Response.redirect(url.href, 308);
    }
    if (!PLAIN.test(url.hostname)) return new Response("Not found", { status: 404 });
    if (url.pathname === "/register" && request.method === "POST") {
      const limited = await limitRegistration(request, env);
      if (limited) return limited;
    }
    return providerFor(url.origin).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
