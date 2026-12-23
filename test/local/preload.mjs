/**
 * Loaded into the built command before it runs: moves its clock to trading
 * hours, and sends what it asks E.SUN and Fugle to the emulator. Any other
 * address outside this computer is refused and written down.
 */
import { appendFileSync } from "node:fs";
import net from "node:net";

const { TEST_AHEAD_MS, TEST_ESUN_PORT, TEST_NOTES } = process.env;
const EMULATED = new Set(["esuntradingapi-simulation.esunsec.com.tw", "api.fugle.tw"]);
const HERE = new Set(["127.0.0.1", "localhost", "::1"]);

const RealDate = Date;
const ahead = Number(TEST_AHEAD_MS);
globalThis.Date = class extends RealDate {
  constructor(...args) {
    if (args.length) super(...args);
    else super(RealDate.now() + ahead);
  }
  static now() {
    return RealDate.now() + ahead;
  }
};

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const [options, then] = Array.isArray(args[0]) ? args[0] : args;
  const host = options.host ?? "localhost";
  if (options.path || HERE.has(host)) return connect.apply(this, args);
  if (EMULATED.has(host)) return connect.call(this, { ...options, host: "127.0.0.1", port: Number(TEST_ESUN_PORT) }, then);
  appendFileSync(`${TEST_NOTES}/strays`, `${host}\n`);
  process.nextTick(() => this.destroy(new Error("Blocked by the test")));
  return this;
};

if (process.argv[2] === "serve") appendFileSync(`${TEST_NOTES}/servers`, `${process.pid}\n`);

if (process.env.TEST_REJECTION) {
  setTimeout(() => {
    console.error("something a library says");
    void Promise.reject(new Error("nobody waits for this"));
  }, 300);
}
