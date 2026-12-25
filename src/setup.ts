/**
 * `/setup`: the owner's pages, behind the PIN, one question each: the E.SUN
 * login, the order limits and how orders are confirmed, the connected apps.
 *
 * After the PIN a visit stands in for it; every post must also come from these
 * pages (Origin). The files and the E.SUN password wait sealed in the vault
 * between the steps, for 15 minutes at most; the certificate's password is used
 * once and never kept. On the owner's own computer the certificate comes
 * together with it, so that isn't kept either.
 */
import { confirmIn } from "./approval.js";
import { asksForCertificate, demoMode } from "./backend.js";
import { maskAccount, openCredentials, readAccount, readDownloadedKey, saveCredentials, type KeyFile } from "./credentials.js";
import { randomId, Sealer, UnsealError } from "./crypto.js";
import { encryptionKey, vaultOf, type Env } from "./env.js";
import { LOGIN_UNREADABLE } from "./esun/client.js";
import { decodePkcs12, Pkcs12Error, type DecodedCertificate } from "./esun/pkcs12.js";
import { fromBase64, toBase64 } from "./esun/sign.js";
import { ask, escapeHtml, field, page, pick, pinField, takesLong, TICK, whose, type PageOptions } from "./html.js";
import { notReady } from "./landing.js";
import { checkPin, limitedTry, pinIsDigits, sameOrigin } from "./pin.js";
import { SessionClient, type LoginFailure } from "./session.js";
import { currentVisit, endedVisit, startVisit, VISIT_MS, type Visit } from "./setup-visit.js";
import type { Deployed } from "./site.js";
import type { CredentialInfo, OrderSettings, SetupParts } from "./vault.js";

const MAX_KEY_BYTES = 16 * 1024;
const MAX_CERTIFICATE_BYTES = 64 * 1024;
/** Where E.SUN hands out keys and certificates */
const KEY_SITE = "https://esuntradingapi.esunsec.com.tw/keys/";

export const LIMIT_BOUNDS = {
  dailyLimitTwd: { min: 0, max: 10_000_000 },
  perOrderLimitTwd: { min: 0, max: 10_000_000 },
  actionsPerHour: { min: 1, max: 60 },
} as const;

const twd = (n: number) => `${n.toLocaleString("en-US")} TWD`;

/** The questions that take one number, and the answers offered. */
const LIMITS = {
  day: { setting: "dailyLimitTwd", title: "How much in one day, at most?", unit: "TWD", offered: [20_000, 100_000, 500_000], shown: twd },
  order: { setting: "perOrderLimitTwd", title: "How much in one order, at most?", unit: "TWD", offered: [20_000, 50_000, 100_000, 500_000], shown: twd },
  hour: { setting: "actionsPerHour", title: "How many orders and changes in one hour?", unit: "How many", offered: [5, 10, 30], shown: String },
} as const;
type Limit = keyof typeof LIMITS;

function sealer(env: Env) {
  return new Sealer(() => encryptionKey(env));
}

function show(o: PageOptions): Response {
  return page({ referrerPolicy: "same-origin", ...o, ...(o.error && { status: 400 }) });
}

const goTo = (at: string, cookie?: string) =>
  new Response(null, { status: 303, headers: { Location: at ? `/setup?at=${at}` : "/setup", "Cache-Control": "no-store", ...(cookie && { "Set-Cookie": cookie }) } });

const endVisit = (env: Env, res: Response) => {
  res.headers.append("Set-Cookie", endedVisit(env));
  return res;
};

/** Lets in the app whose connection brought the owner here, if one did. */
type Connect = (() => Promise<Response>) | undefined;

const WITH_FILE = ` enctype="multipart/form-data"`;
/** A form for one action. `at` is the page to come back to when the visit has ended. */
const form = (action: string, at: string, inside: string, attributes = "") =>
  `<form method="post" action="/setup?at=${at}"${attributes}><input type="hidden" name="action" value="${action}">${inside}</form>`;
const end = (button: string, quiet = "", busy = "") => `<div class="end"><button class="go"${busy}>${button}</button>${quiet}</div>`;
/** For the buttons that wait for E.SUN's login */
const LOGS_IN = takesLong("Logging in…", "Still logging in. Keep this page open.");
const link = (text: string, at: string) => `<a class="quiet" href="/setup${at && `?at=${at}`}">${text}</a>`;
const CLOSE = form("finish", "", end("Close settings"));

function moneyNote(environment: CredentialInfo["environment"]): string {
  return `<p class="note">${environment === "simulation" ? "Practice, no real money" : "Real money"}</p>`;
}

function pinPage(env: Env, search: string, error?: string): Response {
  return show({
    title: "Enter your PIN",
    ...(error && { error }),
    body: `<p>It opens the settings.</p>
<form method="post" action="/setup${escapeHtml(search)}"><input type="hidden" name="action" value="pin">
<div class="fields">${pinField({ digits: pinIsDigits(env), wrong: !!error })}</div>${end(
      "Next",
      ask(
        "Forgot your PIN?",
        env.OWN_COMPUTER
          ? `Run <b>${escapeHtml(env.OWN_COMPUTER.reset)}</b> in a terminal. It deletes your PIN, your E.SUN login and your settings from this computer, and you start over.`
          : "Choose a new one in Cloudflare: open your server there, then Settings, then Variables and Secrets, and change OWNER_PIN. Your E.SUN login and your assistants stay.",
      ),
    )}</form>`,
  });
}

