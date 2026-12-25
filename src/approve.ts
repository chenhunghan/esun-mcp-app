/**
 * The approval of one prepared order (/approve/<ticket>), on two screens: the
 * order with "Buy" and "Don't buy", then the PIN (or the certificate's
 * password) alone. A password manager may press a form's button by itself once
 * it has filled in, so no page has both the order's first look and the field
 * that sends it. The second is only the answer to "Buy" on the first and has no
 * address of its own: an assistant could give a link to it. Sends an order at
 * most once.
 */
import { approve } from "./approval.js";
import { asksForCertificate } from "./backend.js";
import type { Env } from "./env.js";
import type { Money } from "./esun/client.js";
import { notional, SESSIONS, TRADES } from "./esun/rules.js";
import { ask, escapeHtml, field, page, pinField, takesLong, TICK, whose } from "./html.js";
import { confirmedAlike, decline, describeTicket, ticketOutcome, whatCame, type Outcome, type StockName, type Ticket } from "./orders.js";
import { pinIsDigits, sameOrigin } from "./pin.js";

const ID = /^[A-Za-z0-9_-]{16,64}$/;

const MONEY: Record<Money, string> = { real: "Real money", practice: "Practice, no real money", demo: "Demo, no real money" };
const pill = (money: Money) => `<p class="note">${MONEY[money]}</p>`;

const count = (n: number) => n.toLocaleString("en-US");
const shares = (n: number) => (n === 1 ? "1 share" : `${count(n)} shares`);
const twd = (n: number) => `${count(n)} TWD`;

interface Shown {
  title: string;
  big: string;
  /** One line under it */
  line: string;
  /** The two answers */
  yes: string;
  no: string;
  /** "To buy 3,000 shares of … for 108,000 TWD." */
  purpose: string;
  /** After "no" */
  kept: string;
}

/** What sets an order apart from a plain one at a limit price, in words. */
function unusual({ trade, buySell, apCode, bsFlag }: { trade: string; buySell: string; apCode: string; bsFlag: string }): string[] {
  const buy = buySell === "B";
  const notes: string[] = [];
  if (trade === TRADES.margin) notes.push(buy ? "Paid with money you borrow (融資)." : "Sells shares bought with borrowed money (融資).");
  if (trade === TRADES.short) notes.push(buy ? "Gives back shares you borrowed (融券)." : "Sells shares you borrow and must buy back (融券).");
  if (trade === TRADES.day_trade_sell) notes.push("You must buy them back today (當沖).");
  if (apCode === SESSIONS.after_hours) notes.push("After hours, at the day's closing price (盤後定價).");
  if (apCode === SESSIONS.after_hours_odd) notes.push("After hours, as an odd lot (盤後零股).");
  if (apCode === SESSIONS.emerging) notes.push("On the emerging board, which has no daily price limits (興櫃).");
  if (bsFlag === "I") notes.push("What doesn't trade at once is cancelled (IOC).");
  if (bsFlag === "F") notes.push("All of it at once, or nothing (FOK).");
  return notes;
}

function shown(ticket: Ticket): Shown {
  const { stockNo, buySell } = ticket.kind === "place" ? ticket.order : ticket.ref;
  const buy = buySell === "B";
  const named: StockName | undefined = "stock" in ticket ? ticket.stock : undefined;
  const stock = named?.nameEn || named?.name || `stock ${stockNo}`;
  // Which stock it is beyond doubt: its number, and its name on the exchange
  const number = `stock ${stockNo}${named?.nameEn && named.name ? ` ${named.name}` : ""}`;
  switch (ticket.kind) {
    case "place": {
      const { request, amountTwd, atMost } = ticket;
      const verb = buy ? "Buy" : "Sell";
      const what = `${shares(request.shares)} of ${stock}`;
      const bound = atMost ? `At the day's closing price, at most ${atMost.price.toFixed(2)}` : `${buy ? "At most" : "At least"} ${request.price?.toFixed(2)}`;
      const total = `${atMost ? "at most " : ""}${twd(amountTwd)}`;
      return {
        title: `${verb} ${what}?`,
        big: total.replace(/^a/, "A"),
        line: `${bound} each, ${number}.`,
        yes: verb,
        no: buy ? "Don't buy" : "Don't sell",
        purpose: `To ${verb.toLowerCase()} ${what} for ${total}.`,
        kept: buy ? "OK, this wasn't bought." : "OK, this wasn't sold.",
      };
    }
    case "change_price": {
      const [price, now] = [ticket.price.toFixed(2), Number(ticket.ref.odPrice).toFixed(2)];
      const what = `${shares(ticket.openShares)} of ${stock}`;
      return {
        title: `Change the price to ${price}?`,
        big: twd(notional({ shares: ticket.openShares, price: ticket.price })),
        line: `To ${buy ? "buy" : "sell"} ${what}. The price is ${now} now, ${number}.`,
        yes: "Change it",
        no: `Keep ${now}`,
        purpose: `To change the price from ${now} to ${price}, for ${what}.`,
        kept: `OK, the price stays ${now}.`,
      };
    }
    case "cancel": {
      const all = ticket.shares === ticket.openShares;
      const at = ticket.ref.priceFlag === "0" && ticket.ref.apCode !== SESSIONS.after_hours ? ` at ${Number(ticket.ref.odPrice).toFixed(2)} each` : "";
      return {
        title: all ? "Cancel your order?" : "Cancel part of your order?",
        big: all ? shares(ticket.openShares) : `${count(ticket.shares)} of ${shares(ticket.openShares)}`,
        line: `They're waiting to be ${buy ? "bought" : "sold"}${at}, ${number}.`,
        yes: all ? "Cancel the order" : "Cancel that part",
        no: "Keep it",
        purpose: `To cancel ${all ? "" : `${count(ticket.shares)} of `}${shares(ticket.openShares)} in your order to ${buy ? "buy" : "sell"} ${stock}.`,
        kept: "OK, your order stays as it is.",
      };
    }
  }
}

