// One-time auto-update bootstrap notice, printed during the build.
//
// Cloudflare's Deploy button copies this repository into the user's GitHub
// account but leaves out `.github/workflows/`, so a deployed copy has no
// update workflow and never auto-updates. The template therefore also
// lives at docs/update-esun-mcp-app.yml (kept identical to the real
// workflow by test/update-bootstrap.test.ts), and when the workflow is
// missing we print a link to GitHub's editor prefilled with it: one click,
// one commit, and daily update checks work from then on.
//
// This must never fail the build and never print secrets: the git remote is
// only parsed for owner/repo, never echoed.

import { execSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { OWNER_REPO, TEMPLATE_PATH, WORKFLOW_PATH, isBranchName, prefilledUrl } from "./update-link.mjs";

export { compactWorkflow, prefilledUrl, TEMPLATE_PATH, WORKFLOW_PATH } from "./update-link.mjs";

const UPSTREAM = "chenhunghan/esun-mcp-app";

/** "owner/repo" from a git remote URL, or null. Never returns credentials. */
export function repoFromRemote(remote) {
  const match = /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(
    String(remote ?? "").trim(),
  );
  return match && OWNER_REPO.test(match[1]) ? match[1] : null;
}

function git(command, cwd) {
  try {
    return execSync(command, { cwd, stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
  } catch {
    return null;
  }
}

/**
 * Where this build's repository lives, best effort. Workers Builds does not
 * document a repo owner/name variable, so fall back to the checkout's git
 * remote; GitHub Actions provides GITHUB_REPOSITORY.
 */
export function detectRepo(env, cwd) {
  if (OWNER_REPO.test(env.GITHUB_REPOSITORY ?? "")) {
    return { repo: env.GITHUB_REPOSITORY, branch: env.GITHUB_REF_NAME };
  }
  const repo = repoFromRemote(git("git remote get-url origin", cwd));
  const branch =
    env.WORKERS_CI_BRANCH || git("git rev-parse --abbrev-ref HEAD", cwd);
  return { repo, branch: branch === "HEAD" ? null : branch };
}

/**
 * The notice to print, or null when the update workflow is already present
 * (upstream, and copies that did the one-time step).
 */
export function bootstrapNotice({ root, env = process.env }) {
  if (existsSync(resolve(root, WORKFLOW_PATH))) return null;
  let template;
  try {
    template = readFileSync(resolve(root, TEMPLATE_PATH), "utf8");
  } catch {
    return null;
  }
  const { repo, branch } = detectRepo(env, root);
  const url = repo && repo !== UPSTREAM ? prefilledUrl(repo, branch, template) : null;
  const lines = [
    "",
    "==================================================================",
    "One-time step to turn on auto-updates",
    "",
    "Cloudflare's copy of esun-mcp-app does not include the update",
    "workflow, so this copy will not update itself yet. Add it once:",
    "",
  ];
  if (url) {
    lines.push(
      "  1. Open this link (GitHub editor, file already filled in):",
      "",
      `     ${url}`,
      "",
      "  2. Click \"Commit changes\" — that's it.",
    );
  } else {
    lines.push(
      `  1. In your GitHub copy, create the file ${WORKFLOW_PATH}`,
      `     with the contents of ${TEMPLATE_PATH} from this repository`,
      `     (also at https://github.com/${UPSTREAM}/blob/main/${TEMPLATE_PATH}).`,
      "  2. Commit it — that's it.",
    );
  }
  lines.push(
    "",
    "From then on your copy checks for a new release every day and",
    "Cloudflare redeploys it. To update right away afterwards:",
    "GitHub → your copy → Actions → Update esun-mcp-app → Run workflow.",
    "==================================================================",
    "",
  );
  return lines.join("\n");
}

/**
 * The Worker's UPDATES_OFF value: "owner/repo#branch" while a copy lacks the
 * workflow, "unknown" when its repository can't be told, "" otherwise.
 */
export function updatesOffVar({ root, env = process.env }) {
  if (existsSync(resolve(root, WORKFLOW_PATH)) || !existsSync(resolve(root, TEMPLATE_PATH))) return "";
  const { repo, branch } = detectRepo(env, root);
  if (repo === UPSTREAM) return "";
  if (!repo) return "unknown";
  return isBranchName(branch) ? `${repo}#${branch}` : repo;
}

/** Print the notice if needed. Never throws. */
export function printBootstrapNotice(root = process.cwd()) {
  try {
    const notice = bootstrapNotice({ root });
    if (notice) console.log(notice);
  } catch {
    // A missing notice must never break a deploy.
  }
}

// `node scripts/update-bootstrap.mjs`, run by `npm run deploy` before
// `wrangler deploy`: always exits 0, so the notice can't stop a deploy.
try {
  if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
    if (process.argv.includes("--var")) {
      // Becomes part of the deploy command line: only the value, no newline
      let value = "";
      try {
        value = updatesOffVar({ root: process.cwd() });
      } catch {
        value = "";
      }
      process.stdout.write(value);
    } else printBootstrapNotice();
  }
} catch {
  // As above: never fail the build.
}