// The E.SUN login, a step at a time

interface Steps {
  id: string;
  /** What it was all opened from */
  parts: SetupParts;
  key: KeyFile;
  /** The file has no account number, so it's asked for with the password */
  asksAccount: boolean;
  password?: string;
  /** The .p12, base64 */
  certificate?: string;
}

/** What the steps have so far; "used" when the last one is through already, null when there are none. */
async function stepsOf(env: Env, id: string | null): Promise<Steps | "used" | null> {
  const parts = id && (await vaultOf(env).setupParts(id));
  if (!parts || parts === "used") return parts || null;
  const open = <T>(name: string, sealed: string) => sealer(env).open<T>(`setup:${name}:${id}`, sealed);
  const login = parts.password ? await open<{ account: string; password: string }>("password", parts.password) : null;
  const key = await open<KeyFile>("key", parts.key!);
  return {
    id: id!,
    parts,
    key: { ...key, account: key.account || login?.account || "" },
    asksAccount: !key.account,
    ...(login && { password: login.password }),
    ...(parts.certificate && { certificate: await open<string>("certificate", parts.certificate) }),
  };
}

async function keep(env: Env, id: string, part: "key" | "password" | "certificate", value: unknown): Promise<boolean> {
  return (await vaultOf(env).keepSetupPart(id, part, await sealer(env).seal(`setup:${part}:${id}`, value), VISIT_MS)) !== null;
}

const CANCEL = form("cancel", "", `<button class="quiet">Cancel</button>`, " data-anytime");

/**
 * The id of the steps that start with this answer on that page. The same answer
 * again, as on a double press, is the same steps; another one is others, so
 * nothing typed for the first is taken for it.
 */
async function newSteps(env: Env, page: string, answer: KeyFile): Promise<string> {
  return (await sealer(env).sign(JSON.stringify(["steps", page, answer]))).split(".")[1]!;
}

/** Where a step is. It names the steps, so that no window goes on with those of another. */
const stepAt = (s: { id: string }, step: string) => `${step}&steps=${s.id}`;
const idField = (id: string) => `<input type="hidden" name="steps" value="${id}">`;

function keyPage(error?: string): Response {
  return show({
    title: "Choose your key file",
    ...(error && { error }),
    // A new id each time: what follows belongs to this file and no other
    body: `<p>You downloaded it from E.SUN. Its name starts with "config".</p>${form(
      "key",
      "key",
      `<input type="hidden" name="page" value="${randomId()}"><div class="fields">${field({ name: "ini", label: "Key file", type: "file", autocomplete: "off", wrong: !!error, attributes: `accept=".ini,.example,text/plain"` })}</div>${end("Next", link("I don't have it yet", "files"))}`,
      WITH_FILE,
    )}`,
  });
}

const HOME_ADDRESS = ask(
  "What's my address?",
  `Search the web for "what is my IP address" on this computer, with any VPN off. It changes now and then: when E.SUN doesn't let you in any more, add the new one.`,
);

function filesPage(env: Env): Response {
  const [address, why] = env.OWN_COMPUTER
    ? ["your internet address", HOME_ADDRESS]
    : ["<b>0.0.0.0/0</b>", ask("Why 0.0.0.0/0?", "It lets your server in: it has no fixed address of its own. Your key and passwords are still needed.")];
  return show({
    title: "Get two files from E.SUN",
    body: `<ol><li>Log in there, with any VPN off.</li>
<li>Press <b>新增模擬金鑰</b>, then <b>下載金鑰</b>.</li>
<li>Press <b>匯出憑證</b>.</li>
<li>In <b>模擬 IP 白名單</b>, add ${address}.</li></ol>
<div class="end"><a class="go" href="${KEY_SITE}" target="_blank" rel="noopener">Open E.SUN's key page</a>${link("I have them", "key")}
${why}
${ask("Is this real money?", "No, it's a practice key. E.SUN gives you one for real money after a first practice order. Then add that file here the same way.")}</div>`,
  });
}

function passwordPage(env: Env, s: Steps, error?: string, wrong: "account" | "password" = "password"): Response {
  const account = !s.asksAccount
    ? ""
    : field({ name: "account", label: "Account number", autocomplete: "username", wrong: !!error && wrong === "account", attributes: `inputmode="numeric"` });
  return show({
    title: account ? "Log in to E.SUN" : "Your E.SUN password",
    above: moneyNote(s.key.environment),
    ...(error && { error }),
    body: `<p>${account ? "Your brokerage account, as in E.SUN's own app." : `For account ${escapeHtml(maskAccount(s.key.account))}.`}</p>${form(
      "password",
      stepAt(s, "password"),
      `${idField(s.id)}<div class="fields">${account || whose("E.SUN key")}${field({ name: "password", label: "Password", type: "password", autocomplete: "current-password", wrong: !!error && wrong === "password" })}</div>${end(
        "Next",
        ask(
          "Is it safe here?",
          env.OWN_COMPUTER
            ? "Your password and files stay on this computer and go only to E.SUN. A harmful program running as you could read this password, but it can't sign orders without your certificate's password."
            : "Your password and files stay locked on your own server, and go only to E.SUN.",
        ),
      )}`,
    )}${CANCEL}`,
  });
}

