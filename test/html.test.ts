/** The one frame of every page, and what it lets a page run. */
import { expect, it } from "vitest";
import { page, sha256Base64 } from "../src/html.js";

const FORM = `<form method="post"><button>Next</button></form>`;
const scriptsOf = (html: string) => [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(([, source]) => source!);

it("allows exactly the scripts a page has, by their hashes, and none on a page without a form", async () => {
  const own = { source: "void 0", sha256: await sha256Base64("void 0") };
  for (const [body, script, count] of [["<p>Hello</p>", undefined, 0], [FORM, undefined, 1], ["", own, 1], [FORM, own, 2], [FORM.replace(">", " data-anytime>"), undefined, 2]] as const) {
    const res = page({ title: "Title", body, ...(script && { script }) });
    const scripts = scriptsOf(await res.text());
    expect(scripts).toHaveLength(count);
    const hashes = await Promise.all(scripts.map(async (s) => `'sha256-${await sha256Base64(s)}'`));
    // When this fails after a change to a script, its new hash is the one that's expected here
    expect(res.headers.get("Content-Security-Policy")).toBe(
      ["default-src 'none'", "style-src 'unsafe-inline'", "form-action 'self'", "frame-ancestors 'none'", "base-uri 'none'", ...(count ? [`script-src ${hashes.join(" ")}`] : [])].join("; "),
    );
  }
});
