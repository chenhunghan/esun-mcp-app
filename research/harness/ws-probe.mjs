// Feed inputs to convertWsObject, one child process per input (a panic aborts the process).
// Usage: node ws-probe.mjs <core.node> <inputs.json>   (inputs.json: array of values; non-strings are JSON.stringified)
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
const [core, file] = process.argv.slice(2);
if (process.argv[4] === '--child') {
  const m = (await import('node:module')).createRequire(import.meta.url)(core);
  try { process.stdout.write(JSON.stringify({ ok: true, out: m.convertWsObject(fs.readFileSync(0, 'utf8')) })); }
  catch (e) { process.stdout.write(JSON.stringify({ ok: false, err: e.message })); }
  process.exit(0);
}
for (const v of JSON.parse(fs.readFileSync(file, 'utf8'))) {
  const input = typeof v === 'string' ? v : JSON.stringify(v);
  const r = spawnSync(process.execPath, [new URL(import.meta.url).pathname, core, file, '--child'], { input, encoding: 'utf8' });
  const panic = (r.stderr.match(/panicked at [^\n]*\n([^\n]*)/) || [])[0];
  console.log(JSON.stringify({ input, result: r.stdout ? JSON.parse(r.stdout) : { panic } }));
}
