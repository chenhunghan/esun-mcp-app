/** The server's own pages, the same ones on Cloudflare and on the owner's own computer. */
import pkg from "../package.json" with { type: "json" };
import { handleApprove } from "./approve.js";
import type { Env } from "./env.js";
import { landing } from "./landing.js";
import { handleSetup } from "./setup.js";

export async function site(request: Request, env: Env): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname === "/setup") return handleSetup(request, env);
  if (pathname.startsWith("/approve/")) return handleApprove(request, env);
  if (pathname === "/" && request.method === "GET") return landing(request, env, pkg.version);
  return new Response("Not found", { status: 404 });
}
