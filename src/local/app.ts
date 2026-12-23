/** What the host in this folder runs: this project's own classes, pages and tools, the same as on Cloudflare. */
import pkg from "../../package.json" with { type: "json" };
import { accountFor, demoMode } from "../backend.js";
import { Sealer } from "../crypto.js";
import { encryptionKey, type Env } from "../env.js";
import { createServer } from "../server.js";
import { site } from "../site.js";
import { EsunVault } from "../vault-do.js";
import { taipeiDay } from "../vault.js";
import { choosePinPage, isPinForm } from "./choose-pin.js";
import { LocalSession, LocalStream } from "./connections.js";
import { keyLock } from "./key-lock.js";

/** The server while it runs: its bindings and the address of its pages. */
export interface Running {
  env: Env;
  origin: string;
}

const sealer = (env: Env) => new Sealer(() => encryptionKey(env));

export const app = {
  name: pkg.name,
  version: pkg.version,
  /** Moves the data folder, for tests */
  dirVariable: "ESUN_DIR",
  /** Demo mode has a server and a folder of its own, so made-up and real data never meet */
  subfolder: process.env["ESUN_DEMO"] === "1" ? "demo" : "",
  /** How long to stay after the last assistant or page: longer than an order waits for its approval */
  lingerMs: 15 * 60_000,
  /** By the names the deployed server binds */
  classes: { EsunVault, EsunSession: LocalSession, EsunStream: LocalStream },

  env: (namespace: (className: string) => unknown) =>
    ({
      VAULT: namespace("EsunVault"),
      ESUN: namespace("EsunSession"),
      STREAM: namespace("EsunStream"),
      ...(app.subfolder && { ESUN_DEMO: "1" }),
      OWN_COMPUTER: { ...keyLock, reset: `npx -y ${pkg.name} reset` },
      // Without OAUTH_KV and OAUTH_PROVIDER: only this computer's user can start the command, so there's no OAuth
    }) as unknown as Env,

  /** The chosen PIN as it's kept: not readable at a glance, though its key is in the same file */
  sealPin: (env: Env, pin: string) => sealer(env).seal("pin", pin),
  openPin: (env: Env, sealed: string) => sealer(env).open<string>("pin", sealed),

  setupUrl: ({ origin }: Running) => `${origin}/setup`,

  pages:
    ({ env }: Running, choosePin: (pin: string) => Promise<boolean>) =>
    async (request: Request): Promise<Response> => {
      // The PIN form also when it comes second, to say that there's a PIN already
      const choosing = new URL(request.url).pathname === "/setup" && (!env.OWNER_PIN || (await isPinForm(request)));
      return choosing ? choosePinPage(request, choosePin) : site(request, env);
    },

  server: ({ env, origin }: Running) => createServer({ env, origin, account: accountFor(env), version: pkg.version, updatesLink: null }),

  /**
   * Whether to stay for this alarm though nobody is connected. An alarm for
   * today means that orders sent today can still change: staying until their
   * last session closed records each fill and cancel, as the deployed server
   * does. One for a later day is kept, and rings when the server next runs.
   */
  waitsFor: (env: Env, alarm: number) => !demoMode(env) && taipeiDay(Math.max(alarm, Date.now())) === taipeiDay(Date.now()),
};