/** Only for the person to know: if it can't be looked up, the page comes without it. */
const anotherLike = (env: Env, id: string, ticket: Ticket) => confirmedAlike(env, id, ticket).catch(() => undefined);

function warning(ticket: Ticket, another: Outcome["another"]): string {
  const notes = unusual(ticket.kind === "place" ? ticket.order : ticket.ref);
  if (another) notes.push(`You said yes to another one like it, which ${whatCame(another)}. Check your orders in the E.SUN app first.`);
  return notes.length ? `<p class="warn">${notes.map(escapeHtml).join("<br>")}</p>` : "";
}

const address = (id: string) => `/approve/${escapeHtml(id)}`;

/** The first screen. Only the next one can send anything. */
async function orderPage(env: Env, id: string, ticket: Ticket, error?: string): Promise<Response> {
  const s = shown(ticket);
  const another = await anotherLike(env, id, ticket);
  const fees = ticket.kind === "place" ? " Fees and tax aren't counted." : "";
  return page({
    title: s.title,
    referrerPolicy: "same-origin",
    above: pill(ticket.money),
    ...(error && { error, status: 400 }),
    body: `<p class="big">${escapeHtml(s.big)}</p><p>${escapeHtml(s.line)}</p>${warning(ticket, another)}
<form method="post" action="${address(id)}"><div class="end"><button class="go" name="answer" value="yes">${escapeHtml(s.yes)}</button><button class="quiet" name="answer" value="no">${escapeHtml(s.no)}</button></div></form>
${ask("Details", `${escapeHtml(ticket.description)}.${another ? ` The other one: ${escapeHtml(another.description)}.` : ""}${fees} The market may have moved since your assistant asked. What's sent can't be taken back on this page.`)}`,
  });
}

/** Only for the eyes: a second press is held back in the vault, which takes a ticket once. */
const SENDS = takesLong("Sending…", "Still waiting for E.SUN. Keep this page open.");

/** What the person types to send an order. */
interface Secret {
  title: string;
  /** Of its field in the form */
  name: string;
  field: (wrong: boolean) => string;
  more: string;
}

function secretOf(env: Env): Secret {
  if (!asksForCertificate(env)) return { title: "Enter your PIN", name: "pin", field: (wrong) => pinField({ digits: pinIsDigits(env), wrong }), more: "" };
  const name = "certificate-password";
  return {
    title: "Your certificate's password",
    name,
    field: (wrong) => whose("E.SUN certificate") + field({ name, label: "Password", type: "password", autocomplete: "current-password", wrong }),
    more: ask("Why not my PIN?", "Without this password, the files on this computer can't send an order. It's used for this one order and isn't kept. Type it only on this page."),
  };
}

async function secretPage(env: Env, id: string, ticket: Ticket, error?: string): Promise<Response> {
  const s = shown(ticket);
  const another = await anotherLike(env, id, ticket);
  const secret = secretOf(env);
  return page({
    title: secret.title,
    referrerPolicy: "same-origin",
    above: pill(ticket.money),
    ...(error && { error, status: 400 }),
    body: `<p>${escapeHtml(s.purpose)}</p>${warning(ticket, another)}
<form method="post" action="${address(id)}"><div class="fields">${secret.field(!!error)}</div>
<div class="end"><button class="go"${SENDS}>${escapeHtml(s.yes)}</button><a class="quiet" href="${address(id)}">Go back</a>${secret.more}</div></form>`,
  });
}