const certificatePasswordField = (label: string, wrong: boolean) =>
  `${whose("E.SUN certificate")}${field({ name: "certificate-password", label, type: "password", autocomplete: "current-password", wrong })}`;

function certificatePage(env: Env, s: Steps, error?: string, wrong: "file" | "password" = "file"): Response {
  const both = !!env.OWN_COMPUTER;
  return show({
    title: "Choose your certificate",
    above: moneyNote(s.key.environment),
    ...(error && { error }),
    body: `${error ? "" : `<p>The file from E.SUN that ends in .p12${both ? ", and the password you chose for it. A long one is safer" : ""}.</p>`}${form(
      "certificate",
      stepAt(s, "certificate"),
      `${idField(s.id)}<div class="fields">${field({ name: "p12", label: "Certificate", type: "file", autocomplete: "off", wrong: !!error && wrong === "file", attributes: `accept=".p12,.pfx,application/x-pkcs12"` })}${
        both ? certificatePasswordField("Its password", !!error && wrong === "password") : ""
      }</div>${end(
        "Next",
        both
          ? ask(
              "Are they kept?",
              "No. What signs orders is kept on this computer, locked with this password. You type it to approve each order. Then move the .p12 file off this computer or delete it: with its password, it can sign orders too.",
            )
          : "",
        both ? LOGS_IN : "",
      )}`,
      WITH_FILE,
    )}${CANCEL}`,
  });
}

function certificatePasswordPage(s: Steps, error?: string): Response {
  return show({
    title: "The certificate's password",
    above: moneyNote(s.key.environment),
    ...(error && { error }),
    body: `<p>You chose it when you applied for the certificate.</p>${form(
      "certificate-password",
      stepAt(s, "certificate-password"),
      `${idField(s.id)}<div class="fields">${certificatePasswordField("Password", !!error)}</div>${end(
        "Next",
        ask("Is it kept?", "No. It opens your certificate once, here, and is then forgotten."),
        LOGS_IN,
      )}`,
    )}${CANCEL}`,
  });
}

/** The page of the step asked for, or of the first one still missing. */
async function stepPage(env: Env, at: "password" | "certificate" | "certificate-password", id: string | null): Promise<Response> {
  const s = await stepsOf(env, id);
  if (!s) return startAgain();
  if (s === "used") return goTo("key");
  if (at === "password") return passwordPage(env, s);
  if (!s.password) return goTo(stepAt(s, "password"));
  if (at === "certificate") return certificatePage(env, s);
  return s.certificate ? certificatePasswordPage(s) : goTo(stepAt(s, "certificate"));
}

function startAgain(): Response {
  return show({
    title: "Let's start again",
    body: `<p>It took a while, or another window started over. Your files weren't kept.</p><div class="end"><a class="go" href="/setup?at=key">Start again</a></div>`,
    status: 400,
  });
}

/** A file of a believable size, or null. */
async function upload(data: FormData, name: string, max: number): Promise<Uint8Array | null> {
  const f = data.get(name);
  return f instanceof File && f.size > 0 && f.size <= max ? new Uint8Array(await f.arrayBuffer()) : null;
}

async function takeKey(env: Env, data: FormData): Promise<Response> {
  const file = await upload(data, "ini", MAX_KEY_BYTES);
  let key: KeyFile;
  try {
    key = readDownloadedKey(new TextDecoder().decode(file ?? undefined));
  } catch {
    return keyPage(`That isn't a key file from E.SUN. Choose the one whose name starts with "config".`);
  }
  const id = await newSteps(env, String(data.get("page")), key);
  return (await keep(env, id, "key", key)) ? goTo(stepAt({ id }, "password")) : keyPage("Something went wrong. Choose the file again.");
}

