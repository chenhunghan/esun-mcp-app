/**
 * `/setup`: the owner's page, behind the PIN. Upload the E.SUN key
 * (config.ini, the .p12 certificate, passwords), choose the order limits and
 * how orders are confirmed, test the connection, remove the key.
 *
 * After the PIN, a sealed session cookie (HttpOnly, SameSite=Strict,
 * Path=/setup, 15 minutes) stands in for it; every post must also come from
 * this page (Origin).
 */
import { asksForCertificate, clientFor, demoMode } from "./backend.js";
import { KeyFileError, maskAccount, readKeyFile, saveCredentials } from "./credentials.js";
import { Sealer } from "./crypto.js";
import { encryptionKey, vaultOf, type Env } from "./env.js";
import { decodePkcs12, Pkcs12Error, type DecodedCertificate } from "./esun/pkcs12.js";
import { toBase64 } from "./esun/sign.js";
import { escapeHtml, page } from "./html.js";
import { checkPin, pinConfigured, PIN_MIN_LENGTH, sameOrigin } from "./pin.js";
import { SessionClient } from "./session.js";
import type { CredentialInfo, OrderSettings } from "./vault.js";

/** Demo mode on the owner's own computer has another: browsers would send both servers there the same one */
const cookieName = (env: Env) => (env.OWN_COMPUTER && demoMode(env) ? "esun_setup_demo" : "esun_setup");
const SESSION_MS = 15 * 60_000;
const MAX_INI_BYTES = 16 * 1024;
const MAX_P12_BYTES = 64 * 1024;

export const LIMIT_BOUNDS = {
  dailyLimitTwd: { min: 0, max: 10_000_000 },
  perOrderLimitTwd: { min: 0, max: 10_000_000 },
  actionsPerHour: { min: 1, max: 60 },
} as const;

function sealer(env: Env) {
  return new Sealer(() => encryptionKey(env));
}

function cookieOf(request: Request, env: Env): string | null {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === cookieName(env)) return v.join("=");
  }
  return null;
}

async function hasSession(request: Request, env: Env): Promise<boolean> {
  const c = cookieOf(request, env);
  if (!c) return false;
  try {
    const s = await sealer(env).open<{ until: number }>("setup-session", c);
    return s.until > Date.now();
  } catch {
    return false;
  }
}

/** Not Secure on http://127.0.0.1: Safari would drop it */
function cookie(env: Env, value: string, maxAgeSeconds: number): string {
  return `${cookieName(env)}=${value}; HttpOnly; ${env.OWN_COMPUTER ? "" : "Secure; "}SameSite=Strict; Path=/setup; Max-Age=${maxAgeSeconds}`;
}

async function sessionCookie(env: Env): Promise<string> {
  return cookie(env, await sealer(env).seal("setup-session", { until: Date.now() + SESSION_MS }), SESSION_MS / 1000);
}

function pinPage(error?: string): Response {
  return page({
    title: "Setup",
    referrerPolicy: "same-origin",
    status: error ? 400 : 200,
    body: `<h1>Setup</h1><p>Enter your PIN to manage the E.SUN key and order limits.</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/setup"><input type="hidden" name="action" value="pin">
<label for="pin">Your PIN</label><input id="pin" name="pin" type="password" autocomplete="current-password" required autofocus>
<button type="submit">Continue</button></form>`,
  });
}

/** What becomes of the uploaded files and passwords */
const KEPT = {
  text: "The server keeps the key and the certificate's signing key sealed, and sends them only to E.SUN; the certificate password isn't kept.",
  certPassword: `<label for="certPassword">Certificate password <span class="muted">(leave empty if it's the login password)</span></label><input id="certPassword" name="certPassword" type="password" autocomplete="off">`,
};
const KEPT_ON_OWN_COMPUTER = {
  text: "The key stays on this computer and is used only with E.SUN. The part that signs orders is locked with the certificate's password. That password isn't kept: you type it to approve each order.",
  certPassword: `<label for="certPassword">Certificate password <span class="muted">(not the same as the login password, which is kept here; a long one is safer)</span></label><input id="certPassword" name="certPassword" type="password" autocomplete="current-password" required>`,
};

