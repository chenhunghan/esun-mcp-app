import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { mergeWrangler, parse, scan } from "../scripts/merge-wrangler.mjs";

// Runs the update workflow's own shell steps (from the template that copies
// bootstrap from) against a fake copy and fake releases served by a stand-in
// curl, the way a copy made by the Deploy to Cloudflare button updates.

const template = readFileSync("docs/update-esun-mcp-app.yml", "utf8");
// A release's wrangler.jsonc. A fixed stand-in, so these tests don't change
// with the project's own file; "the project's wrangler.jsonc" below checks
// that the merge script reads that one too.
const released = `// esun-mcp-app as a self-hosted Cloudflare Worker (remote MCP server).
// Deployed copies get resource IDs written into this file.
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "esun-mcp-app",
  "main": "src/index.ts",
  // Explicit: the Deploy to Cloudflare flow can leave workers.dev disabled.
  "workers_dev": true,
  "compatibility_date": "2026-12-01",
  "compatibility_flags": ["nodejs_compat"],
  "containers": [{ "class_name": "EsunBridge", "image": "./container/Dockerfile", "max_instances": 1 }],
  "durable_objects": { "bindings": [{ "name": "BRIDGE", "class_name": "EsunBridge" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["EsunBridge"] }],
  // No id: Cloudflare creates the namespace on the first deploy.
  "kv_namespaces": [{ "binding": "OAUTH_KV" }],
  "vars": {
    // Empty: trading tools are on
    "READ_ONLY": "",
    "UPDATES_OFF": ""
  },
  "observability": { "enabled": false }
}
`;
const KV_ID = "0123456789abcdef0123456789abcdef";

/** The `run: |` block of the step with this name. */
function step(name: string): string {
  const lines = template.split("\n");
  const at = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  const run = lines.findIndex((l, k) => k > at && l.trim() === "run: |");
  const indent = lines[run]!.search(/\S/);
  const body: string[] = [];
  for (const line of lines.slice(run + 1)) {
    if (line.trim() && line.search(/\S/) <= indent) break;
    body.push(line);
  }
  return body.join("\n");
}

/** What Cloudflare writes into the copy: the name chosen in the form and the new KV id. */
function deployed(text: string): string {
  return text
    .replace('"name": "esun-mcp-app"', '"name": "esun-mcp-app-family"')
    .replace('[{ "binding": "OAUTH_KV" }]', `[{ "binding": "OAUTH_KV", "id": "${KV_ID}" }]`);
}

const haveTools = ["bash", "rsync", "git", "tar"].every((t) => spawnSync("which", [t]).status === 0);

