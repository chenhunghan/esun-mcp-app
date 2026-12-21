// Six wrong guesses from one address race each other, while the owner enters
// the right PIN from another address, one form at a time. Between the vault's
// count and the PIN comparison other requests run. The clock stands still, so
// everything falls inside one lockout window.
import { Vault } from "../src/vault.js";
import { memoryStorage } from "./storage.js";

const GUESSES = 6;
const OWNER_VISITS = 6;

const store = new Map<string, unknown>();
const vault = new Vault(memoryStorage(store), () => 1_000_000);

// The guesses are alike, so they're counted rather than named
let started = 0;
let allowed = 0;
// Wrong PINs that reached the comparison with OWNER_PIN
let compared = 0;
let owner: "idle" | "allowed" = "idle";
let ownerAt = 0;
let ownerVisits = 0;
let ownerRefused = false;

export const attempt = async () => {
  if (started >= GUESSES) return;
  started += 1;
  const a = await vault.pinAttempt("attacker", "tag");
  if (a.ok) allowed += 1;
};

export const wrongPin = () => {
  if (allowed === 0) return;
  allowed -= 1;
  compared += 1;
};

export const ownerAttempt = async () => {
  if (owner !== "idle" || ownerVisits >= OWNER_VISITS) return;
  const a = await vault.pinAttempt("owner", "tag");
  if (!a.ok) {
    ownerRefused = true;
    ownerVisits += 1;
    return;
  }
  owner = "allowed";
  ownerAt = a.at;
};

export const rightPin = async () => {
  if (owner !== "allowed") return;
  await vault.pinCorrect("owner", ownerAt);
  owner = "idle";
  ownerVisits += 1;
};

export const fiveGuessesPerWindow = () => compared <= 5;

export const rightPinsNeverLockOut = () => !ownerRefused;