function keySection(info: CredentialInfo | undefined, env: Env): string {
  const kept = env.OWN_COMPUTER ? KEPT_ON_OWN_COMPUTER : KEPT;
  const current = info
    ? `<div class="box">Account <code>${escapeHtml(maskAccount(info.account))}</code> · <strong>${info.environment === "simulation" ? "simulation (practice) environment" : "production: real money"}</strong>${
        info.certExpires ? ` · certificate valid until ${escapeHtml(info.certExpires)}` : ""
      }<br><span class="muted">Saved ${escapeHtml(new Date(info.savedAt).toISOString().slice(0, 16).replace("T", " "))} UTC</span></div>
<div class="row"><form method="post" action="/setup"><input type="hidden" name="action" value="test"><button type="submit" class="secondary">Test connection</button></form>
<form method="post" action="/setup"><input type="hidden" name="action" value="forget"><button type="submit" class="secondary">Remove key</button></form></div>`
    : `<p>No E.SUN key yet.${demoMode(env) ? " This server is in demo mode (ESUN_DEMO=1): it shows made-up data and sends nothing to E.SUN." : ""}</p>`;
  return `<h2>E.SUN API key</h2>${current}
<details${info ? "" : " open"}><summary>${info ? "Replace the key" : "Add your key"}</summary>
<p class="muted">From E.SUN's API key page: the <code>config.ini</code> file and the certificate (<code>.p12</code>). ${kept.text}</p>
<form method="post" action="/setup" enctype="multipart/form-data"><input type="hidden" name="action" value="key">
<label for="ini">config.ini</label><input id="ini" name="ini" type="file" accept=".ini,.example,text/plain" required>
<label for="p12">Certificate (.p12)</label><input id="p12" name="p12" type="file" accept=".p12,.pfx,application/x-pkcs12" required>
<label for="password">E.SUN login password</label><input id="password" name="password" type="password" autocomplete="off" required>
${kept.certPassword}
<button type="submit">Save key</button></form></details>`;
}

function howToConfirm(s: OrderSettings): string {
  return `<label>How you confirm each order</label>
<label><input type="radio" name="confirm" value="page"${s.confirm === "page" ? " checked" : ""} style="width:auto"> On this server's approval page, with your PIN (recommended)</label>
<label><input type="radio" name="confirm" value="chat"${s.confirm === "chat" ? " checked" : ""} style="width:auto"> In the chat, when the app can ask (apps that can't still get the page)</label>
<p class="muted">An agent that runs on its own could answer a question in the chat itself. Choose the chat only for apps where you are the one answering.</p>`;
}

/** The risk is said here, where orders are turned on; on Cloudflare it doesn't exist. */
function onOwnComputer(env: Env): string {
  if (!asksForCertificate(env)) return `<p class="muted">You confirm each order on this server's approval page, with your PIN.</p>`;
  return `<p class="muted">You confirm each order on this server's approval page, with your certificate's password. Without it, the files saved on this computer can't send an order.</p>
<p class="muted">But a harmful program running as you could read your prices and holdings, change this server, or watch you type the password. Turn orders on only on a computer you trust.</p>`;
}

function settingsSection(s: OrderSettings, env: Env): string {
  const num = (name: keyof typeof LIMIT_BOUNDS, label: string) =>
    `<label for="${name}">${label}</label><input id="${name}" name="${name}" type="number" inputmode="numeric" min="${LIMIT_BOUNDS[name].min}" max="${LIMIT_BOUNDS[name].max}" step="1" value="${s[name]}" required>`;
  return `<h2>Orders</h2>
<form method="post" action="/setup"><input type="hidden" name="action" value="settings">
<label><input type="checkbox" name="orders" value="on"${s.orders === "on" ? " checked" : ""} style="width:auto"> Let connected apps prepare orders</label>
<p class="muted">Off by default. Orders are limit orders only, and each one waits for your confirmation.</p>
${num("dailyLimitTwd", "Daily limit (TWD, all buy and sell orders in a Taipei day)")}
${num("perOrderLimitTwd", "Largest single order (TWD)")}
${num("actionsPerHour", "Orders, changes and cancels per hour")}
${env.OWN_COMPUTER ? onOwnComputer(env) : howToConfirm(s)}
<button type="submit">Save order settings</button></form>`;
}

