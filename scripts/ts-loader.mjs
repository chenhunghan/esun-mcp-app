// Runs the repo's TypeScript under plain Node: `node --import ./scripts/ts-loader.mjs file.ts`.
// Node's own type stripping neither maps our `./x.js` specifiers to `./x.ts` nor
// handles constructor parameter properties, so this resolves and transforms them.
import { existsSync, readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
let transformSync;
try {
  ({ transformSync } = require("esbuild"));
} catch {
  process.stderr.write("esbuild isn't installed: run `npm install` in the repository first.\n");
  process.exit(1);
}

const tsconfig = JSON.parse(readFileSync(new URL("../tsconfig.json", import.meta.url), "utf8"));
const compilerOptions = { ...tsconfig.compilerOptions, useDefineForClassFields: true };

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.endsWith(".js") && /^\.{1,2}\//.test(specifier) && context.parentURL?.endsWith(".ts")) {
      const ts = new URL(`${specifier.slice(0, -3)}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(ts))) return next(ts.href, context);
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.startsWith("file:") || !url.endsWith(".ts")) return next(url, context);
    const file = fileURLToPath(url);
    const { code } = transformSync(readFileSync(file, "utf8"), {
      loader: "ts",
      format: "esm",
      target: "es2023",
      sourcefile: file,
      sourcemap: "inline",
      tsconfigRaw: { compilerOptions },
    });
    return { format: "module", source: code, shortCircuit: true };
  },
});
