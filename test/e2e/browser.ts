/** What a person does on the server's own pages, and an app that signs in through them. */
import { readFileSync } from "node:fs";
import { Client, StreamableHTTPClientTransport, UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/client";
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

  private async read(res: Response) {
    const set = res.headers.get("set-cookie");
    if (set) this.cookie = set.split(";")[0]!;
    return { status: res.status, html: await res.text() };
  }

  saveKey(account: { apiKey: string; apiSecret: string; account: string; password: string }, certPassword = CERTIFICATE_PASSWORD) {
    const ini = `[Core]\nEntry = https://esuntradingapi-simulation.esunsec.com.tw/api/v1\nEnvironment = SIMULATION\n[Cert]\nPath = cert.p12\n[Api]\nKey = ${account.apiKey}\nSecret = ${account.apiSecret}\n[User]\nAccount = ${account.account}\n`;
    return this.submit("/setup", {
      action: "key",
      ini: new File([ini], "config.simulation.ini"),
      p12: new File([readFileSync(`${FIXTURES}/legacy.p12`)], "cert.p12"),
      password: account.password,
      certPassword,
    });
  }

  /** On the owner's own computer the page asks for the certificate's password instead of the PIN. */
  approve(url: string, secret: Record<string, string> = { pin: PIN }) {
    return this.submit(new URL(url).pathname, secret);
  }
}

const unescape = (s: string) => s.replaceAll("&amp;", "&").replaceAll("&quot;", '"').replaceAll("&#39;", "'");

/** Connects an app as Claude would: finds the sign-in, registers, and has the owner enter the PIN. */
export async function connectApp(origin: string, browser: Browser): Promise<Client> {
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
  const client = () => new Client({ name: "e2e", version: "1" });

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
  const back = /<a href="([^"]+)">Continue/.exec(done.html)?.[1];
  if (!back) throw new Error(`Not signed in: HTTP ${done.status} ${done.html}`);
  await first.finishAuth(new URL(unescape(back)).searchParams);

  const connected = client();
  await connected.connect(transport());
  return connected;
}