async function home(env: Env, notice?: { ok: boolean; text: string }, status = 200): Promise<Response> {
  const vault = vaultOf(env);
  const [creds, settings] = await Promise.all([vault.credentials(), vault.settings()]);
  return page({
    title: "Setup",
    referrerPolicy: "same-origin",
    status,
    body: `<h1>Setup</h1>${notice ? `<p class="${notice.ok ? "ok" : "error"}" role="status">${escapeHtml(notice.text)}</p>` : ""}
${keySection(creds?.info, env)}
${settingsSection(settings, env)}
<form method="post" action="/setup"><input type="hidden" name="action" value="logout"><button type="submit" class="secondary">Done</button></form>`,
  });
}

function bounded(v: string | File | null, { min, max }: { min: number; max: number }): number | null {
  if (typeof v !== "string" || !/^\d{1,9}$/.test(v.trim())) return null;
  const n = Number(v.trim());
  return n >= min && n <= max ? n : null;
}

export function readSettings(data: FormData): OrderSettings | string {
  const dailyLimitTwd = bounded(data.get("dailyLimitTwd"), LIMIT_BOUNDS.dailyLimitTwd);
  const perOrderLimitTwd = bounded(data.get("perOrderLimitTwd"), LIMIT_BOUNDS.perOrderLimitTwd);
  const actionsPerHour = bounded(data.get("actionsPerHour"), LIMIT_BOUNDS.actionsPerHour);
  if (dailyLimitTwd === null || perOrderLimitTwd === null) return "Limits must be whole TWD amounts up to 10,000,000.";
  if (actionsPerHour === null) return "Actions per hour must be between 1 and 60.";
  if (perOrderLimitTwd > dailyLimitTwd) return "The largest single order can't be more than the daily limit.";
  const confirm = data.get("confirm") === "chat" ? "chat" : "page";
  return { orders: data.get("orders") === "on" ? "on" : "off", dailyLimitTwd, perOrderLimitTwd, actionsPerHour, confirm };
}

/** Whether what the server keeps gives away the certificate's password: then the saved files alone could send orders. */
function alsoKept(certPassword: string, password: string, env: Env, key: ReturnType<typeof readKeyFile>, cert: DecodedCertificate): boolean {
  return (
    [password, env.OWNER_PIN, key.account, key.apiKey, key.apiSecret].includes(certPassword) ||
    // It starts with the owner's ID number
    cert.subjectCN.toLowerCase().includes(certPassword.toLowerCase())
  );
}

async function saveKey(env: Env, data: FormData): Promise<{ ok: boolean; text: string }> {
  const ini = data.get("ini");
  const p12 = data.get("p12");
  const password = String(data.get("password") ?? "");
  const certPassword = String(data.get("certPassword") ?? "") || (env.OWN_COMPUTER ? "" : password);
  if (!(ini instanceof File) || !(p12 instanceof File)) return { ok: false, text: "Choose both files: config.ini and the .p12 certificate." };
  if (ini.size === 0 || ini.size > MAX_INI_BYTES) return { ok: false, text: "That config.ini doesn't look right (empty or too large)." };
  if (p12.size === 0 || p12.size > MAX_P12_BYTES) return { ok: false, text: "That certificate doesn't look right (empty or too large)." };
  if (!password) return { ok: false, text: "Enter your E.SUN login password." };
  if (!certPassword) return { ok: false, text: "Enter the certificate's password." };
  let key;
  try {
    key = readKeyFile(await ini.text());
  } catch (err) {
    return { ok: false, text: err instanceof KeyFileError ? err.message : "config.ini couldn't be read." };
  }
  let cert;
  try {
    cert = await decodePkcs12(new Uint8Array(await p12.arrayBuffer()), certPassword);
  } catch (err) {
    if (err instanceof Pkcs12Error && err.reason === "password") return { ok: false, text: "The certificate password isn't right." };
    if (err instanceof Pkcs12Error && err.reason === "unsupported") return { ok: false, text: "This certificate file uses an encryption this server can't read." };
    return { ok: false, text: "That certificate file couldn't be read. Upload the .p12 from E.SUN." };
  }
  if (cert.notAfter < Date.now()) return { ok: false, text: `This certificate expired on ${new Date(cert.notAfter).toISOString().slice(0, 10)}. Renew it with E.SUN first.` };
  if (env.OWN_COMPUTER && alsoKept(certPassword, password, env, key, cert)) {
    return {
      ok: false,
      text: "Nothing was saved. The certificate's password is the same as your login password, PIN, account or ID number. Those are kept on this computer, so its files alone could send orders. Get the certificate from E.SUN again with a password you use nowhere else.",
    };
  }
  const signingKey = env.OWN_COMPUTER ? { lockedKey: await env.OWN_COMPUTER.lockKey(cert.pkcs8, certPassword) } : { keyPkcs8: toBase64(cert.pkcs8) };
  await saveCredentials(
    env,
    { ...key, password, ...signingKey, certificate: toBase64(cert.certificate), certificateCN: cert.subjectCN },
    new Date(cert.notAfter).toISOString().slice(0, 10),
  );
  if (demoMode(env)) return { ok: true, text: "Key saved. Demo mode is on, so nothing was sent to E.SUN." };
  const failed = await new SessionClient(env).reconfigure().catch((e: unknown) => (e instanceof Error ? e.message : "unknown error"));
  return failed
    ? { ok: false, text: `Key saved, but E.SUN refused the login: ${failed}. Check the passwords, and that the key's IP allowlist admits this server.` }
    : { ok: true, text: `Key saved and logged in to E.SUN (${key.environment}).` };
}

