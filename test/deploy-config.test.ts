import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "../scripts/merge-wrangler.mjs";

// What the Deploy to Cloudflare button reads: wrangler.jsonc for the
// resources and variables, .dev.vars.example for the secrets it asks for, and
// package.json for the deploy command and the form's descriptions.

const wrangler = parse(readFileSync("wrangler.jsonc", "utf8"));
const pkg = JSON.parse(readFileSync("package.json", "utf8"));

describe("the Deploy form", () => {
  const secrets = readFileSync(".dev.vars.example", "utf8")
    .split("\n")
    .filter((l) => /^\s*\w+\s*=/.test(l))
    .map((l) => [l.split("=")[0]!.trim(), l.slice(l.indexOf("=") + 1).trim()]);

  it("asks for one secret, OWNER_PIN", () => {
    expect(secrets.map(([name]) => name)).toEqual(["OWNER_PIN"]);
  });

  it("leaves nothing else to fill in: it refuses an empty field, also one from vars", () => {
    const fields = [...secrets, ...Object.entries(wrangler.vars ?? {})];
    expect(fields.filter(([, value]) => String(value ?? "").trim() === "").map(([name]) => name)).toEqual(["OWNER_PIN"]);
  });
});

describe("wrangler.jsonc", () => {
  it("lets Cloudflare provision the KV namespace on deploy", () => {
    expect(wrangler.kv_namespaces).toEqual([{ binding: "OAUTH_KV" }]);
  });

  it("creates the vault, the E.SUN session and the order stream as SQLite Durable Objects", () => {
    expect(wrangler.durable_objects.bindings).toEqual([
      { name: "VAULT", class_name: "EsunVault" },
      { name: "ESUN", class_name: "EsunSession" },
      { name: "STREAM", class_name: "EsunStream" },
    ]);
    expect(wrangler.migrations).toEqual([{ tag: "v1", new_sqlite_classes: ["EsunVault", "EsunSession", "EsunStream"] }]);
  });

  it("needs no container", () => {
    expect(wrangler.containers).toBeUndefined();
  });

  it("keeps no logs of brokerage traffic", () => {
    expect(wrangler.observability).toEqual({ enabled: false, logs: { enabled: false, invocation_logs: false } });
    expect(wrangler.upload_source_maps).toBe(false);
  });

  it("turns on the workers.dev address explicitly", () => {
    expect(wrangler.workers_dev).toBe(true);
  });
});

describe("package.json", () => {
  it("describes every field of the Deploy form", () => {
    const bindings = pkg.cloudflare.bindings;
    expect(Object.keys(bindings).sort()).toEqual(["OAUTH_KV", "OWNER_PIN", ...Object.keys(wrangler.vars ?? {})].sort());
    expect(bindings.OWNER_PIN.description).toContain("at least 6 characters");
  });
});
