// A question in the chat that's answered twice, in two windows or again because
// an answer got lost, with a yes or a no each time and in any order. The owner
// may turn orders off or want the approval page from now on. Then the assistant
// asks again with a new ticket, and the person says no to that. Real vault;
// confirmThen, execute and decline are restated, split where another answer can
// come in between. A vault call can fail before or after it's carried out.
// Budgets and expiry are in orders.tla.ts.
import { Vault } from "../src/vault.js";
import { memoryStorage } from "./storage.js";

type Window = "phone" | "computer";
type Phase = "idle" | "untaken" | "took" | "sent" | "answered";
type Said = "nothing yet" | "declined" | "refused" | "still waits" | "sent" | "unconfirmed";
type Call = "works" | "never arrives" | "answer lost";

// The reservation id is returned, never stored, and the checker can't run the host's crypto
Object.defineProperty(globalThis, "crypto", { value: { randomUUID: () => "reservation" }, configurable: true });

const TTL_MS = 10 * 60_000;
const store = new Map<string, unknown>();
const vault = new Vault(memoryStorage(store), () => 0);

let asked: 0 | 1 | 2 = 0;
let ownerChanged = false;
let phase: Record<Window, Phase> = { phone: "idle", computer: "idle" };
let said: Record<Window, Said> = { phone: "nothing yet", computer: "nothing yet" };
// What each yes put at E.SUN, and what the server heard of it
let sent: Record<Window, "nothing" | "accepted" | "no answer"> = { phone: "nothing", computer: "nothing" };
const orders = () => (sent.phone === "nothing" ? 0 : 1) + (sent.computer === "nothing" ? 0 : 1);
// "Still waits" was said of an order that was sent
let lied = false;
let second: "not answered" | "no" | "no, and named the first" = "not answered";
let firstWasSent = false;

const answer = (w: Window, s: Said) => {
  phase = { ...phase, [w]: "answered" };
  said = { ...said, [w]: s };
};

export const ask = async () => {
  if (asked !== 0) return;
  asked = 1;
  await vault.saveSettings({ orders: "on", confirm: "chat" });
  await vault.createTicket("first", "sealed order", TTL_MS);
};

export const ownerChanges = async (what: "orders off" | "approval page") => {
  if (asked === 0 || ownerChanged) return;
  ownerChanged = true;
  await vault.saveSettings(what === "orders off" ? { orders: "off" } : { confirm: "page" });
};

export const yes = async (w: Window, call: Call) => {
  if (asked === 0 || phase[w] !== "idle") return;
  const sealed = call === "never arrives" ? null : await vault.takeTicket("first", "chat");
  phase = { ...phase, [w]: sealed !== null && call === "works" ? "took" : "untaken" };
};

export const no = async (w: Window, call: Call) => {
  if (asked === 0 || phase[w] !== "idle") return;
  const declined = call === "never arrives" ? false : await vault.declineTicket("first", JSON.stringify({ status: "declined" }));
  if (declined && call === "works") answer(w, "declined");
  else phase = { ...phase, [w]: "untaken" };
};

// untaken(): what's on record counts
export const tellWhatsOnRecord = async (w: Window, works: boolean) => {
  if (phase[w] !== "untaken") return;
  const t = works ? await vault.ticketResult("first") : null;
  if (t?.state === "done") answer(w, (JSON.parse(t.result!) as { status: Said }).status);
  else if (t?.state === "pending") {
    lied ||= orders() > 0;
    answer(w, "still waits");
  } else answer(w, "unconfirmed");
};

export const send = async (w: Window, answerArrives: boolean) => {
  if (phase[w] !== "took") return;
  if (!(await vault.reserveOrder(30_000)).ok) {
    await vault.settleTicket("first", JSON.stringify({ status: "refused" }));
    answer(w, "refused");
    return;
  }
  sent = { ...sent, [w]: answerArrives ? "accepted" : "no answer" };
  phase = { ...phase, [w]: "sent" };
};

export const settle = async (w: Window, works: boolean) => {
  if (phase[w] !== "sent") return;
  const status = sent[w] === "accepted" ? "sent" : "unconfirmed";
  if (works) await vault.settleTicket("first", JSON.stringify({ status }));
  answer(w, status);
};

export const askAgain = async () => {
  if (asked !== 1) return;
  asked = 2;
  await vault.createTicket("second", "sealed order", TTL_MS);
};

export const noToTheSecond = async () => {
  if (asked !== 2 || second !== "not answered") return;
  await vault.declineTicket("second", JSON.stringify({ status: "declined" }));
  firstWasSent = orders() > 0;
  const own = (await vault.answeredTickets()).find((t) => t.id === "second")!;
  const another = (await vault.answeredTickets()).some((t) => {
    const status = t.result ? (JSON.parse(t.result) as { status: Said }).status : "unconfirmed";
    return t.id !== "second" && t.sealed === own.sealed && (status === "sent" || status === "unconfirmed");
  });
  second = another ? "no, and named the first" : "no";
};

export const sentAtMostOnce = () => orders() <= 1;

// "Declined" and "refused" stay true: nothing is sent for that ticket later either
export const noAnswerDeniesTheOrder = () => !lied && (orders() === 0 || (["phone", "computer"] as const).every((w) => said[w] !== "declined" && said[w] !== "refused"));

export const aNoToTheNextOneNamesTheOrderBefore = () => second !== "no" || !firstWasSent;