async function takeStep(env: Env, connect: Connect, action: "password" | "certificate" | "certificate-password", data: FormData): Promise<Response> {
  const s = await stepsOf(env, String(data.get("steps") ?? ""));
  if (!s) return startAgain();
  // A second press on the last step: the first one saved it
  if (s === "used") return done(env, connect, String(data.get("steps")), await savedVersion(env), "check");

  if (action === "password") {
    const password = String(data.get("password") ?? "");
    const account = s.asksAccount ? readAccount(String(data.get("account") ?? "")) : s.key.account;
    if (!account) return passwordPage(env, s, "That isn't an account number. Type its digits, and your password again.", "account");
    if (!password) return passwordPage(env, s, "Type your password.");
    return (await keep(env, s.id, "password", { account, password })) ? goTo(stepAt(s, "certificate")) : startAgain();
  }
  let { certificate } = s;
  if (action === "certificate") {
    const file = await upload(data, "p12", MAX_CERTIFICATE_BYTES);
    // A .p12 is DER, which starts with a SEQUENCE
    if (file?.[0] !== 0x30) return certificatePage(env, s, "That isn't a certificate. Choose the file that ends in .p12.");
    certificate = toBase64(file);
    if (!env.OWN_COMPUTER) return (await keep(env, s.id, "certificate", certificate)) ? goTo(stepAt(s, "certificate-password")) : startAgain();
  }

  if (!s.password) return goTo(stepAt(s, "password"));
  if (!certificate) return goTo(stepAt(s, "certificate"));
  const password = String(data.get("certificate-password") ?? "");
  if (env.OWN_COMPUTER && !password) return certificatePage(env, s, "Type the certificate's password. Choose the file again too.", "password");
  let cert: DecodedCertificate;
  try {
    cert = await decodePkcs12(fromBase64(certificate), password);
  } catch (err) {
    const reason = err instanceof Pkcs12Error ? err.reason : "format";
    if (reason === "password") return env.OWN_COMPUTER ? certificatePage(env, s, "That password isn't right. Choose the file again too.", "password") : certificatePasswordPage(s, "That password isn't right. Try again.");
    return certificatePage(env, s, reason === "unsupported" ? "This server can't read that certificate. Export it from E.SUN again." : "That certificate couldn't be read. Choose the .p12 file from E.SUN.");
  }
  const lastDay = new Date(cert.notAfter).toISOString().slice(0, 10);
  if (cert.notAfter < Date.now()) return certificatePage(env, s, `That certificate ended on ${lastDay}. Renew it with E.SUN, then choose the new file.`);
  if (env.OWN_COMPUTER && alsoKept(password, env, s, cert)) {
    return certificatePage(env, s, "Get the certificate with another password. This one is also your login password, PIN, account or ID number, which are kept here.", "password");
  }
  const signingKey = env.OWN_COMPUTER ? { lockedKey: await env.OWN_COMPUTER.lockKey(cert.pkcs8, password) } : { keyPkcs8: toBase64(cert.pkcs8) };
  const saved = await saveCredentials(
    env,
    { ...s.key, password: s.password, ...signingKey, certificate: toBase64(cert.certificate), certificateCN: cert.subjectCN },
    lastDay,
    { steps: s.id, parts: s.parts },
  );
  if (saved) return done(env, connect, s.id, saved, "saved");
  const now = await stepsOf(env, s.id);
  if (now === "used") return done(env, connect, s.id, await savedVersion(env), "check");
  // Something was typed again meanwhile, and that counts
  return now ? goTo(stepAt(s, "certificate-password")) : startAgain();
}

/** Whether what the server keeps gives away the certificate's password: then the saved files alone could send orders. */
function alsoKept(certificatePassword: string, env: Env, { key, password }: Steps, cert: DecodedCertificate): boolean {
  return (
    [password, env.OWNER_PIN, key.account, key.apiKey, key.apiSecret].includes(certificatePassword) ||
    // It starts with the owner's ID number
    cert.subjectCN.toLowerCase().includes(certificatePassword.toLowerCase())
  );
}

/** Names the page a button that logs in is on, so that a second click isn't a second login. */
const pressField = () => `<input type="hidden" name="press" value="${randomId()}">`;
const pressOf = (data: FormData) => {
  const press = String(data.get("press") ?? "");
  return /^[\w-]{16,64}$/.test(press) ? press : randomId();
};

/** Names the login a form was made for. What's typed or allowed on it is meant for no other. */
const versionField = (version: number) => `<input type="hidden" name="version" value="${version}">`;
const versionOf = (data: FormData) => Number(data.get("version") ?? NaN);
const savedVersion = async (env: Env) => (await vaultOf(env).credentials())?.version ?? 0;

function changedMeanwhile(at: string): Response {
  return show({
    title: "Your E.SUN login has changed",
    body: `<p>Another window did that, so nothing was saved here.</p><div class="end"><a class="go" href="/setup?at=${at}">Go on</a></div>`,
    status: 400,
  });
}

/**
 * "saved" is for a login saved just now, and "check" for the one there is. One
 * that E.SUN refused is tried once more only with "again", since wrong tries
 * could lock the account.
 */
type How = "saved" | "check" | "again";

/** Null, or why the login of this version doesn't work. */
async function logIn(env: Env, press: string, version: number, how: How): Promise<LoginFailure | null> {
  if (demoMode(env)) return null;
  const session = new SessionClient(env);
  return (how === "saved" ? session.reconfigure(press, version) : session.check(press, version, how === "again")).catch(() => ({ message: "E.SUN couldn't be reached" }));
}

/** The end of the steps: logs in, then back to the app that's waiting, or what E.SUN has against the login. */
async function done(env: Env, connect: Connect, press: string, version: number, how: How): Promise<Response> {
  const failure = await logIn(env, press, version, how);
  if (failure) return failedPage(env, failure, version);
  if (connect) return endVisit(env, await connect());
  const [settings, assistants] = await Promise.all([vaultOf(env).settings(), grants(env)]);
  const orders = settings.orders === "on";
  return show({
    title: assistants?.length !== 0 ? "Done. Your assistant can see your holdings." : "Done. Now connect your assistant.",
    above: TICK,
    body: `<p>${orders ? `It can also prepare orders, up to ${twd(settings.dailyLimitTwd)} a day.` : "It can't buy or sell anything."}</p>${
      assistants?.length !== 0 ? CLOSE : `<div class="end"><a class="go" href="/">Choose your assistant</a></div>`
    }${orders ? "" : link("Let it prepare orders too", "orders")}`,
  });
}

/** Lets in the app that brought the owner here, unless they pressed Cancel while E.SUN was still answering. */
async function letInUnlessCancelled(env: Env, id: string, letIn: () => Promise<Response>): Promise<Response> {
  if ((await vaultOf(env).endConnection(id, "connect", VISIT_MS)) === "connect") return letIn();
  return show({ title: "OK, nothing was connected.", body: "<p>You pressed Cancel. Your E.SUN login is saved.</p>" });
}

