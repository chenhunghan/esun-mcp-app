// The prefilled GitHub link that adds the update workflow to a copy. No
// imports, so the build script (Node) and the Worker share it.

export const WORKFLOW_PATH = ".github/workflows/update-esun-mcp-app.yml";
export const TEMPLATE_PATH = "docs/update-esun-mcp-app.yml";
// Prefilled-editor URLs much beyond this get truncated by browsers/GitHub.
const MAX_URL_LENGTH = 7500;

export const OWNER_REPO = /^[\w.-]+\/[\w.-]+$/;

/**
 * The workflow as it goes into the prefilled editor: comments and blank
 * lines stripped, because the full file URL-encodes past GitHub's practical
 * URL length limit. A header points back at the commented template.
 */
export function compactWorkflow(template) {
  const lines = template
    .split("\n")
    .filter((line) => line.trim() && !line.trimStart().startsWith("#"));
  return [
    "# Daily auto-update for your esun-mcp-app copy.",
    `# Commented original: ${TEMPLATE_PATH} in this repository.`,
    ...lines,
    "",
  ].join("\n");
}

/** A name `git check-ref-format --branch` accepts. */
export function isBranchName(name) {
  if (typeof name !== "string" || !name || name === "@" || name.startsWith("-")) return false;
  // Control characters and spaces are what Git refuses, so the regex names them
  // oxlint-disable-next-line no-control-regex
  if (/[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{|\/\/|\.$|^\/|\/$/.test(name)) return false;
  return name.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"));
}

/** Prefilled GitHub new-file URL, or null if it would be too long. */
export function prefilledUrl(repo, branch, template) {
  if (!OWNER_REPO.test(repo ?? "")) return null;
  const path = isBranchName(branch) ? branch.split("/").map(encodeURIComponent).join("/") : "main";
  const url =
    `https://github.com/${repo}/new/${path}` +
    `?filename=${encodeURIComponent(WORKFLOW_PATH)}` +
    `&value=${encodeURIComponent(compactWorkflow(template))}`;
  return url.length <= MAX_URL_LENGTH ? url : null;
}
