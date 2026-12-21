import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(path, "utf8");

describe("release-please", () => {
  const config = JSON.parse(read("release-please-config.json"));
  const manifest = JSON.parse(read(".release-please-manifest.json"));
  const pkg = JSON.parse(read("package.json"));

  it("releases the node package at the root", () => {
    expect(config["release-type"]).toBe("node");
    expect(Object.keys(config.packages)).toEqual(["."]);
  });

  it("tags esun-mcp-app-vX.Y.Z, which the updater downloads", () => {
    // The tag is "<package name>-v<version>"
    expect(pkg.name).toBe("esun-mcp-app");
    expect(config["include-component-in-tag"]).not.toBe(false);
    expect(read("docs/update-esun-mcp-app.yml")).toContain(`refs/tags/${pkg.name}-v$1`);
  });

  it("starts from package.json's version", () => {
    expect(manifest).toEqual({ ".": pkg.version });
  });

  // GitHub refuses workflow files from tokens without the workflow scope,
  // so a person adds this file; the check runs once it's there.
  const workflow = ".github/workflows/release-please.yml";
  it.skipIf(!existsSync(workflow))("runs only upstream", () => {
    expect(read(workflow)).toContain(
      "if: github.repository == 'chenhunghan/esun-mcp-app'",
    );
  });
});
