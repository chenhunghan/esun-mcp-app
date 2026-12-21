import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// @ts-expect-error plain .mjs build script, no types
import * as bootstrap from "../scripts/update-bootstrap.mjs";

const template = readFileSync("docs/update-esun-mcp-app.yml", "utf8");

describe("update workflow template", () => {
  // Cloudflare's Deploy-button copy drops .github/, so the template in
  // docs/ is what deployed copies bootstrap from. The strict identity
  // check only makes sense upstream, where the canonical workflow files
  // live: in a deployed copy .github/ is absent before bootstrap, and
  // after bootstrap it holds the compacted workflow (comments stripped
  // for the prefilled-editor URL), which also never updates in place.
  // Upstream is recognisable by its other workflows, which a copy never
  // receives — bootstrap adds only the update workflow.
  const isUpstream =
    existsSync(".github/workflows/ci.yml") || existsSync(".github/workflows/release-please.yml");

  it.skipIf(!isUpstream)("is identical to the real workflow, so the copy can't drift", () => {
    expect(template).toBe(readFileSync(".github/workflows/update-esun-mcp-app.yml", "utf8"));
  });

  it("merges wrangler.jsonc with the new release's script, which updates with each release", () => {
    expect(template).toContain('node "$work/new/scripts/merge-wrangler.mjs" wrangler.jsonc "$base"');
  });

  it("runs only in people's copies, never upstream", () => {
    expect(template).toContain("if: github.repository != 'chenhunghan/esun-mcp-app'");
  });

  it("copies release-please's tags (esun-mcp-app-vX.Y.Z)", () => {
    expect(template).toContain("refs/tags/esun-mcp-app-v$1");
  });

  it("never touches .github/, the copy's secrets or local state", () => {
    for (const path of [".git", ".github", "wrangler.jsonc", ".dev.vars", ".wrangler", "node_modules"]) {
      expect(template).toContain(`--exclude ${path} `.trimEnd());
    }
  });
});

describe("deploy script", () => {
  // The Deploy button's Workers Builds runs `npm run deploy`
  const scripts = JSON.parse(readFileSync("package.json", "utf8")).scripts as Record<string, string>;

  it("prints the bootstrap notice before wrangler deploy", () => {
    expect(scripts.deploy).toBe(
      'node scripts/update-bootstrap.mjs && wrangler deploy --var "UPDATES_OFF:$(node scripts/update-bootstrap.mjs --var)"',
    );
  });
});

describe("repoFromRemote", () => {
  it.each([
    ["https://github.com/someone/esun-mcp-app.git", "someone/esun-mcp-app"],
    ["https://github.com/someone/my-copy", "someone/my-copy"],
    ["git@github.com:someone/my-copy.git", "someone/my-copy"],
    // Credentials in the remote must never survive into the result.
    ["https://x-access-token:secret@github.com/someone/my-copy.git", "someone/my-copy"],
    ["https://gitlab.com/someone/my-copy.git", null],
    ["", null],
    [null, null],
  ])("%s → %s", (remote, expected) => {
    expect(bootstrap.repoFromRemote(remote)).toBe(expected);
  });
});

describe("prefilledUrl", () => {
  it("builds a GitHub new-file URL that fits and carries the workflow", () => {
    const url = bootstrap.prefilledUrl("someone/my-copy", "main", template);
    expect(url).not.toBeNull();
    expect(url.length).toBeLessThanOrEqual(7500);
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/someone/my-copy/new/main");
    expect(parsed.searchParams.get("filename")).toBe(".github/workflows/update-esun-mcp-app.yml");
    const value = parsed.searchParams.get("value") ?? "";
    expect(value).toContain("name: Update esun-mcp-app");
    expect(value).toContain("scripts/merge-wrangler.mjs");
    expect(value).toContain('cron: "23 5 * * *"');
  });

  it("rejects a bad repo and falls back to main for a bad branch", () => {
    expect(bootstrap.prefilledUrl("not a repo", "main", template)).toBeNull();
    expect(bootstrap.prefilledUrl("someone/my-copy", "x?y", template)).toContain("/new/main?");
  });

  it("keeps any branch name Git allows, encoded, and nested names as path segments", () => {
    expect(bootstrap.prefilledUrl("someone/my-copy", "production+stable", template)).toContain("/new/production%2Bstable?");
    expect(bootstrap.prefilledUrl("someone/my-copy", "fix#1", template)).toContain("/new/fix%231?");
    expect(bootstrap.prefilledUrl("someone/my-copy", "release/2027", template)).toContain("/new/release/2027?");
  });

  it("returns null when the workflow is too long for a URL", () => {
    expect(bootstrap.prefilledUrl("someone/my-copy", "main", template.repeat(4))).toBeNull();
  });
});