async function cancel(env: Env, app: Visit["connect"]): Promise<Response> {
  const vault = vaultOf(env);
  await vault.dropSetup();
  if (!app) return goTo("");
  const cancelled = (await vault.endConnection(app.id, "cancel", VISIT_MS)) === "cancel";
  const answer = cancelled
    ? { title: "OK, nothing was connected.", body: "<p>You can close this page.</p>" }
    : {
        title: "It was too late to cancel",
        body: `<p>Your assistant may be connected already. If you don't want that, disconnect it.</p><div class="end"><a class="go" href="/setup?at=assistants">See your assistants</a></div>`,
      };
  return endVisit(env, show(answer));
}

/** What's saved stays: putting the old key back opens it again */
function addAgain(): Response {
  return show({
    title: "Add your login again",
    body: `<p>Your server's key changed, so it can't open the login it saved.</p><div class="end"><a class="go" href="/setup?at=key">Start</a>${link("Not now", "")}</div>`,
    status: 400,
  });
}

async function failedPage(env: Env, { message, code }: LoginFailure, version: number): Promise<Response> {
  const saved = await vaultOf(env).credentials();
  if (!saved) return goTo("key");
  // What E.SUN said is about the one before
  if (saved.version !== version) return changedMeanwhile("login");
  if (code === LOGIN_UNREADABLE) return addAgain();
  const again = (quiet: string) => form("try", "login", pressField() + versionField(version) + end("Try again", quiet, LOGS_IN));
  // The login may well be right: only E.SUN can say that it isn't
  if (!code) {
    return show({
      title: "We can't check your login right now",
      body: `<p>${escapeHtml(message.replace(/\.$/, ""))}. Your login is saved.</p>${again(link("Not now", ""))}`,
      status: 503,
    });
  }
  // E.SUN's codes for a wrong password and an address that isn't on the key's list
  if (code === "AGA0000") return newPasswordPage(saved, "E.SUN didn't accept that password.", form("try", "login", `${pressField()}${versionField(version)}<button class="quiet"${LOGS_IN}>Try the same again</button>`));
  if (code === "AGA0002") {
    const [who, address] = env.OWN_COMPUTER ? ["this computer", "its internet address"] : ["your server", "<b>0.0.0.0/0</b>"];
    return show({
      title: `E.SUN doesn't let ${who} in yet`,
      body: `<p>On <a href="${KEY_SITE}" target="_blank" rel="noopener">E.SUN's key page</a>, add ${address} to the key's <b>IP 白名單</b>. Then try again.</p>${again(link("Not now", "") + (env.OWN_COMPUTER ? HOME_ADDRESS : ""))}`,
      status: 400,
    });
  }
  return show({
    title: "The login doesn't work yet",
    body: `<p>${escapeHtml(message)} (${escapeHtml(code)}). Your files are saved.</p>${again(link("Use other files", "key"))}`,
    status: 400,
  });
}

function newPasswordPage(saved: { version: number; info: CredentialInfo }, error?: string, more = ""): Response {
  return show({
    title: "Your E.SUN password",
    ...(error && { error }),
    body: `<p>Account ${escapeHtml(maskAccount(saved.info.account))}. Check the password in E.SUN's own app first.</p>${form(
      "new-password",
      "new-password",
      `${pressField()}${versionField(saved.version)}<div class="fields">${whose("E.SUN key")}${field({ name: "password", label: "Password", type: "password", autocomplete: "current-password", wrong: !!error })}</div>${end("Next", link("Not now", ""), LOGS_IN)}`,
    )}${more}`,
  });
}

async function takeNewPassword(request: Request, env: Env, connect: Connect, data: FormData): Promise<Response> {
  const password = String(data.get("password") ?? "");
  const saved = await vaultOf(env).credentials();
  if (!saved) return goTo("key");
  const login = await openCredentials(env, saved.sealed).catch((err: unknown) => {
    if (err instanceof UnsealError) return null;
    throw err;
  });
  if (!login) return addAgain();
  // Saved once on a double press: trying a wrong password twice could lock the account
  if (login.password === password) return done(env, connect, pressOf(data), saved.version, "check");
  if (saved.version !== versionOf(data)) return changedMeanwhile("new-password");
  if (!password) return newPasswordPage(saved, "Type your password.");
  const { lockedKey } = login;
  if (env.OWN_COMPUTER && lockedKey) {
    // Kept here, it would open the key that signs orders. A guess counts as one at approving does.
    const tried = await limitedTry(env, request, "certificate", () => env.OWN_COMPUTER!.openKey(lockedKey, password));
    if ("lockedFor" in tried) return newPasswordPage(saved, `Too many passwords. Nothing was saved. Try again in ${tried.lockedFor}.`);
    if (tried.answer) return newPasswordPage(saved, "Not saved: it's also your certificate's password, and this one is kept on this computer. Change one of them at E.SUN.");
  }
  // Changed since it was read: by the other half of a double press, or by another window
  const version = await saveCredentials(env, { ...login, password }, saved.info.certExpires, { version: saved.version });
  return version ? done(env, connect, pressOf(data), version, "saved") : takeNewPassword(request, env, connect, data);
}

// The settings

