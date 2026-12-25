// The owner practises, then saves their real login on the same day, and may go
// back to practice and to real money again. A ticket taken for practice may be
// booked, or given back, only once the real login is there. The question is
// what practice uses up of the day's limit for real money.
import { DEFAULT_SETTINGS, Vault } from "../src/vault.js";
import { memoryStorage } from "./storage.js";

// The reservation id is returned, never stored, and the checker can't run the host's crypto
Object.defineProperty(globalThis, "crypto", { value: { randomUUID: () => "reservation" }, configurable: true });

type Money = "practice" | "real";

const ORDER = 50_000;
const DAY_LIMIT = DEFAULT_SETTINGS.dailyLimitTwd;

const store = new Map<string, unknown>();
const vault = new Vault(memoryStorage(store), () => 0);

let login: "none" | Money = "none";
let saves = 0;
let ordersOn = false;
let taken: Money | null = null;
let onTheWay: { money: Money; day: string } | null = null;
let sent: Record<Money, number> = { practice: 0, real: 0 };
// A real order was refused for the day's limit though it fits
let refusedWithRoom = false;
// What esun_order_limits last said is used, when that wasn't what had been sent and is on its way
let toldWrong = false;

export const saveLogin = async (money: Money) => {
  if (login === money || saves >= 3) return;
  saves += 1;
  await vault.saveCredentials("sealed", { account: "1", environment: money === "real" ? "production" : "simulation", entry: "https://x" });
  login = money;
  ordersOn = (await vault.settings()).orders === "on";
};

export const ownerTurnsOrdersOn = async () => {
  if (login === "none" || ordersOn) return;
  ordersOn = true;
  await vault.saveSettings({ orders: "on" });
};

export const confirm = () => {
  if (!ordersOn || login === "none" || taken !== null) return;
  taken = login;
};

export const book = async () => {
  if (taken === null || onTheWay !== null) return;
  const money = taken;
  taken = null;
  const r = await vault.reserveOrder(ORDER, ORDER, false, money);
  if (r.ok) onTheWay = { money, day: r.day };
  else if (r.reason === "daily" && sent[money] + ORDER <= DAY_LIMIT) refusedWithRoom = true;
};

export const esunAnswers = async (accepted: boolean) => {
  if (onTheWay === null) return;
  const { money, day } = onTheWay;
  onTheWay = null;
  if (accepted) sent = { ...sent, [money]: sent[money] + ORDER };
  else await vault.releaseOrder(day, ORDER, money);
};

export const askLimits = async () => {
  if (login === "none") return;
  const { usedTwd } = await vault.budget();
  toldWrong = usedTwd !== sent[login] + (onTheWay !== null && onTheWay.money === login ? ORDER : 0);
};

export const ordersThatFitGoThrough = () => !refusedWithRoom;

export const realOrdersStayWithinTheLimit = () => sent.real <= DAY_LIMIT;

export const usedIsThatMoneysOwn = () => !toldWrong;
