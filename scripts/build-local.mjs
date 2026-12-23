/** Builds the command that runs the server on the owner's own computer (src/local): one file, and its libraries' licences. */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));
const OUT = process.argv[2] ?? "dist/local";
const { metafile } = await build({
  entryPoints: ["src/local/index.ts"],
  outfile: `${OUT}/index.js`,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  alias: { "cloudflare:workers": "./src/local/cloudflare.ts" },
  // Libraries written for require() need one in an ES module
  banner: { js: "#!/usr/bin/env node\nimport { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  legalComments: "none",
  metafile: true,
  logLevel: "warning",
});

// Their licences ask for a copy wherever the code goes
const folders = Object.entries(Object.values(metafile.outputs)[0].inputs)
  .filter(([, { bytesInOutput }]) => bytesInOutput > 0)
  .map(([file]) => /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(file)?.[1])
  .filter(Boolean);
const licences = [...new Set(folders)].sort().map((folder) => {
  const pkg = existsSync(`${folder}/package.json`) ? JSON.parse(readFileSync(`${folder}/package.json`, "utf8")) : null;
  const texts = readdirSync(folder)
    .filter((f) => /^(licen[cs]e|notice)/i.test(f))
    .map((f) => readFileSync(`${folder}/${f}`, "utf8").trim());
  if (!texts.length && !pkg?.license) throw new Error(`${folder} doesn't say its licence`);
  return [pkg ? `${pkg.name} ${pkg.version}` : folder, ...(texts.length ? texts : [`${pkg.license}. The package comes without the text.`])].join("\n\n");
});
writeFileSync(`${OUT}/LICENSES.txt`, `index.js contains these libraries.\n\n${licences.join(`\n\n${"-".repeat(72)}\n\n`)}\n`);