async function home(request: Request, env: Env, deployed?: Deployed): Promise<Response> {
  const [creds, settings, assistants, updates] = await Promise.all([vaultOf(env).credentials(), vaultOf(env).settings(), grants(env), deployed?.updatesLink(env, new URL(request.url).origin)]);
  const login = creds ? `${creds.info.environment === "simulation" ? "Practice" : "Real money"}, account ${maskAccount(creds.info.account)}` : "Not set up yet";
  return show({
    title: "Settings",
    ...(demoMode(env) && { above: `<p class="note">Demo, a made-up account</p>` }),
    body: `<div class="fields">${pick("E.SUN login", login, { href: `/setup?at=${creds ? "login" : "key"}` })}
${pick("Orders", settings.orders === "on" ? `Up to ${twd(settings.dailyLimitTwd)} a day` : "Off", { href: "/setup?at=orders" })}
${assistants ? pick("Assistants", [...new Set(assistants.map((g) => g.name))].join(", ") || "None yet", { href: "/setup?at=assistants" }) : ""}
${updates ? pick("Updates", "Off", { href: "/setup?at=updates" }) : ""}</div>
${form("finish", "", `<div class="end"><button class="quiet">Close settings</button>${assistants ? "" : `<a class="quiet" href="/">Add an assistant</a>`}</div>`)}`,
  });
}

async function loginPage(env: Env): Promise<Response> {
  const saved = await vaultOf(env).credentials();
  if (!saved) return goTo("key");
  const { info, version } = saved;
  return show({
    title: "Your E.SUN login",
    above: moneyNote(info.environment),
    body: `<p>Account ${escapeHtml(maskAccount(info.account))}.${info.certExpires ? ` The certificate ends on ${escapeHtml(info.certExpires)}.` : ""}</p>
<div class="fields">${form("test", "login", pressField() + versionField(version) + pick("See if it works", undefined, { name: "now", value: "yes", busy: LOGS_IN }))}
${pick("Type a new password", undefined, { href: "/setup?at=new-password" })}
${pick("Use other files", undefined, { href: "/setup?at=key" })}
${pick("Remove it", undefined, { href: "/setup?at=remove" })}</div>
<div class="end">${link("Back", "")}</div>`,
  });
}

async function test(env: Env, press: string, version: number): Promise<Response> {
  const failure = await logIn(env, press, version, "again");
  if (failure) return failedPage(env, failure, version);
  return show({ title: "It works", above: TICK, body: `<p>E.SUN answered.</p><div class="end"><a class="go" href="/setup">Back to settings</a></div>` });
}

async function removePage(env: Env): Promise<Response> {
  const saved = await vaultOf(env).credentials();
  if (!saved) return goTo("key");
  return show({
    title: "Remove your E.SUN login?",
    body: `<p>Your assistants stop seeing your account. Orders waiting for your answer are dropped.</p>${form("remove", "remove", versionField(saved.version) + end("Remove", link("Keep it", "login")))}`,
  });
}

async function remove(env: Env, version: number): Promise<Response> {
  if (!(await vaultOf(env).clearCredentials(version))) return changedMeanwhile("login");
  if (!demoMode(env)) await new SessionClient(env).forget().catch(() => undefined);
  return show({ title: "Your E.SUN login is removed", above: TICK, body: `<p>The files and passwords are deleted here.</p><div class="end"><a class="go" href="/setup">Back to settings</a></div>` });
}

function youApprove(env: Env, s: OrderSettings): string {
  if (confirmIn(env, s) === "chat") return "You say yes to each order in the chat.";
  return `You approve each order with your ${asksForCertificate(env) ? "certificate's password" : "PIN"}.`;
}

/** Before orders are turned on where a harmful program could reach this server; on Cloudflare none can. */
function trustPage(env: Env, s: OrderSettings): Response {
  return show({
    title: "Do you trust this computer?",
    body: `<p>${youApprove(env, s)}</p>
<p class="warn">But a harmful program running as you could change this server or watch you type.</p>
<div class="end"><a class="go" href="/setup?at=day">Yes, go on</a>${link("Not now", "")}${ask(
      "What could it do?",
      "Read your prices and holdings, show you one order and send another, or learn your certificate's password and send orders itself. Without that password, the files saved on this computer can't send an order.",
    )}</div>`,
  });
}

async function ordersPage(env: Env): Promise<Response> {
  const s = await vaultOf(env).settings();
  if (s.orders === "off") return asksForCertificate(env) ? trustPage(env, s) : limitPage(env, "day");
  const row = (label: string, at: Limit) => pick(label, LIMITS[at].shown(s[LIMITS[at].setting]), { href: `/setup?at=${at}` });
  return show({
    title: "Orders",
    body: `<div class="fields">${row("At most in one day", "day")}${row("At most in one order", "order")}${row("Orders and changes in an hour", "hour")}
${env.OWN_COMPUTER ? "" : pick("How you approve", s.confirm === "page" ? "With your PIN" : "In the chat", { href: "/setup?at=confirm" })}
${pick("Turn orders off", undefined, { href: "/setup?at=off" })}</div>
<div class="end">${link("Back", "")}</div>`,
  });
}

