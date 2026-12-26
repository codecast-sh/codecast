// What a published page may load while its picture is taken (pageShot.ts).
//
// The browser reaches nothing by itself. Every request it makes is stopped,
// and this file either fetches the answer from the worker or refuses. The
// worker's fetch only reaches the public internet (global_fetch_strictly_public
// in wrangler.toml), carries no cookie and no key, and follows redirects one
// hop at a time, so each hop meets the same rules:
//
//   - https to a public host name, reading only. Everything that writes is
//     refused, so taking a picture votes, posts and counts nothing.
//   - the page's own keys (password, email, team) are added here, to requests
//     for that page alone. The browser never holds them. Files the server
//     addressed with a key inside the page are its own; the same key in a
//     request to any other host is refused.
//   - the top page is the one published page and nothing else.

export type PageKeys = { k?: string; e?: string; m?: string };
export interface PageToDraw { slug: string; version: number; keys: PageKeys }
export interface Origins { pages: string; convex: string }
export interface Got { status: number; headers: Record<string, string>; body: Uint8Array }
export type Refused = { refused: "write" | "address" | "failed" };
export interface Ask { method: string; url: string; headers: Record<string, string> }

const MAX_HOPS = 5;
const MAX_FILE = 8 * 1024 * 1024;
const MAX_ALL = 40 * 1024 * 1024;
const MAX_REQUESTS = 400;
const FETCH_MS = 12_000;
const PRIVATE_NAME = /(^|\.)(localhost|local|internal|intranet|lan|home|corp|private|test|example|invalid|onion|arpa)$/;
/** What a page's script may tell another site about the browser asking. */
const SENT = ["accept", "accept-language", "origin", "user-agent"];
const DROPPED = new Set(["set-cookie", "content-encoding", "content-length", "transfer-encoding", "connection", "link", "report-to", "nel", "reporting-endpoints", "alt-svc", "strict-transport-security", "refresh"]);

/** An address on the public internet over https: a host name with a dot, never a number, never a name that only resolves inside a network. */
export function publicHttps(url: string): URL | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/\.$/, "");
  if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443")) return null;
  // The URL parser turns every spelling of an IPv4 address (hex, octal, one number) into dotted digits.
  if (host.startsWith("[") || /^[\d.]+$/.test(host) || !host.includes(".") || PRIVATE_NAME.test(host)) return null;
  return u;
}

