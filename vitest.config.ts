import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // Wrangler imports .md and .yml files as text (see wrangler.jsonc)
  plugins: [{ name: "text-files", enforce: "pre", load: (id) => (/\.(md|yml)$/.test(id) ? `export default ${JSON.stringify(readFileSync(id, "utf8"))}` : undefined) }],
  resolve: {
    alias: {
      "cloudflare:workers": new URL("./test/stubs/cloudflare-workers.ts", import.meta.url).pathname,
    },
  },
  test: {
    include: ["test/**/*.test.ts"],
    // These import cloudflare:workers themselves, so it must go through the alias too
    server: { deps: { inline: [/workers-oauth-provider/] } },
  },
});
