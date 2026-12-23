/** The server's own pages, the same ones on Cloudflare and on the owner's own computer. */
import pkg from "../package.json" with { type: "json" };
import { handleApprove } from "./approve.js";
import type { letIn } from "./authorize.js";
import type { Env } from "./env.js";
import { landing } from "./landing.js";
import { handleSetup } from "./setup.js";
import type { updatesLink } from "./updates.js";

/** What only a deployed server has: apps that connect with OAuth, and updates through its owner's GitHub. */
export interface Deployed {
  ctx: Pick<ExecutionContext, "waitUntil">;
  letIn: typeof letIn;
  updatesLink: typeof updatesLink;
}

export async function site(request: Request, env: Env, deployed?: Deployed): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname === "/setup") return handleSetup(request, env, deployed);
  if (pathname.startsWith("/approve/")) return handleApprove(request, env, deployed?.ctx);
  if (pathname === "/" && request.method === "GET") return landing(request, env, pkg.version);
  return new Response("Not found", { status: 404 });
}