/** What became of the order. `already`: this page's visit didn't decide it. */
function outcomePage(outcome: Outcome, o: { already?: boolean; ticket?: Ticket } = {}): Response {
  const details = ask("Details", escapeHtml(outcome.message));
  const above = o.ticket && o.ticket.money !== "real" ? pill(o.ticket.money) : "";
  switch (outcome.status) {
    case "sent":
      return page({ title: o.already ? "Already sent to E.SUN" : "Sent to E.SUN", above: `${above}${TICK}`, body: `<p>Ask your assistant if it went through.</p>${details}` });
    case "declined":
      if (outcome.another) {
        return page({ title: "OK, this one wasn't sent.", above, body: `<p class="warn">You said yes to another one like it, which ${whatCame(outcome.another)}. Check your orders in the E.SUN app.</p>${details}` });
      }
      return page({ title: o.ticket ? shown(o.ticket).kept : "OK, this wasn't sent.", body: `<p>It wasn't sent to E.SUN. You can close this page.</p>` });
    case "unconfirmed":
      return page({ title: "We don't know if it was sent", above, body: `<p class="warn">Check your orders in the E.SUN app before you try again.</p>${details}` });
    default:
      return page({
        title: outcome.status === "failed" ? "It wasn't accepted" : "It wasn't sent",
        above,
        body: `<p>${escapeHtml(outcome.message)}</p>${outcome.limit ? `<div class="end"><a class="quiet" href="/setup?at=orders">${outcome.limit === "orders_off" ? "Turn orders on" : "Change your limits"}</a></div>` : ""}`,
      });
  }
}

const UNKNOWN: Outcome = { status: "unconfirmed", message: "Its sending started, and E.SUN's answer isn't here. It may still come: open this page again in a moment." };

/** The page for an order that no longer waits for an answer. */
async function handled(env: Env, id: string, ticket?: Ticket): Promise<Response> {
  const t = await ticketOutcome(env, id);
  if (t.state === "done" && t.outcome) return outcomePage(t.outcome, { already: true, ...(ticket && { ticket }) });
  if (t.state === "running") return outcomePage(UNKNOWN, ticket && { ticket });
  return page({
    title: t.state === "expired" ? "This order has expired" : "This order isn't here any more",
    body: `<p>${t.state === "expired" ? "It wasn't sent." : "Nothing more will be sent."} Ask your assistant to prepare it again.</p>`,
    status: 404,
  });
}

const POLLS = 20;

/** The answer to a double press: the first one's, once E.SUN has given it. */
async function firstAnswer(env: Env, id: string): Promise<Outcome | undefined> {
  for (let i = 0; ; i++) {
    const t = await ticketOutcome(env, id);
    if (t.state !== "running" || i === POLLS) return t.outcome;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** What came of this press. It may have met another one that was already sending the order. */
async function decided(env: Env, id: string, ticket: Ticket, outcome: Outcome): Promise<Response> {
  if (outcome.status !== "unconfirmed") return outcomePage(outcome, { ticket });
  const first = await firstAnswer(env, id).catch(() => undefined);
  return outcomePage(first ?? outcome, { already: true, ticket });
}

export async function handleApprove(request: Request, env: Env, ctx?: Pick<ExecutionContext, "waitUntil">): Promise<Response> {
  const id = new URL(request.url).pathname.slice("/approve/".length);
  if (!ID.test(id)) return handled(env, "");
  const t = await describeTicket(env, id);
  if (t?.state !== "pending") {
    if (request.method === "POST") await firstAnswer(env, id);
    return handled(env, id, t?.ticket);
  }
  const { ticket } = t;
  if (request.method !== "POST") return orderPage(env, id, ticket);
  if (!sameOrigin(request)) return orderPage(env, id, ticket, "That didn't come from this page. Try again here.");
  let data: FormData;
  try {
    data = await request.formData();
  } catch {
    return orderPage(env, id, ticket, "Something went wrong. Try again.");
  }
  if (data.get("answer") === "yes") return secretPage(env, id, ticket);
  if (data.get("answer") === "no") return decided(env, id, ticket, await decline(env, id));
  const sending = approve(env, request, id, String(data.get(secretOf(env).name) ?? ""));
  // A second press drops the first request, which may be sending the order
  ctx?.waitUntil(sending.catch(() => undefined));
  const answer = await sending;
  if ("refused" in answer) return secretPage(env, id, ticket, answer.refused);
  return decided(env, id, ticket, answer.outcome);
}
