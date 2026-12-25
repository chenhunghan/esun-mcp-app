// One order ticket, confirmed on the approval page and in the chat at the same
// time, and refused from another window with "Don't buy" or a no in the chat,
// with execute() and decline() split at each await. Any request can end
// between two steps, a vault call can fail, and E.SUN's answer can be lost,
// come back as an error from the session object after E.SUN took the order, or
// be replaced by a gateway's, which looks like one of E.SUN's own at another
// status.
import { surelyRefused } from "../src/esun/client.js";
import { DEFAULT_SETTINGS, Vault } from "../src/vault.js";
import { memoryStorage } from "./storage.js";

type Runner = "page" | "chat";
type Phase = "idle" | "untaken" | "took" | "reserved" | "releasing" | "settling" | "changing" | "done" | "gone";
type Status = "sent" | "refused" | "failed" | "unconfirmed" | "declined";
type Said = "nothing yet" | "nothing sent" | "waiting" | "running" | "expired: nothing sent" | "unknown: nothing sent" | Status;

const TICKET_TTL_MS = 10 * 60_000;
const ID = "t";
const AMOUNT_TWD = 30_000;

// The reservation id is returned, never stored, and the checker can't run the host's crypto
Object.defineProperty(globalThis, "crypto", { value: { randomUUID: () => "reservation" }, configurable: true });

const store = new Map<string, unknown>();
let now = 0;
const vault = new Vault(memoryStorage(store), () => now);

let prepared = false;
let phase: Record<Runner, Phase> = { page: "idle", chat: "idle" };
let status: Record<Runner, Status> = { page: "refused", chat: "refused" };
let reservedDay: Record<Runner, string> = { page: "", chat: "" };
// What each confirmation put at E.SUN: "maybe" when its answer was lost
let atEsun: Record<Runner, "nothing" | "placed" | "maybe"> = { page: "nothing", chat: "nothing" };
// What each confirmation told the person (the approval page or the chat reply)
let reply: Record<Runner, Said> = { page: "nothing yet", chat: "nothing yet" };
// The no, and what it told the person
let no: "idle" | "too late" | "done" = "idle";
let answerToNo: Said = "nothing yet";
// What esun_order_result last told the assistant
let result: Said = "nothing yet";

export const prepare = async () => {
  if (prepared) return;
  prepared = true;
  await vault.saveSettings({ ...DEFAULT_SETTINGS, orders: "on", confirm: "chat" });
  await vault.createTicket(ID, "sealed order", TICKET_TTL_MS);
};

export const tenMinutesPass = () => {
  if (!prepared || now !== 0) return;
  now = TICKET_TTL_MS;
};

// What ticketOutcome makes of one read, as the tools put it
const said = (t: { state: string; expired: boolean; result?: string } | null): Said => {
  if (!t) return "unknown: nothing sent";
  if (t.state === "done" && t.result) return (JSON.parse(t.result) as { status: Status }).status;
  if (t.state === "pending") return t.expired ? "expired: nothing sent" : "waiting";
  return "running";
};

export const take = async (r: Runner) => {
  if (!prepared || phase[r] !== "idle") return;
  const sealed = await vault.takeTicket(ID, r);
  phase = { ...phase, [r]: sealed === null ? "untaken" : "took" };
};

// A failed read is answered as "may be on its way"
export const explainUntaken = async (r: Runner, works: boolean) => {
  if (phase[r] !== "untaken") return;
  phase = { ...phase, [r]: "done" };
  reply = { ...reply, [r]: works ? said(await vault.ticketResult(ID)) : "running" };
};

export const reserve = async (r: Runner) => {
  if (phase[r] !== "took") return;
  const reservation = await vault.reserveOrder(AMOUNT_TWD);
  if (!reservation.ok) {
    await vault.settleTicket(ID, JSON.stringify({ status: "refused" }));
    phase = { ...phase, [r]: "done" };
    reply = { ...reply, [r]: "refused" };
    return;
  }
  reservedDay = { ...reservedDay, [r]: reservation.day };
  phase = { ...phase, [r]: "reserved" };
};

