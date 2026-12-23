/**
 * The approval page for one prepared order (/approve/<ticket>): the order in
 * words, the owner's PIN (or certificate password, ./approval.ts), one
 * button. Sends it at most once.
 */
import { approve } from "./approval.js";
import { asksForCertificate } from "./backend.js";
import type { Env } from "./env.js";
import { escapeHtml, page } from "./html.js";
import { describeTicket, ticketOutcome } from "./orders.js";
import { sameOrigin } from "./pin.js";

const ID = /^[A-Za-z0-9_-]{16,64}$/;

function gone(): Response {
  return page({
    title: "Order expired",
    body: `<h1>Nothing to approve</h1><p>This order was already handled, it expired (10 minutes), or the E.SUN key was changed. Nothing more will be sent. Ask your assistant to prepare it again if you still want it.</p>`,
    status: 404,
  });
}

const PIN_FIELD = `<label for="pin">Your PIN</label>
<input id="pin" name="pin" type="password" autocomplete="current-password" required autofocus>`;

const CERTIFICATE_FIELD = `<label for="certificate-password">Your certificate's password</label>
<input id="certificate-password" name="certificate-password" type="password" autocomplete="current-password" required autofocus>
<p class="muted">It opens the key that signs orders, for this one order. This server doesn't keep it. Type it only on this page.</p>`;

function approval(env: Env, id: string, description: string, error?: string): Response {
  return page({
    title: "Approve order",
    referrerPolicy: "same-origin",
    status: error ? 400 : 200,
    body: `<h1>Approve this order?</h1>
<div class="box"><strong>${escapeHtml(description)}</strong></div>
<p class="muted">Sending it to E.SUN can't be undone from here. Prices may have moved since your assistant prepared it.</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/approve/${escapeHtml(id)}">
${asksForCertificate(env) ? CERTIFICATE_FIELD : PIN_FIELD}
<button type="submit">Send to E.SUN</button>
</form>`,
  });
}

export async function handleApprove(request: Request, env: Env): Promise<Response> {
  const id = new URL(request.url).pathname.slice("/approve/".length);
  if (!ID.test(id)) return gone();
  const ticket = await describeTicket(env, id);
  if (!ticket) return gone();
  if (ticket.state !== "pending") {
    const t = await ticketOutcome(env, id);
    return page({
      title: "Already handled",
      body: `<h1>Already handled</h1><p>${escapeHtml(t.outcome?.message ?? "This order is being sent or was already sent.")}</p>`,
    });
  }
  const again = (error?: string) => approval(env, id, ticket.description, error);
  if (request.method !== "POST") return again();
  if (!sameOrigin(request)) return again("This form must be sent from this page.");
  let data: FormData;
  try {
    data = await request.formData();
  } catch {
    return again("This form couldn't be read.");
  }
  const approved = await approve(env, request, id, String(data.get(asksForCertificate(env) ? "certificate-password" : "pin") ?? ""));
  if ("refused" in approved) return again(approved.refused);
  const { outcome } = approved;
  const title = outcome.status === "sent" ? "Sent" : outcome.status === "unconfirmed" ? "Not confirmed" : "Not sent";
  return page({
    title,
    body: `<h1>${title}</h1><p${outcome.status === "sent" ? ' class="ok"' : outcome.status === "refused" ? "" : ' class="error"'}>${escapeHtml(outcome.message)}</p><p class="muted">You can close this page and go back to your assistant.</p>`,
  });
}