describe("bootstrapNotice", () => {
  function copyRoot({ workflow }: { workflow: boolean }) {
    const root = mkdtempSync(join(tmpdir(), "esun-copy-"));
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, "docs/update-esun-mcp-app.yml"), template);
    if (workflow) {
      mkdirSync(join(root, ".github/workflows"), { recursive: true });
      writeFileSync(join(root, ".github/workflows/update-esun-mcp-app.yml"), template);
    }
    return root;
  }

  it("is silent when the workflow is already there", () => {
    expect(bootstrap.bootstrapNotice({ root: copyRoot({ workflow: true }), env: {} })).toBeNull();
  });

  it("prints the prefilled link for a deployed copy", () => {
    const notice = bootstrap.bootstrapNotice({
      root: copyRoot({ workflow: false }),
      env: { GITHUB_REPOSITORY: "someone/my-copy", GITHUB_REF_NAME: "main" },
    });
    expect(notice).toContain("https://github.com/someone/my-copy/new/main?filename=");
    expect(notice).toContain("Commit changes");
  });

  it("never prints credentials from the git remote", () => {
    const root = copyRoot({ workflow: false });
    execFileSync("git", ["init", "-q", root]);
    execFileSync("git", ["-C", root, "remote", "add", "origin", "https://x-access-token:s3cr3t@github.com/someone/my-copy.git"]);
    const notice = bootstrap.bootstrapNotice({ root, env: { WORKERS_CI_BRANCH: "main" } });
    expect(notice).toContain("https://github.com/someone/my-copy/new/main?filename=");
    expect(notice).not.toContain("s3cr3t");
    expect(notice).not.toContain("x-access-token");
  });

  it("degrades to copy-paste instructions when the repo is unknown", () => {
    const notice = bootstrap.bootstrapNotice({
      root: copyRoot({ workflow: false }),
      env: {},
    });
    expect(notice).toContain("docs/update-esun-mcp-app.yml");
    expect(notice).not.toContain("/new/");
  });
});

describe("updatesOffVar", () => {
  function copy(workflow: boolean) {
    const root = mkdtempSync(join(tmpdir(), "esun-copy-"));
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, "docs/update-esun-mcp-app.yml"), template);
    if (workflow) {
      mkdirSync(join(root, ".github/workflows"), { recursive: true });
      writeFileSync(join(root, ".github/workflows/update-esun-mcp-app.yml"), template);
    }
    return root;
  }

  it("names the copy and branch while the workflow is missing", () => {
    const env = { GITHUB_REPOSITORY: "someone/my-copy", GITHUB_REF_NAME: "main" };
    expect(bootstrap.updatesOffVar({ root: copy(false), env })).toBe("someone/my-copy#main");
  });

  it("keeps a branch name with characters Git allows", () => {
    const env = { GITHUB_REPOSITORY: "someone/my-copy", GITHUB_REF_NAME: "production+stable" };
    expect(bootstrap.updatesOffVar({ root: copy(false), env })).toBe("someone/my-copy#production+stable");
  });

  it("says unknown when the build can't tell the repository", () => {
    expect(bootstrap.updatesOffVar({ root: copy(false), env: {} })).toBe("unknown");
  });

  it("is empty once the workflow is there, and upstream", () => {
    expect(bootstrap.updatesOffVar({ root: copy(true), env: {} })).toBe("");
    expect(bootstrap.updatesOffVar({ root: copy(false), env: { GITHUB_REPOSITORY: "chenhunghan/esun-mcp-app" } })).toBe("");
  });

  it("prints only the value with --var, without credentials from the remote", () => {
    const root = copy(false);
    execFileSync("git", ["init", "-q", "-b", "main", root]);
    execFileSync("git", ["-C", root, "remote", "add", "origin", "https://x-access-token:s3cr3t@github.com/someone/my-copy.git"]);
    const run = spawnSync(process.execPath, [join(process.cwd(), "scripts/update-bootstrap.mjs"), "--var"], {
      cwd: root,
      encoding: "utf8",
      env: { PATH: process.env.PATH, WORKERS_CI_BRANCH: "main" },
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe("someone/my-copy#main");
  });

  it("prints nothing with --var in a copy that has the workflow", () => {
    const run = spawnSync(process.execPath, [join(process.cwd(), "scripts/update-bootstrap.mjs"), "--var"], {
      cwd: copy(true),
      encoding: "utf8",
      env: { PATH: process.env.PATH },
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe("");
  });
});

describe("the build step", () => {
  const script = join(process.cwd(), "scripts/update-bootstrap.mjs");

  it("prints the notice and exits 0 in a copy without the workflow", () => {
    const root = mkdtempSync(join(tmpdir(), "esun-copy-"));
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "docs/update-esun-mcp-app.yml"), template);
    const run = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH } });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("One-time step to turn on auto-updates");
  });

  it("still prints when started through a symlinked path", () => {
    const root = mkdtempSync(join(tmpdir(), "esun-copy-"));
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "docs/update-esun-mcp-app.yml"), template);
    const link = join(mkdtempSync(join(tmpdir(), "esun-link-")), "checkout");
    symlinkSync(process.cwd(), link);
    const run = spawnSync(process.execPath, [join(link, "scripts/update-bootstrap.mjs")], {
      cwd: root,
      encoding: "utf8",
      env: { PATH: process.env.PATH },
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("One-time step to turn on auto-updates");
  });

  it("exits 0 and stays quiet when it can't read anything", () => {
    const root = mkdtempSync(join(tmpdir(), "esun-empty-"));
    const run = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH } });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe("");
  });

  it("never throws from printBootstrapNotice", () => {
    expect(() => bootstrap.printBootstrapNotice("/nonexistent/esun")).not.toThrow();
  });
});
