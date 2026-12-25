// E.SUN's login can't be reached at first, and an order is open. The apps
// keep asking, an assistant wants to cancel the order, and the owner presses
// "Try again", in any order. The day starts with nearly all of its usual
// logins used. What EsunSession does with a login is restated, since it needs
// the Workers runtime. Every call runs to its end in one step: the question is
// what's left for the cancel, not a race.
import { Vault, type LoginBy } from "../src/vault.js";
import { memoryStorage } from "./storage.js";

const MIN = 60_000;
const USED = 158;

const store = new Map<string, unknown>();
store.set("rate:esun-login-day", Array(USED).fill(0));
store.set("rate:esun-login-usual", Array(USED).fill(0));
let now = 2 * MIN;
const vault = new Vault(memoryStorage(store), () => now);

let loggedIn = false;
let reachable = false;
let looks = 0;
let presses = 0;
let cancels = 0;
let logins = USED;
let cancelled: "not asked" | "ready" | "E.SUN is away" | "held back" = "not asked";

const login = async (by: LoginBy) => {
  if (loggedIn) return "ready";
  if (!(await vault.loginAttempt(by)).ok) return "held back";
  logins += 1;
  if (!reachable) return "E.SUN is away";
  loggedIn = true;
  await vault.loginAnswered();
  return "ready";
};

export const outageEnds = () => {
  reachable = true;
};

export const tokenExpires = () => {
  loggedIn = false;
};

export const anAppLooks = async () => {
  if (looks >= 3) return;
  looks += 1;
  now += 10 * MIN;
  await login("usual");
};

export const ownerPresses = async () => {
  if (presses >= 1) return;
  presses += 1;
  now += 5_000;
  await login("owner");
};

export const assistantPreparesTheCancel = async () => {
  if (cancels >= 2) return;
  cancels += 1;
  now += MIN;
  cancelled = await login("cancel");
};

export const aCancelIsNeverHeldBack = () => cancelled !== "held back";

export const atMost200LoginsADay = () => logins <= 200;
