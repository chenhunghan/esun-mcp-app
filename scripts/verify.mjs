// Model-checks the TLA-ts models in verify/. Those in verify/open/ record a
// flaw that waits on a decision: they must still fail, so a change that fixes
// one is noticed and the model moves up to the ones that must hold.
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";

const HOLDS = 0;
const VIOLATED = 12;
const TLA = join("node_modules", ".bin", "tla");
// tla 0.0.24 picks several workers by default, and then fails on states that
// interleaved async calls build
const ARGS = ["-noTE", "-workers", "1"];

const AT_ONCE = Math.max(2, Math.floor(availableParallelism() / 2));

const check = (model) =>
  new Promise((resolve) => {
    const child = spawn(TLA, [model, ...ARGS]);
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    child.on("error", (err) => resolve({ status: String(err), output }));
    child.on("close", (code, signal) => resolve({ status: code ?? signal, output }));
  });

const models = (dir) =>
  (existsSync(dir) ? readdirSync(dir) : [])
    .filter((f) => f.endsWith(".tla.ts"))
    .sort()
    .map((f) => join(dir, f));

const runs = [...models("verify").map((model) => ({ model, expected: HOLDS })), ...models("verify/open").map((model) => ({ model, expected: VIOLATED }))];

let failed = 0;
function report({ model, expected }, { status, output }) {
  const states = [...output.matchAll(/([\d,]+) distinct states found/g)].at(-1)?.[1] ?? "?";
  if (status === expected) {
    console.log(`${model}: ${expected === HOLDS ? "holds" : "still violated, as recorded"} (${states} distinct states)`);
    return;
  }
  failed += 1;
  console.error(output);
  if (expected === VIOLATED && status === HOLDS) console.error(`${model} now holds: move it out of verify/open/.`);
  else console.error(`${model}: exit ${status}, expected ${expected}.`);
}

const waiting = [...runs];
await Promise.all(
  Array.from({ length: AT_ONCE }, async () => {
    for (let run = waiting.shift(); run; run = waiting.shift()) report(run, await check(run.model));
  }),
);
process.exit(failed ? 1 : 0);
