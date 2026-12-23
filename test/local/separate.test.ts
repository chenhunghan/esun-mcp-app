import { build } from "esbuild";
import { expect, it } from "vitest";

/** The files a bundle is made of. */
async function files(entry: string): Promise<string[]> {
  const { metafile } = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    metafile: true,
    platform: "node",
    format: "esm",
    outdir: "unused",
    external: ["cloudflare:workers"],
    loader: { ".yml": "text", ".md": "text" },
  });
  return Object.keys(metafile.inputs);
}

it("the command holds nothing of the deployed server's entry or its sign-in", async () => {
  const inputs = await files("src/local/index.ts");
  expect(inputs).toEqual(expect.arrayContaining(["src/local/daemon.ts", "src/site.ts", "src/server.ts"]));
  expect(inputs.filter((f) => /^src\/(index|authorize|updates)\.ts$|workers-oauth-provider/.test(f))).toEqual([]);
});

it("the deployed server holds nothing of the command", async () => {
  const inputs = await files("src/index.ts");
  expect(inputs).toEqual(expect.arrayContaining(["src/site.ts", "src/server.ts"]));
  expect(inputs.filter((f) => /^src\/local\/|node_modules\/ws\//.test(f))).toEqual([]);
});
