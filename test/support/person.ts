import worker from "../../src/index.js";
import type { Env } from "../../src/env.js";
import { FakeEsun } from "../../src/esun/fake.js";
import type { CallResult, LoginFailure } from "../../src/session.js";
import { ORIGIN, testEnv } from "./env.js";
import { seePage } from "./pages.js";

/** Workers KV as the OAuth provider uses it. */
function memoryKv(): KVNamespace {
  const data = new Map<string, string>();
  return {
    async get(key: string, o?: string | { type?: string }) {
      const v = data.get(key) ?? null;
      return v !== null && (typeof o === "string" ? o : o?.type) === "json" ? JSON.parse(v) : v;
    },
    async put(key: string, value: string) {
      data.set(key, value);
    },
    async delete(key: string) {
      data.delete(key);
    },
    // One key at a time: the real one may also stop before its limit
    async list({ prefix = "", cursor = "" }: { prefix?: string; cursor?: string } = {}) {
      const [name, ...more] = [...data.keys()].filter((k) => k.startsWith(prefix) && k > cursor).sort();
      return { keys: name ? [{ name }] : [], ...(more.length ? { list_complete: false, cursor: name } : { list_complete: true }), cacheStatus: null };
    },
  } as unknown as KVNamespace;
}

/** Calls to a Durable Object that only touch its storage don't interleave; the memory one's would. */
function oneAtATime<T extends object>(object: T): T {
  let queue: Promise<unknown> = Promise.resolve();
  return new Proxy(object, {
    get(target, name) {
      const method = Reflect.get(target, name) as unknown;
      if (typeof method !== "function") return method;
      return (...args: unknown[]) => {
        const run = () => method.apply(target, args) as unknown;
        const answer = queue.then(run, run);
        queue = answer.catch(() => undefined);
        return answer;
      };
    },
  });
}