// Each test starts dozens of programs, which takes seconds on a busy computer
describe.skipIf(!haveTools)("the update workflow in a copy", { timeout: 30_000 }, () => {
  let root: string;
  let copy: string;

  const sh = (cwd: string, command: string, ...args: string[]) => execFileSync(command, args, { cwd, stdio: "pipe" }).toString();

  function release(version: string, wrangler: string) {
    const dir = join(root, "releases", `esun-mcp-app-esun-mcp-app-v${version}`);
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "esun-mcp-app", version }, null, 2) + "\n");
    writeFileSync(join(dir, "wrangler.jsonc"), wrangler);
    writeFileSync(join(dir, "scripts/merge-wrangler.mjs"), readFileSync("scripts/merge-wrangler.mjs"));
    // Like GitHub's archives: every file carries the release commit's time
    const time = new Date(Date.UTC(2027, 0, Number(version.split(".")[2]) + 1));
    for (const f of ["package.json", "wrangler.jsonc", "scripts/merge-wrangler.mjs", "scripts"]) utimesSync(join(dir, f), time, time);
    sh(join(root, "releases"), "tar", "-czf", `v${version}.tgz`, `esun-mcp-app-esun-mcp-app-v${version}`);
  }

  function publish(version: string) {
    writeFileSync(join(root, "releases", "main-package.json"), JSON.stringify({ version }) + "\n");
  }

  function makeCopy(wrangler: string) {
    copy = join(root, "copy");
    mkdirSync(join(copy, ".github/workflows"), { recursive: true });
    writeFileSync(join(copy, ".github/workflows/update-esun-mcp-app.yml"), template);
    writeFileSync(join(copy, "package.json"), JSON.stringify({ name: "esun-mcp-app", version: "0.2.0" }, null, 2) + "\n");
    writeFileSync(join(copy, "wrangler.jsonc"), wrangler);
    sh(copy, "git", "init", "-q", "-b", "main");
    sh(copy, "git", "add", "-A");
    sh(copy, "git", "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "copy");
    sh(root, "git", "init", "-q", "--bare", "remote.git");
    sh(copy, "git", "remote", "add", "origin", join(root, "remote.git"));
    sh(copy, "git", "push", "-q", "-u", "origin", "main");
  }

  /** Both steps, as GitHub Actions runs them. */
  function update() {
    const env = { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, UPSTREAM: "someone/esun-mcp-app" };
    const output = join(root, "output");
    writeFileSync(output, "");
    const first = spawnSync("bash", ["-e", "-c", step("Find the latest release")], { cwd: copy, env: { ...env, GITHUB_OUTPUT: output }, encoding: "utf8" });
    expect(first.status, first.stderr).toBe(0);
    const out = Object.fromEntries(readFileSync(output, "utf8").trim().split("\n").map((l) => l.split("=")));
    if (out.newer !== "true") return { status: 0, stdout: first.stdout, stderr: "" };
    return spawnSync("bash", ["-e", "-c", step("Copy the release in")], {
      cwd: copy,
      env: { ...env, CURRENT: out.current, LATEST: out.latest },
      encoding: "utf8",
    });
  }

  const config = () => parse(readFileSync(join(copy, "wrangler.jsonc"), "utf8"));
  const pushedVersion = () => JSON.parse(sh(copy, "git", "--git-dir", join(root, "remote.git"), "show", "main:package.json")).version;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "esun-updater-"));
    mkdirSync(join(root, "bin"));
    mkdirSync(join(root, "releases"));
    // Stands in for curl: the last argument is the URL
    writeFileSync(
      join(root, "bin/curl"),
      `#!/bin/bash
url="\${@: -1}"; dir="${join(root, "releases")}"
case "$url" in
  https://raw.githubusercontent.com/someone/esun-mcp-app/main/package.json) cat "$dir/main-package.json" ;;
  https://codeload.github.com/someone/esun-mcp-app/tar.gz/refs/tags/esun-mcp-app-v*) f="$dir/v\${url##*-v}.tgz"; [ -f "$f" ] && cat "$f" || exit 22 ;;
  *) exit 22 ;;
esac
`,
    );
    chmodSync(join(root, "bin/curl"), 0o755);
    release("0.2.0", released);
  });

  it("applies a release's wrangler.jsonc change and keeps the copy's name and KV id", () => {
    makeCopy(deployed(released));
    release("0.2.1", released.replace('"compatibility_date": "2026-12-01"', '"compatibility_date": "2027-03-01"'));
    publish("0.2.1");

    const result = update();

    expect(result.status, result.stderr).toBe(0);
    expect(config()).toMatchObject({ name: "esun-mcp-app-family", compatibility_date: "2027-03-01", kv_namespaces: [{ binding: "OAUTH_KV", id: KV_ID }] });
    expect(pushedVersion()).toBe("0.2.1");
  });

  it("keeps a release change on the same line Cloudflare wrote the KV id into", () => {
    makeCopy(deployed(released));
    release("0.2.1", released.replace('[{ "binding": "OAUTH_KV" }]', '[{ "binding": "OAUTH_KV" }, { "binding": "CACHE_KV" }]'));
    publish("0.2.1");

    const result = update();

    expect(result.status, result.stderr).toBe(0);
    expect(config()).toMatchObject({
      name: "esun-mcp-app-family",
      kv_namespaces: [{ binding: "OAUTH_KV", id: KV_ID }, { binding: "CACHE_KV" }],
      containers: [{ class_name: "EsunBridge", max_instances: 1 }],
      vars: { READ_ONLY: "" },
    });
    expect(pushedVersion()).toBe("0.2.1");
  });

  it("keeps release changes when Cloudflare rewrote the copy's file without comments", () => {
    makeCopy(JSON.stringify(parse(deployed(released)), null, 4) + "\n");
    release("0.2.1", released.replace('"UPDATES_OFF": ""', '"UPDATES_OFF": "",\n    "NEW_VAR": "1"'));
    publish("0.2.1");

    const result = update();

    expect(result.status, result.stderr).toBe(0);
    expect(config()).toMatchObject({ name: "esun-mcp-app-family", vars: { NEW_VAR: "1" }, kv_namespaces: [{ binding: "OAUTH_KV", id: KV_ID }] });
  });

  it("keeps release changes when the release the copy had isn't there to merge against", () => {
    makeCopy(deployed(released));
    sh(root, "rm", join(root, "releases/v0.2.0.tgz"));
    release("0.2.1", released.replace('"compatibility_date": "2026-12-01"', '"compatibility_date": "2027-03-01"'));
    publish("0.2.1");

    const result = update();

    expect(result.status, result.stderr).toBe(0);
    expect(config()).toMatchObject({ name: "esun-mcp-app-family", compatibility_date: "2027-03-01", kv_namespaces: [{ binding: "OAUTH_KV", id: KV_ID }] });
  });

  it("drops a variable the release dropped, also when the copy has its own text in it", () => {
    makeCopy(deployed(released).replace('"UPDATES_OFF": ""', '"UPDATES_OFF": "off"'));
    release("0.2.1", released.replace(/ {2}"vars": \{[^}]*\},\n/, ""));
    publish("0.2.1");

    const result = update();

    expect(result.status, result.stderr).toBe(0);
    expect(config()).toEqual({ ...parse(deployed(released)), vars: undefined });
    expect(pushedVersion()).toBe("0.2.1");
  });

  it("changes nothing when the copy's wrangler.jsonc can't be read", () => {
    makeCopy("{ this isn't JSONC");
    release("0.2.1", released);
    publish("0.2.1");

    const result = update();

    expect(result.status).not.toBe(0);
    expect(pushedVersion()).toBe("0.2.0");
  });

  it("does nothing when the copy is up to date", () => {
    makeCopy(deployed(released));
    publish("0.2.0");

    const result = update();

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Up to date (esun-mcp-app 0.2.0).");
  });
});

