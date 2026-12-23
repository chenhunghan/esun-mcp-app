/** The page where the owner chooses the PIN; on Cloudflare it's the OWNER_PIN entered when deploying. */
import { page } from "../html.js";
import { PIN_MIN_LENGTH, sameOrigin } from "../pin.js";

/** The field that tells this form from the others on /setup */
const PIN = "new-pin";

export async function isPinForm(request: Request): Promise<boolean> {
  return request.method === "POST" && !!(await request.clone().formData().catch(() => null))?.has(PIN);
}

/** `save` answers false when there's a PIN already: another tab or an earlier click chose it. */
export async function choosePinPage(request: Request, save: (pin: string) => Promise<boolean>): Promise<Response> {
  if (request.method !== "POST") return form();
  if (!sameOrigin(request)) return form("This form must be sent from this page.");
  const data = await request.formData().catch(() => null);
  const pin = String(data?.get(PIN) ?? "");
  if (pin.length < PIN_MIN_LENGTH) return form(`Choose at least ${PIN_MIN_LENGTH} characters.`);
  if (pin !== data?.get("again")) return form("The two PINs differ.");
  if (await save(pin)) return new Response(null, { status: 303, headers: { Location: "/setup" } });
  return page({
    title: "You already have a PIN",
    status: 409,
    body: `<h1>You already have a PIN</h1><p>It was chosen with an earlier click or in another tab. That one counts. What you typed now wasn't saved.</p><p><a href="/setup">Go to Setup</a></p>`,
  });
}

function form(error?: string): Response {
  return page({
    title: "Choose a PIN",
    // The Origin check needs it: with the default, browsers send "null"
    referrerPolicy: "same-origin",
    status: error ? 400 : 200,
    body: `<h1>Choose a PIN</h1><p>esun-mcp-app runs on this computer and keeps your E.SUN key here. It asks for this PIN before anyone opens Setup. Use at least ${PIN_MIN_LENGTH} characters, and none of your E.SUN passwords.</p>
${error ? `<p class="error" role="alert">${error}</p>` : ""}
<form method="post" action="/setup"><label for="${PIN}">New PIN</label><input id="${PIN}" name="${PIN}" type="password" autocomplete="new-password" minlength="${PIN_MIN_LENGTH}" required autofocus>
<label for="again">The same PIN again</label><input id="again" name="again" type="password" autocomplete="new-password" minlength="${PIN_MIN_LENGTH}" required>
<button type="submit">Save and continue</button></form>`,
  });
}
