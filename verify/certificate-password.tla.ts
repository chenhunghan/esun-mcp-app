// On the owner's own computer: an order waits, and two approval pages take the
// certificate's password at once, each with a right or a wrong one, while the
// owner replaces the key at any moment. A right password opens the key that was
// read before it was checked. The vault is the real one.
import { DEFAULT_SETTINGS, Vault } from "../src/vault.js";
import { memoryStorage } from "./storage.js";

Object.defineProperty(globalThis, "crypto", { value: { randomUUID: () => "reservation" }, configurable: true });

type Page = "one" | "other";
type Phase = "idle" | "read" | "checking" | "opened" | "taken" | "reserved" | "done";

const AMOUNT_TWD = 30_000;
const store = new Map<string, unknown>();
const vault = new Vault(memoryStorage(store), () => 1_000_000);
const info = { account: "1", environment: "production", entry: "https://x" } as const;

let ticketKey = 0;
let replaced = false;
let phase: Record<Page, Phase> = { one: "idle", other: "idle" };
/** The version of the key each page read, and opens */
let opens: Record<Page, number> = { one: 0, other: 0 };
let tryAt: Record<Page, number> = { one: 0, other: 0 };
/** The pages that got a right password, and the ones that took the order or booked it */
let right: Record<Page, boolean> = { one: false, other: false };
let acted: Record<Page, boolean> = { one: false, other: false };
/** For each order at E.SUN, the version of the key that signed it and of the login it went with */
let sent: { signedWith: number; login: number }[] = [];

export const prepare = async () => {
  if (ticketKey !== 0) return;
  await vault.saveSettings({ ...DEFAULT_SETTINGS, orders: "on" });
  await vault.saveCredentials("locked key", info);
  ticketKey = (await vault.credentials())!.version;
  await vault.createTicket("t", "sealed order", 600_000);
};

export const ownerReplacesKey = async () => {
  if (ticketKey === 0 || replaced) return;
  replaced = true;
  await vault.saveCredentials("another locked key", info);
};

export const readKey = async (p: Page) => {
  if (ticketKey === 0 || phase[p] !== "idle") return;
  opens = { ...opens, [p]: (await vault.credentials())!.version };
  phase = { ...phase, [p]: "read" };
};

export const countTry = async (p: Page) => {
  if (phase[p] !== "read") return;
  const attempt = await vault.pinAttempt("here:certificate", "tag");
  if (attempt.ok) tryAt = { ...tryAt, [p]: attempt.at };
  phase = { ...phase, [p]: attempt.ok ? "checking" : "done" };
};

export const wrongPassword = (p: Page) => {
  if (phase[p] !== "checking") return;
  phase = { ...phase, [p]: "done" };
};

export const rightPassword = async (p: Page) => {
  if (phase[p] !== "checking") return;
  right = { ...right, [p]: true };
  await vault.pinCorrect("here:certificate", tryAt[p]);
  phase = { ...phase, [p]: "opened" };
};

export const take = async (p: Page) => {
  if (phase[p] !== "opened") return;
  const sealed = await vault.takeTicket("t");
  if (sealed !== null) acted = { ...acted, [p]: true };
  phase = { ...phase, [p]: sealed === null ? "done" : "taken" };
};

export const reserve = async (p: Page) => {
  if (phase[p] !== "taken") return;
  const { ok } = await vault.reserveOrder(AMOUNT_TWD);
  if (ok) acted = { ...acted, [p]: true };
  phase = { ...phase, [p]: ok ? "reserved" : "done" };
};

export const send = async (p: Page) => {
  if (phase[p] !== "reserved") return;
  phase = { ...phase, [p]: "done" };
  const inUse = (await vault.credentials())!.version;
  if (inUse !== ticketKey || opens[p] !== inUse) return;
  sent = [...sent, { signedWith: opens[p], login: inUse }];
};

const ticket = () => store.get("ticket:t") as { state: string } | undefined;
const booked = () => [...store.entries()].filter(([k]) => k.startsWith("budget:")).reduce((n, [, v]) => n + (v as number), 0);

export const onlyAPageWithARightPasswordActs = () => (["one", "other"] as const).every((p) => right[p] || !acted[p]);

export const nothingTakenOrBookedByNoPage = () => acted.one || acted.other || (booked() === 0 && (ticket() === undefined || ticket()!.state === "pending"));

export const sentAtMostOnce = () => sent.length <= 1;

export const signedWithTheKeyThePersonWasShown = () => sent.every((s) => s.signedWith === ticketKey && s.login === ticketKey);
