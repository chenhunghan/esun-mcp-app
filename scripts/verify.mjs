// Model-checks the TLA-ts models in verify/. Those in verify/open/ record a
// flaw that waits on a decision: they must still fail, so a change that fixes
// one is noticed and the model moves up to the ones that must hold.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const HOLDS = 0;
const VIOLATED = 12;
const TLA = join("node_modules", ".bin", "tla");
// tla 0.0.24 picks several workers by default, and then fails on states that
// interleaved async calls build
const ARGS = ["-noTE", "-workers", "1"];

const models = (dir) =>
  (existsSync(dir) ? readdirSync(dir) : [])
    .filter((f) => f.endsWith(".tla.ts"))
    .sort()
    .map((f) => join(dir, f));

const runs = [...models("verify").map((model) => ({ model, expected: HOLDS })), ...models("verify/open").map((model) => ({ model, expected: VIOLATED }))];

let failed = 0;
for (const { model, expected } of runs) {
  const run = spawnSync(TLA, [model, ...ARGS], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const output = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  const states = [...output.matchAll(/([\d,]+) distinct states found/g)].at(-1)?.[1] ?? "?";
  if (run.status === expected) {
    console.log(`${model}: ${expected === HOLDS ? "holds" : "still violated, as recorded"} (${states} distinct states)`);
    continue;
  }
  failed += 1;
  console.error(output);
  if (expected === VIOLATED && run.status === HOLDS) console.error(`${model} now holds: move it out of verify/open/.`);
  else console.error(`${model}: exit ${run.status ?? run.signal}, expected ${expected}.`);
}
process.exit(failed ? 1 : 0);