export const decline = async () => {
  if (!prepared || no !== "idle") return;
  const declined = await vault.declineTicket(ID, JSON.stringify({ status: "declined" }));
  no = declined ? "done" : "too late";
  if (declined) answerToNo = "declined";
};

export const explainTooLate = async (works: boolean) => {
  if (no !== "too late") return;
  no = "done";
  answerToNo = works ? said(await vault.ticketResult(ID)) : "running";
};

// Opening the ticket or reserving throws; the tool answers "This call sent nothing"
export const vaultFailsBeforeSend = (r: Runner) => {
  if (phase[r] !== "took") return;
  phase = { ...phase, [r]: "gone" };
  reply = { ...reply, [r]: "nothing sent" };
};

type Answer = "accepted" | "refused" | "repeated" | "gateway" | "lost" | "rpcError";
const ERRORS: Partial<Record<Answer, [status: number, code: string]>> = { refused: [400, "AG00000"], repeated: [400, "AGA0004"], gateway: [503, "AG00004"] };

// "lost" and "rpcError" both reach execute as a thrown error that isn't
// E.SUN's refusal, so both are "unconfirmed". "repeated": something on the way
// sent the request twice, and this answers the second.
export const send = (r: Runner, answer: Answer) => {
  if (phase[r] !== "reserved") return;
  if (answer === "accepted" || answer === "rpcError" || answer === "repeated") atEsun = { ...atEsun, [r]: "placed" };
  if (answer === "lost" || answer === "gateway") atEsun = { ...atEsun, [r]: "maybe" };
  const error = ERRORS[answer];
  const s: Status = answer === "accepted" ? "sent" : error && surelyRefused(...error) ? "failed" : "unconfirmed";
  status = { ...status, [r]: s };
  phase = { ...phase, [r]: s === "failed" ? "releasing" : "settling" };
};

export const release = async (r: Runner, works: boolean) => {
  if (phase[r] !== "releasing") return;
  if (works) await vault.releaseOrder(reservedDay[r], AMOUNT_TWD);
  phase = { ...phase, [r]: "settling" };
};

export const settle = async (r: Runner, works: boolean) => {
  if (phase[r] !== "settling") return;
  if (works) await vault.settleTicket(ID, JSON.stringify({ status: status[r] }));
  phase = { ...phase, [r]: "changing" };
};

export const accountChanged = async (r: Runner, works: boolean) => {
  if (phase[r] !== "changing") return;
  if (works) await vault.cacheDrop("orders");
  phase = { ...phase, [r]: "done" };
  reply = { ...reply, [r]: status[r] };
};

// The isolate goes away: no reply at all
export const vanish = (r: Runner) => {
  if (phase[r] === "idle" || phase[r] === "done" || phase[r] === "gone") return;
  phase = { ...phase, [r]: "gone" };
};

export const askResult = async (works: boolean) => {
  if (!prepared) return;
  result = works ? said(await vault.ticketResult(ID)) : "running";
};

const deniesASend = (said: Said) => said === "nothing sent" || said === "refused" || said === "declined" || said === "failed" || said === "expired: nothing sent" || said === "unknown: nothing sent";
const sentOrMaybe = () => (atEsun.page === "nothing" ? 0 : 1) + (atEsun.chat === "nothing" ? 0 : 1);
const bookedTwd = () => (store.get("budget:1970-01-01") as number | undefined) ?? 0;

export const atMostOnce = () => sentOrMaybe() <= 1;

// An order that may exist stays booked
export const budgetCoversOrders = () => bookedTwd() >= sentOrMaybe() * AMOUNT_TWD;

// Neither confirmation's own send nor the other's, and never one after the no was taken
export const replyNeverDeniesASend = () => !((deniesASend(reply.page) || deniesASend(reply.chat) || deniesASend(answerToNo)) && sentOrMaybe() > 0);

export const resultNeverDeniesASend = () => !(deniesASend(result) && sentOrMaybe() > 0);