/** After an `error`, `version` is still the login the form was first shown for. */
async function limitPage(env: Env, limit: Limit, other = false, error?: string, version?: number): Promise<Response> {
  const [s, saved] = await Promise.all([vaultOf(env).settings(), savedVersion(env)]);
  const { title, unit, offered, shown } = LIMITS[limit];
  const turnsOn = limit === "day" && s.orders === "off";
  const about = turnsOn ? `<p>Your assistants can then prepare orders. ${youApprove(env, s)}</p>` : "";
  // Only a page that says so turns orders on
  const hidden = versionField(version ?? saved) + (turnsOn ? `<input type="hidden" name="orders" value="on">` : "");
  if (other || error) {
    return show({
      title,
      ...(error && { error }),
      body: `${about}${form(limit, `${limit}&other`, `${hidden}<div class="fields">${field({ name: "amount", label: unit, autocomplete: "off", wrong: !!error, attributes: `inputmode="numeric"` })}</div>${end("Save", link("Back", limit))}`)}`,
    });
  }
  // More for one order than for the whole day would mean nothing
  const answers = offered.filter((n) => limit !== "order" || n <= s.dailyLimitTwd);
  return show({
    title,
    body: `${about}${form(limit, limit, `${hidden}<div class="fields">${answers.map((n) => pick(shown(n), undefined, { name: "amount", value: String(n) })).join("")}${pick(limit === "hour" ? "Another number" : "Another amount", undefined, { href: `/setup?at=${limit}&other` })}</div>`)}
<div class="end">${link(s.orders === "off" ? "Not now" : "Back", s.orders === "off" ? "" : "orders")}</div>`,
  });
}

/** A whole number within the bounds; people write 100,000 too. */
export function readAmount(text: string, { min, max }: { min: number; max: number }): number | null {
  const digits = text.replace(/[\s,]/g, "");
  if (!/^\d{1,9}$/.test(digits)) return null;
  const n = Number(digits);
  return n >= min && n <= max ? n : null;
}

async function takeLimit(env: Env, limit: Limit, data: FormData): Promise<Response> {
  const { setting, shown } = LIMITS[limit];
  const bounds = LIMIT_BOUNDS[setting];
  const amount = readAmount(String(data.get("amount") ?? ""), bounds);
  if (amount === null) return limitPage(env, limit, true, `Type a whole number from ${bounds.min} to ${bounds.max.toLocaleString("en-US")}.`, versionOf(data));
  const vault = vaultOf(env);
  const s = await vault.settings();
  if (limit === "order" && amount > s.dailyLimitTwd) return limitPage(env, limit, true, `That's more than your ${shown(s.dailyLimitTwd)} for one day. Type less, or raise that first.`, versionOf(data));
  const turnsOn = limit === "day" && data.get("orders") === "on";
  const saved = await vault.saveSettings({ [setting]: amount, ...(turnsOn && { orders: "on" }) }, versionOf(data));
  if (!saved) return changedMeanwhile("orders");
  if (!turnsOn) return goTo("orders");
  return show({
    title: "Done. Your assistants can prepare orders.",
    above: TICK,
    body: `<p>Up to ${twd(saved.dailyLimitTwd)} a day, and ${twd(saved.perOrderLimitTwd)} in one order. ${youApprove(env, saved)}</p>${CLOSE}${link("Change this", "orders")}`,
  });
}

async function confirmPage(env: Env): Promise<Response> {
  const version = await savedVersion(env);
  return show({
    title: "How do you approve orders?",
    body: `${form(
      "confirm",
      "confirm",
      `${versionField(version)}<div class="fields">${pick("With my PIN", "On a page, the safest way", { name: "confirm", value: "page" })}${pick("In the chat", "If your assistant can ask. One that works on its own could say yes for you.", { name: "confirm", value: "chat" })}</div>`,
    )}<div class="end">${link("Back", "orders")}</div>`,
  });
}

function offPage(): Response {
  return show({
    title: "Turn orders off?",
    body: `<p>Your assistants can still see your account.</p>${form("off", "off", end("Turn off", link("Keep them on", "orders")))}`,
  });
}