/** The whole server over memory, with E.SUN made up: `esun.refuse` is what it has against the login. */
export function testServer(extra: Partial<Env> = {}, now: () => number = () => Date.now()) {
  const esun = { client: new FakeEsun(), refuse: null as LoginFailure | null, logins: 0, forgotten: 0 };
  // The real one remembers each login's presses too
  const presses = new Map<string, LoginFailure | null>();
  const once = async (press: string, version: number, logIn: () => LoginFailure | null) => {
    const id = `${press}:${version}`;
    if (!presses.has(id)) presses.set(id, logIn());
    return presses.get(id)!;
  };
  /** The login E.SUN refused: tried again only when the owner asks */
  let refused: LoginFailure | null = null;
  const login = () => {
    esun.logins++;
    if (!esun.refuse) refused = null;
    else if (esun.refuse.code && esun.refuse.code !== "AGA0002") refused = esun.refuse;
    return esun.refuse;
  };
  const session = {
    reconfigure: (press: string, version: number) => once(press, version, login),
    check: (press: string, version: number, again: boolean) => once(press, version, () => (refused && !again ? refused : (refused ?? esun.refuse) && login())),
    forget: async () => void esun.forgotten++,
    marketDataToken: async (): Promise<CallResult> => ({ ok: false, error: "none here" }),
    call: async (method: string, args: unknown[]): Promise<CallResult> => {
      if (esun.refuse) {
        esun.logins++;
        const { message, code } = esun.refuse;
        return { ok: false, error: message, ...(code && { code }) };
      }
      try {
        return { ok: true, result: await (esun.client as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[method]!(...args) };
      } catch (err) {
        const { message, code, maybeSent } = err as { message: string; code?: string; maybeSent?: boolean };
        return { ok: false, error: message, ...(code && { code }), ...(maybeSent && { maybeSent }) };
      }
    },
  };
  const only = (stub: unknown) => ({ idFromName: (name: string) => name, get: () => stub }) as never;
  const env = testEnv({ ESUN: only(session), STREAM: only({ wake: async () => undefined }), OAUTH_KV: memoryKv(), ...extra }, now);
  const vault = env.VAULT.get.bind(env.VAULT);
  const queued = new Map<unknown, ReturnType<typeof vault>>();
  env.VAULT.get = (id) => {
    if (!queued.has(id)) queued.set(id, oneAtATime(vault(id)));
    return queued.get(id)!;
  };
  return { env, esun, owner: env.VAULT.get(env.VAULT.idFromName("owner")) };
}

const unescape = (s: string) => s.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&amp;", "&");
const words = (html: string) => unescape(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

/** Makes the next call of this method wait for `answer`; `asked` is when it came. */
export function holdNext<T extends object>(object: T, method: keyof T) {
  let came!: () => void;
  let answer!: () => void;
  const asked = new Promise<void>((r) => (came = r));
  const held = new Promise<void>((r) => (answer = r));
  const real = object[method] as (...args: unknown[]) => Promise<unknown>;
  object[method] = (async (...args: unknown[]) => {
    object[method] = real as T[keyof T];
    came();
    await held;
    return real.apply(object, args);
  }) as T[keyof T];
  return { asked, answer };
}

/** Someone with a browser: they can press only what's on the page in front of them. */
export class Person {
  html = "";
  /** Everything a browser would keep or show of the visit: pages, addresses, cookies */
  seen: string[] = [];
  status = 0;
  address = "/";
  cookie = "";
  headers = new Headers();

  /** `serve` stands for another server than the deployed one. */
  constructor(
    private env: Env,
    private serve?: (request: Request) => Promise<Response>,
  ) {}

  /** A second window or a stale tab: the same browser, on the same page. */
  copy(): Person {
    return Object.assign(new Person(this.env, this.serve), { html: this.html, address: this.address, cookie: this.cookie, seen: this.seen });
  }

  get text(): string {
    return words(this.html.replace(/<head>[\s\S]*?<\/head>|<script>[\s\S]*?<\/script>/g, ""));
  }

  async send(request: Request): Promise<Response> {
    if (this.serve) return this.serve(request);
    const waiting: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void waiting.push(p), passThroughOnException: () => undefined, props: {} };
    const res = await worker.fetch(request as never, this.env as never, ctx as never);
    await Promise.all(waiting);
    return res;
  }

  async go(request: Request): Promise<this> {
    let res = await this.send(request);
    this.keep(res);
    for (let to = res.headers.get("Location"); to?.startsWith("/"); to = res.headers.get("Location")) {
      this.address = to;
      res = await this.send(new Request(new URL(to, ORIGIN), { headers: this.sent(to) }));
      this.keep(res);
    }
    this.status = res.status;
    this.headers = res.headers;
    this.html = await res.clone().text();
    this.last = res;
    this.seen.push(this.html);
    return this;
  }

  private last: Response = new Response();

  private keep(res: Response) {
    this.seen.push([...res.headers].flat().join("\n"));
    const set = res.headers.get("Set-Cookie");
    if (set) this.cookie = set.split(";")[0]!;
  }

  private sent(path: string): Record<string, string> {
    // The cookie's Path
    return { "CF-Connecting-IP": "203.0.113.7", ...(this.cookie && path.startsWith("/setup") && { Cookie: this.cookie }) };
  }

  open(path: string): Promise<this> {
    this.address = path;
    return this.go(new Request(new URL(path, ORIGIN), { headers: this.sent(path) }));
  }

  reload(): Promise<this> {
    return this.open(this.address);
  }

  /** The request that pressing a button, or filling in the fields and pressing it, makes. */
  form(button: string, fields: Record<string, string | File> = {}, headers: Record<string, string> = {}): Request {
    for (const [, action, inside] of this.html.matchAll(/<form method="post"(?: action="([^"]+)")?[^>]*>([\s\S]*?)<\/form>/g)) {
      const pressed = [...inside!.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)].find((b) => words(b[2]!.replace(/<small>.*<\/small>/, "")) === button);
      if (!pressed) continue;
      const data = new FormData();
      const attribute = (tag: string, name: string) => unescape(new RegExp(` ${name}="([^"]*)"`).exec(tag)?.[1] ?? "");
      for (const [tag] of inside!.matchAll(/<input [^>]*(?:type="hidden"|aria-hidden)[^>]*>/g)) data.set(attribute(tag, "name"), attribute(tag, "value"));
      const name = attribute(pressed[1]!, "name");
      if (name) data.set(name, attribute(pressed[1]!, "value"));
      for (const [k, v] of Object.entries(fields)) {
        if (!inside!.includes(` name="${k}" type="`)) throw new Error(`No field ${k} on this page: ${this.text}`);
        data.set(k, v);
      }
      if (action) this.address = unescape(action);
      const files = [...data.values()].some((v) => typeof v !== "string");
      return new Request(new URL(this.address, ORIGIN), {
        method: "POST",
        headers: { ...this.sent(this.address), Origin: ORIGIN, ...headers },
        body: files ? data : new URLSearchParams([...data] as [string, string][]),
      });
    }
    throw new Error(`No button "${button}" on this page: ${this.text}`);
  }

  press(button: string, fields: Record<string, string | File> = {}): Promise<this> {
    return this.go(this.form(button, fields));
  }

  /** The number of the setup steps this page is one of */
  get steps(): string {
    return new URL(this.address, ORIGIN).searchParams.get("steps")!;
  }

  /** Another page of the same steps, as with the back button. */
  step(at: string): Promise<this> {
    return this.open(`/setup?at=${at}&steps=${this.steps}`);
  }

  /** Where a link on the page goes. */
  link(text: string): string {
    for (const [, href, inside] of this.html.matchAll(/<a [^>]*?href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
      if (words(inside!.replace(/<small>.*<\/small>/, "")) === text) return unescape(href!);
    }
    throw new Error(`No link "${text}" on this page: ${this.text}`);
  }

  follow(text: string): Promise<this> {
    return this.open(this.link(text));
  }

  /** Holds the page in front of them to the rules for every page. */
  async see(flow: string, step: string, o: { technical?: boolean; words?: number } = {}): Promise<string> {
    await seePage(this.last.clone(), flow, step, o);
    return this.text;
  }
}
