import { defineConfig } from "vitest/config";

export default defineConfig({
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
