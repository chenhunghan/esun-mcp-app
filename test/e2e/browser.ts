/** What a person does on the server's own pages, and an app that signs in through them. */
import { readFileSync } from "node:fs";
import { Client, type ClientOptions, StreamableHTTPClientTransport, UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/client";
import { PIN } from "./worker.js";

const FIXTURES = "test/fixtures/esun/cert1";
export const CERTIFICATE_PASSWORD = "certpass";

export class Browser {
  private cookie = "";

  constructor(readonly origin: string) {}

  async open(url: string): Promise<{ status: number; html: string }> {
    return this.read(await fetch(new URL(url, this.origin), { headers: this.headers(), redirect: "manual" }));
  }

  /** Posts a form of one of the server's pages. */
  async submit(path: string, fields: Record<string, string | File>): Promise<{ status: number; html: string }> {
    const data = new FormData();
    for (const [k, v] of Object.entries(fields)) data.append(k, v);
    // Only the form with files is multipart
    const files = Object.values(fields).some((v) => v instanceof File);
    const body = files ? data : new URLSearchParams(fields as Record<string, string>);
    return this.read(await fetch(new URL(path, this.origin), { method: "POST", headers: { ...this.headers(), Origin: this.origin }, body, redirect: "manual" }));
  }

  private headers(): Record<string, string> {
    return this.cookie ? { Cookie: this.cookie } : {};
  }

  private async read(res: Response): Promise<{ status: number; html: string }> {
    const set = res.headers.get("set-cookie");
    if (set) this.cookie = set.split(";")[0]!;
    // After each answer the settings go on to the next page; an app's own address is left alone
    const next = res.headers.get("location");
    if (next?.startsWith("/")) return this.open(next);
    return { status: res.status, html: await res.text() };
  }

  /** The E.SUN login, a step at a time. On the owner's own computer the certificate and its password are one step. */
  async saveKey(account: { apiKey: string; apiSecret: string; account: string; password: string }, certPassword = CERTIFICATE_PASSWORD) {
    const ini = `[Core]\nEntry = https://esuntradingapi-simulation.esunsec.com.tw/api/v1\nEnvironment = SIMULATION\n[Cert]\nPath = cert.p12\n[Api]\nKey = ${account.apiKey}\nSecret = ${account.apiSecret}\n[User]\nAccount = ${account.account}\n`;
    const { html } = await this.submit("/setup?at=key", { ...hiddenIn((await this.open("/setup?at=key")).html), ini: new File([ini], "config.simulation.ini") });
    const { steps } = hiddenIn(html) as { steps: string };
    await this.submit("/setup?at=password", { action: "password", steps, password: account.password });
    const secret = { "certificate-password": certPassword };
    const both = (await this.open(`/setup?at=certificate&steps=${steps}`)).html.includes('name="certificate-password"');
    const page = await this.submit("/setup?at=certificate", { action: "certificate", steps, p12: new File([readFileSync(`${FIXTURES}/legacy.p12`)], "cert.p12"), ...(both && secret) });
    return both ? page : this.submit("/setup?at=certificate-password", { action: "certificate-password", steps, ...secret });
  }

  /** Fills in the page at `path`, which has one form. */
  async answer(path: string, fields: Record<string, string>) {
    return this.submit(path, { ...hiddenIn((await this.open(path)).html), ...fields });
  }

  /** "Buy" on the order's page, then the PIN on the next one, or on the owner's own computer the certificate's password. */
  async approve(url: string, secret: Record<string, string> = { pin: PIN }) {
    const { pathname } = new URL(url);
    await this.open(pathname);
    const next = await this.submit(pathname, { answer: "yes" });
    return next.html.includes('type="password"') ? this.submit(pathname, secret) : next;
  }
}

/** What a page's form sends along without showing it */
export const hiddenIn = (html: string): Record<string, string> =>
  Object.fromEntries([...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map(([, name, value]) => [name, value]));

const unescape = (s: string) => s.replaceAll("&amp;", "&").replaceAll("&quot;", '"').replaceAll("&#39;", "'");

/** Connects an app as Claude would: finds the sign-in, registers, and has the owner enter the PIN. What it returns opens its connections. */
export async function connectApp(origin: string, browser: Browser): Promise<(options?: ClientOptions) => Promise<Client>> {
  let registration: Parameters<NonNullable<OAuthClientProvider["saveClientInformation"]>>[0] | undefined;
  let tokens: Parameters<OAuthClientProvider["saveTokens"]>[0] | undefined;
  let verifier = "";
  let signIn: URL | undefined;
  let discovery: Parameters<NonNullable<OAuthClientProvider["saveDiscoveryState"]>>[0] | undefined;
  const authProvider: OAuthClientProvider = {
    redirectUrl: "http://localhost:9/callback",
    clientMetadata: { client_name: "End-to-end test", redirect_uris: ["http://localhost:9/callback"], token_endpoint_auth_method: "none" },
    clientInformation: () => registration,
    saveClientInformation: (c) => void (registration = c),
    tokens: () => tokens,
    saveTokens: (t) => void (tokens = t),
    redirectToAuthorization: (url) => void (signIn = url),
    saveCodeVerifier: (v) => void (verifier = v),
    codeVerifier: () => verifier,
    saveDiscoveryState: (d) => void (discovery = d),
    discoveryState: () => discovery,
  };
  const transport = () => new StreamableHTTPClientTransport(new URL("/mcp", origin), { authProvider });
  const client = (options?: ClientOptions) => new Client({ name: "e2e", version: "1" }, options);

  const first = transport();
  const refused = await client()
    .connect(first)
    .then(
      () => null,
      (e: unknown) => e,
    );
  if (!(refused instanceof UnauthorizedError) || !signIn) throw new Error(`Expected to be sent to sign in, got: ${String(refused)}`);

  const form = await browser.open(signIn.href);
  const tx = /name="tx" value="([^"]+)"/.exec(form.html)?.[1];
  if (!tx) throw new Error(`No sign-in form: HTTP ${form.status} ${form.html}`);
  const done = await browser.submit("/authorize", { tx: unescape(tx), pin: PIN });
  const back = /class="go" href="([^"]+)"/.exec(done.html)?.[1];
  if (!back) throw new Error(`Not signed in: HTTP ${done.status} ${done.html}`);
  await first.finishAuth(new URL(unescape(back)).searchParams);

  return async (options) => {
    const connected = client(options);
    await connected.connect(transport());
    return connected;
  };
}
