import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { handleUpdates, updatesLink } from "../src/updates.js";
import type { Env } from "../src/env.js";

const template = readFileSync("docs/update-esun-mcp-app.yml", "utf8");
const origin = "https://esun.example.workers.dev";
const env = (UPDATES_OFF?: string, key = "a".repeat(64)) => ({ TOKEN_ENCRYPTION_KEY: key, UPDATES_OFF }) as unknown as Env;
const get = (path: string, e: Env) => handleUpdates(new Request(`${origin}${path}`), e, template);

describe("the update link", () => {
  it("is absent while automatic updates are on", async () => {
    expect(await updatesLink(env(""), origin)).toBeNull();
    expect(await updatesLink(env(undefined), origin)).toBeNull();
  });

  it("is a short link only this server's key can make", async () => {
    const a = await updatesLink(env("unknown"), origin);
    expect(a).toMatch(/^https:\/\/esun\.example\.workers\.dev\/updates\/[\w-]{16}$/);
    expect(await updatesLink(env("unknown"), origin)).toBe(a);
    expect(await updatesLink(env("unknown", "b".repeat(64)), origin)).not.toBe(a);
  });
});

describe("/updates/<token>", () => {
  it("sends the owner to GitHub's editor with the workflow filled in", async () => {
    const e = env("someone/my-copy#dev");
    const res = await get(new URL((await updatesLink(e, origin))!).pathname, e);
    expect(res.status).toBe(302);
    const to = new URL(res.headers.get("Location")!);
    expect(to.origin + to.pathname).toBe("https://github.com/someone/my-copy/new/dev");
    expect(to.searchParams.get("filename")).toBe(".github/workflows/update-esun-mcp-app.yml");
    expect(to.searchParams.get("value")).toContain("name: Update esun-mcp-app");
  });

  it("shows the steps by hand when the build couldn't tell the repository", async () => {
    const e = env("unknown");
    const res = await get(new URL((await updatesLink(e, origin))!).pathname, e);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(".github/workflows/update-esun-mcp-app.yml");
    expect(html).toContain("Commit changes");
  });

  it("is not found with a wrong token or once updates are on", async () => {
    const off = env("someone/my-copy#main");
    const path = new URL((await updatesLink(off, origin))!).pathname;
    expect((await get("/updates/AAAAAAAAAAAAAAAA", off)).status).toBe(404);
    expect((await get("/updates", off)).status).toBe(404);
    expect((await get(path, env(""))).status).toBe(404);
  });
});