async function testConnection(env: Env): Promise<{ ok: boolean; text: string }> {
  try {
    const m = await clientFor(env).marketStatus();
    return { ok: true, text: `Connected. E.SUN answered: ${m.isTradingDay ? "today is a trading day" : `next trading day ${m.nextTradingDay}`}.` };
  } catch (err) {
    return { ok: false, text: `E.SUN didn't answer: ${err instanceof Error ? err.message : "unknown error"}` };
  }
}

export async function handleSetup(request: Request, env: Env): Promise<Response> {
  if (!pinConfigured(env)) {
    return page({ title: "Setup", status: 503, body: `<h1>Setup</h1><p class="error">This server has no PIN yet. Set OWNER_PIN (at least ${PIN_MIN_LENGTH} characters) in Cloudflare and deploy again.</p>` });
  }
  if (request.method === "GET") return (await hasSession(request, env)) ? home(env) : pinPage();
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  if (!sameOrigin(request)) return pinPage("This form must be sent from this server's own page.");
  let data: FormData;
  try {
    data = await request.formData();
  } catch {
    return pinPage("This form couldn't be read.");
  }
  const action = String(data.get("action") ?? "");
  if (action === "pin") {
    const pin = await checkPin(env, request, String(data.get("pin") ?? ""));
    if (!pin.ok) return pinPage(pin.message);
    const res = await home(env);
    res.headers.append("Set-Cookie", await sessionCookie(env));
    return res;
  }
  if (!(await hasSession(request, env))) return pinPage("Your setup session ended (15 minutes). Enter your PIN again.");
  switch (action) {
    case "key":
      return saveKey(env, data).then((n) => home(env, n, n.ok ? 200 : 400));
    case "settings": {
      const s = readSettings(data);
      if (typeof s === "string") return home(env, { ok: false, text: s }, 400);
      await vaultOf(env).saveSettings(s);
      return home(env, { ok: true, text: s.orders === "on" ? "Saved. Apps can now prepare orders within these limits." : "Saved. Orders are off." });
    }
    case "test":
      return home(env, await testConnection(env));
    case "forget":
      await vaultOf(env).clearCredentials();
      if (!demoMode(env)) await new SessionClient(env).forget().catch(() => undefined);
      return home(env, { ok: true, text: "Key removed from this server. Orders waiting for confirmation were cancelled." });
    case "logout": {
      const res = page({ title: "Setup", body: `<h1>Done</h1><p>You're signed out of setup.</p><p><a href="/">Back</a></p>` });
      res.headers.append("Set-Cookie", cookie(env, "", 0));
      return res;
    }
    default:
      return home(env, { ok: false, text: "Unknown action." }, 400);
  }
}