/** Whether this address is the page itself or a file under it, on either host that serves pages. */
export function underPage(u: URL, slug: string, o: Origins): boolean {
  const path = u.origin === o.pages ? u.pathname.replace(/^\/cli\/a\//, "/") : u.origin === o.convex && u.pathname.startsWith("/cli/a/") ? u.pathname.slice("/cli/a".length) : "";
  return path === `/${slug}` || path.startsWith(`/${slug}/`);
}

/** The page's address without its keys: what the browser is shown. */
function shown(u: URL): string {
  const clean = new URL(u);
  for (const key of ["k", "e", "m"]) clean.searchParams.delete(key);
  return clean.toString();
}

export class PageNet {
  readonly left = { writes: 0, addresses: 0 };
  private held = new Map<string, Promise<Got | Refused>>();
  private bytes = 0;
  private asked = 0;

  constructor(private page: PageToDraw, private origins: Origins, private fetchImpl: (url: string, init: RequestInit) => Promise<Response> = (url, init) => fetch(url, init)) {}

  /** The page's own document at the version that was allowed, and the address the browser shows for it. */
  async document(userAgent: string): Promise<{ url: string; got: Got } | { error: string }> {
    const res = await this.follow({ method: "GET", url: `${this.origins.pages}/${this.page.slug}?r=v${this.page.version}`, headers: { accept: "text/html", "user-agent": userAgent } });
    if ("refused" in res) return { error: "The page could not be loaded" };
    if (res.got.status !== 200) return { error: `The page answered ${res.got.status}` };
    if (!underPage(new URL(res.url), this.page.slug, this.origins)) return { error: "The page leads somewhere else" };
    if (res.got.headers["x-cast-version"] !== String(this.page.version)) return { error: "The page was published again just now. Run the command again." };
    return { url: shown(new URL(res.url)), got: res.got };
  }

  /** The answer for something the page asked for. The same file asked for at a second width is not fetched again. */
  async load(ask: Ask): Promise<Got | Refused> {
    if (ask.method !== "GET" && ask.method !== "HEAD") {
      // The page's own view beacon is not something it shows.
      if (!/\/cli\/artifacts\/view$/.test(ask.url.split("?")[0])) this.left.writes++;
      return { refused: "write" };
    }
    const key = `${ask.method} ${ask.url} ${ask.headers.accept ?? ""} ${ask.headers.origin ?? ""}`;
    let answer = this.held.get(key);
    if (!answer) {
      answer = this.follow(ask).then((r) => ("refused" in r ? r : r.got));
      this.held.set(key, answer);
      answer.then((r) => { if ("refused" in r && r.refused === "address") this.left.addresses++; }, () => {});
    }
    return answer;
  }

  /**
   * A second policy beside the answer's own. Sockets, workers and frames from
   * other sites answer to nothing here that could stop a write. It goes on
   * every answer, since any of them may be opened as a document in a frame;
   * one that isn't ignores it. A frame with no address of its own (srcdoc,
   * blob, data) takes over the policy of the document that made it.
   */
  private guarded(headers: Record<string, string>): Record<string, string> {
    const policy = `connect-src https:; worker-src 'none'; object-src 'none'; frame-src ${this.origins.pages} ${this.origins.convex} data: blob:; form-action 'none'; webrtc 'block'`;
    const own = headers["content-security-policy"];
    return { ...headers, "content-security-policy": own ? `${own}, ${policy}` : policy };
  }

  /** This page's keys, for one hop: only the page's own files get them, and no other host is told one. Null refuses the hop. */
  private keyed(u: URL): URL | null {
    const keys = Object.entries(this.page.keys).filter((kv): kv is [string, string] => !!kv[1]);
    if (underPage(u, this.page.slug, this.origins)) {
      const out = new URL(u);
      for (const [name, value] of keys) out.searchParams.set(name, value);
      return out;
    }
    let plain = u.href;
    try {
      plain = decodeURIComponent(u.href);
    } catch {
      // A stray % is no encoding; the address as written is what is checked.
    }
    return keys.some(([, value]) => plain.includes(value)) ? null : u;
  }

  private async follow(ask: Ask): Promise<{ url: string; got: Got } | Refused> {
    if (++this.asked > MAX_REQUESTS) return { refused: "failed" };
    let at = ask.url;
    for (let hop = 0; hop <= MAX_HOPS; hop++) {
      const u = publicHttps(at);
      const target = u && this.keyed(u);
      if (!u || !target) return { refused: "address" };
      const headers = Object.fromEntries(Object.entries(ask.headers).filter(([name]) => SENT.includes(name.toLowerCase())));
      try {
        const res = await this.fetchImpl(target.href, { method: ask.method, headers, redirect: "manual", signal: AbortSignal.timeout(FETCH_MS) });
        const next = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
        if (next) {
          await res.body?.cancel().catch(() => {});
          at = new URL(next, u).href;
          continue;
        }
        const body = await this.read(res);
        if (!body) return { refused: "failed" };
        const out: Record<string, string> = {};
        res.headers.forEach((value, name) => { if (!DROPPED.has(name.toLowerCase())) out[name.toLowerCase()] = value; });
        return { url: at, got: { status: res.status, headers: this.guarded(out), body } };
      } catch {
        return { refused: "failed" };
      }
    }
    return { refused: "failed" };
  }

  /** The body, or null once a file or the page as a whole is too large to hold. */
  private async read(res: Response): Promise<Uint8Array | null> {
    if (!res.body) return new Uint8Array();
    const parts: Uint8Array[] = [];
    let size = 0;
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      this.bytes += value.byteLength;
      if (size > MAX_FILE || this.bytes > MAX_ALL) {
        await reader.cancel().catch(() => {});
        return null;
      }
      parts.push(value);
    }
    const all = new Uint8Array(size);
    let i = 0;
    for (const p of parts) { all.set(p, i); i += p.byteLength; }
    return all;
  }
}

/** The strips a picture of `height` is cut into, each no taller than `tall`. */
export function strips(height: number, tall: number): Array<{ y: number; height: number }> {
  const out: Array<{ y: number; height: number }> = [];
  for (let y = 0; y < height; y += tall) out.push({ y, height: Math.min(tall, height - y) });
  return out;
}
