/** The page where the owner chooses the PIN; on Cloudflare it's the OWNER_PIN entered when deploying. */
import type { Env } from "../env.js";
import { ask, escapeHtml, field, page, whose } from "../html.js";
import { PIN_MIN_LENGTH, sameOrigin } from "../pin.js";
import { openSettings } from "../setup.js";

/** The field that tells this form from the others on /setup */
const PIN = "new-pin";

export async function isPinForm(request: Request): Promise<boolean> {
  return request.method === "POST" && !!(await request.clone().formData().catch(() => null))?.has(PIN);
}

/** `save` answers false when there's a PIN already: another window, an earlier press or someone else chose it. */
export async function choosePinPage(request: Request, env: Env, save: (pin: string) => Promise<boolean>): Promise<Response> {
  if (request.method !== "POST") return form();
  if (!sameOrigin(request)) return form("That didn't come from this page. Try again here.");
  const data = await request.formData().catch(() => null);
  const pin = String(data?.get(PIN) ?? "");
  if (pin.length < PIN_MIN_LENGTH) return form(`That's too short. Use at least ${PIN_MIN_LENGTH} characters.`);
  if (pin !== data?.get("again")) return form("Those two weren't the same. Try again.");
  // Whoever chose it isn't asked for it again right away
  return (await save(pin)) ? openSettings(env, new URL(request.url).search) : taken(env);
}

function taken(env: Env): Response {
  return page({
    title: "There's a PIN already",
    status: 409,
    body: `<p>What you typed now wasn't saved. Use the PIN you chose before.</p>
<div class="end"><a class="go" href="/setup">Next</a>${ask(
      "I didn't choose one",
      `Then someone else on this computer did. Run <b>${escapeHtml(env.OWN_COMPUTER?.reset ?? "")}</b> in a terminal. It deletes everything this server keeps, and you start over.`,
    )}</div>`,
  });
}

function form(error?: string): Response {
  const pin = (name: string, label: string, wrong = false) => field({ name, label, type: "password", autocomplete: "new-password", wrong, attributes: `minlength="${PIN_MIN_LENGTH}"` });
  return page({
    title: "Choose a PIN",
    // The Origin check needs it: with the default, browsers send "null"
    referrerPolicy: "same-origin",
    ...(error && { error, status: 400 }),
    body: `<p>You need it to change anything here later. At least ${PIN_MIN_LENGTH} characters, and none of your E.SUN passwords.</p>
<form method="post">${whose("PIN for E.SUN")}<div class="fields">${pin(PIN, "New PIN", error !== undefined)}${pin("again", "The same PIN again")}</div>
<div class="end"><button class="go">Next</button></div></form>`,
  });
}