describe("mergeWrangler", () => {
  it("reads comments, trailing commas and // inside strings", () => {
    expect(parse('{ // c\n "a": "x // y", /* z */ "b": [1, 2,], }')).toEqual({ a: "x // y", b: [1, 2] });
  });

  it("refuses a copy file that isn't JSONC", () => {
    expect(() => mergeWrangler("{", released, released)).toThrow();
  });

  it("drops a binding's id only when the release dropped the binding", () => {
    const next = released.replace('"kv_namespaces": [{ "binding": "OAUTH_KV" }],', '"kv_namespaces": [{ "binding": "OTHER_KV" }],');
    const { text } = mergeWrangler(deployed(released), released, next);
    expect(parse(text)).toMatchObject({ name: "esun-mcp-app-family", kv_namespaces: [{ binding: "OTHER_KV" }] });
    expect(text).not.toContain(KV_ID);
  });

  it.each([
    ["a trailing comma", '[{ "binding": "OAUTH_KV", }]'],
    ["a line comment at the end", '[{\n    "binding": "OAUTH_KV" // clients, grants\n  }]'],
  ])("writes the id into a release's binding that ends with %s", (_, entry) => {
    const next = released.replace('[{ "binding": "OAUTH_KV" }]', entry);
    const { text, how } = mergeWrangler(deployed(released), null, next);
    expect(how).toBe("release");
    expect(parse(text)).toEqual({ ...parse(next), name: "esun-mcp-app-family", kv_namespaces: [{ binding: "OAUTH_KV", id: KV_ID }] });
  });

  it("keeps an environment's own name and id", () => {
    const env = (name: string, id = "") => `{ "name": "x", "kv_namespaces": [{ "binding": "OAUTH_KV" }], "env": { "dev": { "name": "${name}", "kv_namespaces": [{ "binding": "OAUTH_KV"${id} }] } } }`;
    const { text } = mergeWrangler(env("my-dev", ', "id": "dev-id"'), null, env("x-dev"));
    expect(parse(text).env.dev).toEqual({ name: "my-dev", kv_namespaces: [{ binding: "OAUTH_KV", id: "dev-id" }] });
  });
});

// Once the project has its wrangler.jsonc, the merge script must read it and
// keep a copy's Worker name through an update.
describe.skipIf(!existsSync("wrangler.jsonc"))("the project's wrangler.jsonc", () => {
  const own = existsSync("wrangler.jsonc") ? readFileSync("wrangler.jsonc", "utf8") : "";

  it("is JSONC the merge script reads", () => {
    expect(() => parse(own)).not.toThrow();
  });

  it("keeps a copy's Worker name through an update", () => {
    const name = parse(own).name;
    const at = scan(own).find((v) => v.path.length === 1 && v.path[0] === "name")!;
    const copy = own.slice(0, at.start) + JSON.stringify(`${name}-family`) + own.slice(at.end);
    const { text } = mergeWrangler(copy, own, own);
    expect(parse(text).name).toBe(`${name}-family`);
  });
});
