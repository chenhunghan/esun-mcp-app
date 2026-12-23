// The owner prepares an order and replaces the simulation key with the
// production one at any moment, also while the order is being prepared or
// sent. E.SUN may refuse the login's token once, and the order goes again with
// a new login. Orders allowed for practice are off with the production key,
// until the owner turns them on again. The vault is the real one.
import { DEFAULT_SETTINGS, type OrderSettings, Vault } from "../src/vault.js";
import { memoryStorage } from "./storage.js";

Object.defineProperty(globalThis, "crypto", { value: { randomUUID: () => "reservation" }, configurable: true });

type Environment = "simulation" | "production";

const store = new Map<string, unknown>();
const vault = new Vault(memoryStorage(store), () => 0);
const info = (environment: Environment) => ({ account: "1", environment, entry: "https://x" });

let set = false;
let replaced = false;
let allowedAgain = false;
let phase: "none" | "preparing" | "waiting" | "taken" | "reserved" | "retrying" | "sent" | "refused" = "none";
let ticket: { key: number; shown: Environment } | null = null;
let sentTo: Environment[] = [];

export const setUpSimulationKey = async () => {
  if (set) return;
  set = true;
  await vault.saveCredentials("simulation key", info("simulation"));
  await vault.saveSettings({ ...DEFAULT_SETTINGS, orders: "on" });
};

export const startPreparing = async () => {
  if (!set || phase !== "none") return;
  const saved = (await vault.credentials())!;
  ticket = { key: saved.version, shown: saved.info.environment };
  phase = "preparing";
};

export const createTicket = async () => {
  if (phase !== "preparing") return;
  await vault.createTicket("t", "sealed order", 600_000);
  phase = "waiting";
};

export const ownerSavesProductionKey = async () => {
  if (!set || replaced) return;
  replaced = true;
  await vault.saveCredentials("production key", info("production"));
};

export const ownerAllowsOrdersAgain = async () => {
  if (!replaced || allowedAgain) return;
  allowedAgain = true;
  await vault.saveSettings({ orders: "on" });
};

export const personConfirms = async () => {
  if (phase !== "waiting") return;
  phase = (await vault.takeTicket("t")) === null ? "refused" : "taken";
};

export const reserve = async () => {
  if (phase !== "taken") return;
  if ((await vault.reserveOrder(30_000)).ok) phase = "reserved";
};

export const sendToEsun = async (tokenTaken: boolean) => {
  if ((phase !== "reserved" && phase !== "retrying") || ticket === null) return;
  const inUse = (await vault.credentials())!;
  if (inUse.version !== ticket.key) {
    phase = "refused";
    return;
  }
  sentTo = [...sentTo, inUse.info.environment];
  if (tokenTaken) phase = "sent";
  else phase = phase === "reserved" ? "retrying" : "refused";
};

export const orderGoesOnlyWhereThePersonWasShown = () => sentTo.every((e) => e === ticket?.shown);

export const practiceAllowsNoRealMoney = () => !replaced || allowedAgain || (store.get("settings") as OrderSettings).orders === "off";