/** Null on the owner's own computer, where any program that runs as the owner can start the server, and none connects. */
async function grants(env: Env): Promise<{ id: string; name: string; since: string }[] | null> {
  if (env.OWN_COMPUTER) return null;
  const all: Awaited<ReturnType<Env["OAUTH_PROVIDER"]["listUserGrants"]>>["items"] = [];
  let cursor: string | undefined;
  do {
    const page = await env.OAUTH_PROVIDER.listUserGrants("owner", { ...(cursor && { cursor }) });
    all.push(...page.items);
    ({ cursor } = page);
  } while (cursor);
  return all.map((g) => ({
    id: g.id,
    name: String((g.metadata as { client?: unknown } | undefined)?.client ?? "Unknown app"),
    since: new Date(g.createdAt * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Taipei" }),
  }));
}

async function assistantsPage(env: Env): Promise<Response> {
  const all = await grants(env);
  if (!all) return goTo("");
  if (!all.length) return show({ title: "No assistant is connected", body: `<div class="end"><a class="go" href="/">Connect one</a>${link("Back", "")}</div>` });
  return show({
    title: "Who can see your account?",
    body: `<div class="fields">${all.map((g) => pick(g.name, `Since ${g.since}`, { href: `/setup?at=assistant&id=${encodeURIComponent(g.id)}` })).join("")}</div><div class="end">${link("Back", "")}</div>`,
  });
}

async function assistantPage(env: Env, id: string): Promise<Response> {
  const g = (await grants(env))?.find((x) => x.id === id);
  if (!g) return goTo("assistants");
  return show({
    title: `Disconnect ${g.name}?`,
    body: `<p>It stops seeing your E.SUN account. You can connect it again.</p>${form("disconnect", "assistants", `<input type="hidden" name="id" value="${escapeHtml(g.id)}">${end("Disconnect", link("Keep it", "assistants"))}`)}`,
  });
}

async function disconnect(env: Env, id: string): Promise<Response> {
  await env.OAUTH_PROVIDER.revokeGrant(id, "owner");
  return show({ title: "Disconnected", above: TICK, body: `<p>It can take a minute until it notices.</p><div class="end"><a class="go" href="/setup">Back to settings</a></div>` });
}

async function updatesPage(request: Request, env: Env, deployed?: Deployed): Promise<Response> {
  const to = await deployed?.updatesLink(env, new URL(request.url).origin);
  if (!to) return goTo("");
  return show({
    title: "Turn on updates?",
    body: `<p>Your copy opens on GitHub. Press <b>Commit changes</b> there. It then updates itself every day.</p>
<div class="end"><a class="go" href="${escapeHtml(to)}" target="_blank" rel="noopener">Open GitHub</a>${link("Not now", "")}</div>`,
  });
}

const isLimit = (at: string): at is Limit => Object.hasOwn(LIMITS, at);

async function pageAt(request: Request, env: Env, deployed?: Deployed): Promise<Response> {
  const q = new URL(request.url).searchParams;
  const at = q.get("at") ?? "";
  if (isLimit(at)) return limitPage(env, at, q.has("other"));
  switch (at) {
    case "key":
      return keyPage();
    case "files":
      return filesPage(env);
    case "password":
    case "certificate":
    case "certificate-password":
      return stepPage(env, at, q.get("steps"));
    case "new-password": {
      const saved = await vaultOf(env).credentials();
      return saved ? newPasswordPage(saved) : goTo("key");
    }
    case "login":
      return loginPage(env);
    case "remove":
      return removePage(env);
    case "orders":
      return ordersPage(env);
    case "confirm":
      return env.OWN_COMPUTER ? goTo("orders") : confirmPage(env);
    case "off":
      return offPage();
    case "assistants":
      return assistantsPage(env);
    case "assistant":
      return assistantPage(env, q.get("id") ?? "");
    case "updates":
      return updatesPage(request, env, deployed);
    default:
      return home(request, env, deployed);
  }
}

/** The settings, open for a visit, where the owner wanted to go or at the first step. Only after a right PIN. */
export async function openSettings(env: Env, search: string): Promise<Response> {
  const first = !search && !demoMode(env) && !(await vaultOf(env).credentials());
  const at = new URLSearchParams(search);
  const to = at.get("at") ?? "";
  at.delete("at");
  return goTo(first ? "key" : `${encodeURIComponent(to)}${at.size ? `&${at}` : ""}`, await startVisit(env));
}

export async function handleSetup(request: Request, env: Env, deployed?: Deployed): Promise<Response> {
  const waiting = await notReady(env);
  if (waiting) return waiting;
  const { search } = new URL(request.url);
  if (request.method === "GET") return (await currentVisit(request, env)) ? pageAt(request, env, deployed) : pinPage(env, search);
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  if (!sameOrigin(request)) return pinPage(env, search, "That didn't come from this page. Try again here.");
  let data: FormData;
  try {
    data = await request.formData();
  } catch {
    return pinPage(env, search, "Something went wrong. Try again.");
  }
  const action = String(data.get("action") ?? "");
  if (action === "pin") {
    const pin = await checkPin(env, request, String(data.get("pin") ?? ""));
    return pin.ok ? openSettings(env, search) : pinPage(env, search, pin.message);
  }
  const visit = await currentVisit(request, env);
  if (!visit) return pinPage(env, search, "It's been a while. Enter your PIN again.");
  const app = visit.connect;
  const connect: Connect = app && deployed && (() => letInUnlessCancelled(env, app.id, () => deployed.letIn(env, app)));
  if (isLimit(action)) return takeLimit(env, action, data);
  switch (action) {
    case "key":
      return takeKey(env, data);
    case "password":
    case "certificate":
    case "certificate-password":
      return takeStep(env, connect, action, data);
    case "cancel":
      return cancel(env, app);
    case "new-password":
      return takeNewPassword(request, env, connect, data);
    case "try":
    case "test": {
      const version = versionOf(data);
      if (version !== (await savedVersion(env))) return changedMeanwhile("login");
      return action === "try" ? done(env, connect, pressOf(data), version, "again") : test(env, pressOf(data), version);
    }
    case "remove":
      return remove(env, versionOf(data));
    case "confirm": {
      if (env.OWN_COMPUTER) return goTo("orders");
      const saved = await vaultOf(env).saveSettings({ confirm: data.get("confirm") === "chat" ? "chat" : "page" }, versionOf(data));
      return saved ? goTo("orders") : changedMeanwhile("orders");
    }
    case "off":
      await vaultOf(env).saveSettings({ orders: "off" });
      return goTo("");
    case "disconnect":
      return disconnect(env, String(data.get("id") ?? ""));
    case "finish":
      await vaultOf(env).dropSetup();
      return endVisit(env, show({ title: "That's all. You can close this page.", above: TICK }));
    default:
      return goTo("");
  }
}
