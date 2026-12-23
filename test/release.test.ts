import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(path, "utf8");

/** Each job of a workflow, as text. */
const jobs = (path: string): Record<string, string> => {
  const [, ...parts] = read(path).split(/^jobs:$/m)[1]!.split(/^ {2}([\w-]+):$/m);
  return Object.fromEntries(parts.flatMap((name, i) => (i % 2 ? [] : [[name, parts[i + 1]!]])));
};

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
    expect(Object.keys(jobs(workflow))).toEqual(["release-please", "package", "npm", "registry"]);
    for (const [name, job] of Object.entries(jobs(workflow))) expect(job, name).toMatch(/^ {4}if: github\.repository == 'chenhunghan\/esun-mcp-app'( &&|$)/m);
  });

  it.skipIf(!existsSync(workflow))("publishes to npm only what it released, with no stored token", () => {
    const { package: pack, npm } = jobs(workflow);
    for (const job of [pack, npm]) expect(job).toMatch(/^ {4}if: .* && needs\.release-please\.outputs\.release_created == 'true'$/m);
    expect(pack).toContain("ref: ${{ needs.release-please.outputs.tag_name }}");
    expect(pack).toContain("npm run test:local");
    // Where publishing is allowed, no dependency's code runs
    expect(pack).toContain("permissions:\n      contents: read\n    steps:");
    expect(npm).toContain("permissions:\n      id-token: write\n    steps:");
    expect(npm).not.toMatch(/npm (ci|install|run)|secrets\.|TOKEN/);
  });

  it.skipIf(!existsSync(workflow))("tells the MCP registry about a release, and runs nothing there but its tool", () => {
    const { registry } = jobs(workflow);
    expect(registry).toContain("needs: [release-please, npm]");
    expect(registry).toMatch(/^ {4}if: .* && needs\.release-please\.outputs\.release_created == 'true'$/m);
    expect(registry).toContain("ref: ${{ needs.release-please.outputs.tag_name }}");
    expect(registry).toContain("permissions:\n      contents: read\n      id-token: write\n    steps:");
    expect(registry).toMatch(/\b[0-9a-f]{64} .*sha256sum --check/);
    expect(registry).not.toMatch(/secrets\.|\bnpx\b|\bnpm (ci|install|run|publish)/);
  });
});

describe("server.json, for the MCP registry", () => {
  const server = JSON.parse(read("server.json"));
  const config = JSON.parse(read("release-please-config.json"));
  const pkg = JSON.parse(read("package.json"));

  it("names the npm package, which names it back", () => {
    expect(server.name).toBe(`io.github.chenhunghan/${pkg.name}`);
    expect(pkg.mcpName).toBe(server.name);
    expect(server.packages).toEqual([
      { registryType: "npm", identifier: pkg.name, version: pkg.version, transport: { type: "stdio" } },
    ]);
  });

  it("gets every release's version", () => {
    expect(server.version).toBe(pkg.version);
    expect(config.packages["."]["extra-files"]).toEqual(
      ["$.version", "$.packages[0].version"].map((jsonpath) => ({ type: "json", path: "server.json", jsonpath })),
    );
  });

  // An address would look like a server that anyone can connect to
  it("says that it's unofficial and run by each person, and gives no address", () => {
    expect(server.description).toMatch(/^Unofficial: .*You run it yourself\.$/);
    expect(server.description.length).toBeLessThanOrEqual(100);
    expect(server.remotes).toBeUndefined();
  });
});

describe("the npm package", () => {
  const pkg = JSON.parse(read("package.json"));

  it("is the command only, with its libraries built in", () => {
    expect(pkg.private).toBeUndefined();
    expect(pkg.bin).toEqual({ [pkg.name]: "dist/local/index.js" });
    expect(pkg.files).toEqual(["dist/local", "THIRD_PARTY_NOTICES.md"]);
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.scripts.prepack).toBe("npm run build:local");
  });

  it("names the repository npm checks the publisher against", () => {
    expect(pkg.repository.url).toBe("git+https://github.com/chenhunghan/esun-mcp-app.git");
  });
});

describe("CI", () => {
  it("tests the command on the oldest Node version it's said to run on", () => {
    const oldest = JSON.parse(read("package.json")).engines.node.replace(">=", "");
    expect(jobs(".github/workflows/ci.yml")["local"]).toContain(`node: ["${oldest}.0.0",`);
  });
});
