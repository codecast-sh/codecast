// POST /page { pass, widths, k? }: a published page as pictures
// (packages/shared/contracts/pageShot.ts). The caller names no address:
// Convex answers the pass with the page to draw, or refuses, before a browser
// starts. What the page may load is pageShotNet.ts.
import puppeteer, { type Browser, type BrowserWorker, type HTTPRequest, type Page } from "@cloudflare/puppeteer";
import { PAGE_SHOT_LIMITS, PAGE_SHOT_WORKER_PATH, pageShotWidths, type PageShotRequest, type PageShotResult, type PageShotStrip } from "../../../packages/shared/contracts/pageShot";
import { PageNet, strips, type Origins, type PageToDraw } from "./pageShotNet";

export interface ShotEnv {
  BROWSER: BrowserWorker;
  CONVEX_ORIGIN?: string;
  PAGES_ORIGIN?: string;
}

/** At most this wide, a page is drawn as on a phone: touch, and two pixels to a point. */
const PHONE = 500;
/** A strip's longest side in real pixels: what a model still reads at full size. */
const LONG_SIDE = 1560;
/** Encoded pictures one answer may hold. The worker has 128 MB for these, their JSON and the page's files (40 MB). */
const MAX_PICTURES = 20 * 1024 * 1024;

const json = (status: number, body: unknown, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra } });

export function validatePageRequest(body: unknown): PageShotRequest | string {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if (typeof b.pass !== "string" || b.pass.length < 8 || b.pass.length > 200) return "pass must be the one the CLI made";
  if (b.k !== undefined && (typeof b.k !== "string" || !b.k || b.k.length > 200)) return "k must be the page's password key";
  const widths = pageShotWidths(b.widths);
  return typeof widths === "string" ? widths : { pass: b.pass, widths, ...(b.k ? { k: b.k } : {}) };
}

type Drawn = Omit<PageShotResult, "version" | "seconds">;

/** Runs before any of the page's own script, in every frame: the ways out that are no request this worker can stop. */
const NO_SOCKETS = `for (const name of ["WebSocket", "WebSocketStream", "WebTransport", "RTCPeerConnection", "webkitRTCPeerConnection"]) { try { Object.defineProperty(globalThis, name, { value: undefined, configurable: false, writable: false }); } catch {} }`;
/** Down the whole page and back, so what loads or appears on scroll is there. */
const SCROLL = `(async () => { const end = () => Math.min(document.documentElement.scrollHeight, ${PAGE_SHOT_LIMITS.max_height}); for (let y = 0; y < end(); y += innerHeight) { scrollTo(0, y); await new Promise((r) => setTimeout(r, 60)); } scrollTo(0, 0); })()`;
const FRAMES_ELSEWHERE = (o: Origins) => `[...document.querySelectorAll("iframe[src]")].filter((f) => /^https?:/.test(f.src) && ![${JSON.stringify(o.pages)}, ${JSON.stringify(o.convex)}].includes(new URL(f.src).origin)).length`;

/** What a page still sends when it is left (pagehide, unload) has this long to be asked for and refused. */
const LEAVE_MS = 150;

/** Leave the page while its requests are still stopped and answered here. A page closed outright runs its goodbye handlers when nobody may be listening. */
export async function leave(page: Page): Promise<void> {
  await page.goto("about:blank", { timeout: 2_000 }).catch(() => {});
  await new Promise((r) => setTimeout(r, LEAVE_MS));
  await page.close().catch(() => {});
}

export async function drawPage(browser: Browser, target: PageToDraw, widths: number[], origins: Origins, deadline: number, net = new PageNet(target, origins)): Promise<Drawn> {
  const doc = await net.document(await browser.userAgent());
  if ("error" in doc) throw new ShotError(doc.error, 422);
  const out: Drawn = { pages: [], left_out: { writes: 0, addresses: 0, frames: 0 } };
  const left = () => deadline - Date.now();
  let held = 0;
  for (const width of widths) {
    const page = await browser.newPage();
    const phone = width <= PHONE;
    await page.evaluateOnNewDocument(NO_SOCKETS);
    await page.setViewport({ width, height: phone ? 844 : 900, deviceScaleFactor: phone ? 2 : 1, isMobile: phone, hasTouch: phone });
    page.on("dialog", (d) => void d.dismiss().catch(() => {}));
    page.on("popup", (p) => void p?.close().catch(() => {}));
    await page.setRequestInterception(true);
    let opened = false;
    const answer = async (r: HTTPRequest) => {
      if (/^(data|blob|about):/.test(r.url())) return r.continue();
      const top = r.isNavigationRequest() && r.frame() === page.mainFrame();
      if (top) {
        // The one page and nowhere else, whatever a script, a link or a refresh asks for.
        if (r.url() !== doc.url) return r.abort("blockedbyclient");
        opened = true;
        return r.respond({ status: 200, headers: doc.got.headers, body: doc.got.body as never });
      }
      if (r.resourceType() === "media") return r.abort("blockedbyclient");
      const got = await net.load({ method: r.method(), url: r.url(), headers: r.headers() });
      if ("refused" in got) return r.abort(got.refused === "failed" ? "failed" : "blockedbyclient");
      return r.respond({ status: got.status, headers: got.headers, body: got.body as never });
    };
    page.on("request", (r) => void answer(r).catch(() => {}));
    // A page still loading after this is drawn as far as it got, as a person would see it.
    await page.goto(doc.url, { waitUntil: "load", timeout: Math.min(20_000, Math.max(1_000, left() / 2)) }).catch((err) => {
      if (!opened) throw err;
    });
    await page.evaluate(SCROLL);
    await page.waitForNetworkIdle({ idleTime: 400, timeout: 4_000 }).catch(() => {});
    await page.evaluate("document.fonts.ready.then(() => new Promise((r) => setTimeout(r, 250)))");
    const full = (await page.evaluate("Math.max(document.documentElement.scrollHeight, innerHeight)")) as number;
    if (!out.pages.length) out.left_out.frames = (await page.evaluate(FRAMES_ELSEWHERE(origins))) as number;
    const height = Math.min(full, PAGE_SHOT_LIMITS.max_height);
    const done: PageShotStrip[] = [];
    for (const s of strips(height, phone ? LONG_SIDE / 2 : LONG_SIDE)) {
      if (held > MAX_PICTURES) break;
      const jpeg = (await page.screenshot({ type: "jpeg", quality: 88, encoding: "base64", clip: { x: 0, y: s.y, width, height: s.height } })) as string;
      held += jpeg.length;
      done.push({ width, y: s.y, height: s.height, jpeg_base64: jpeg });
    }
    const drawn = done.reduce((sum, s) => sum + s.height, 0);
    out.pages.push({ width, height: full, cut: drawn < full, strips: done });
    await leave(page);
  }
  out.left_out.writes = net.left.writes;
  out.left_out.addresses = net.left.addresses;
  return out;
}

class ShotError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (s: string) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));

/** The part of a worker's context used here: it keeps a drawing going for a while after its caller has hung up. */
export type Keeps = { waitUntil(work: Promise<unknown>): void };
type Deps = { fetch?: typeof fetch; launch?: () => Promise<Browser>; draw?: typeof drawPage };

export async function handlePage(request: Request, env: ShotEnv, ctx: Keeps, deps: Deps = {}): Promise<Response> {
  const req = validatePageRequest(await request.json().catch(() => null));
  if (typeof req === "string") return json(400, { error: req });
  const origins: Origins = { convex: env.CONVEX_ORIGIN || "https://convex.codecast.sh", pages: env.PAGES_ORIGIN || "https://a.codecast.sh" };
  const receipt = hex(crypto.getRandomValues(new Uint8Array(24)));
  const convex = async (body: Record<string, unknown>) => {
    const res = await (deps.fetch ?? fetch)(`${origins.convex}${PAGE_SHOT_WORKER_PATH}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pass: req.pass, ...body }) });
    return res.ok ? ((await res.json()) as any) : null;
  };
  const admitted = await convex({ op: "admit", receipt_hash: await sha256(receipt), ...(req.k ? { k: req.k } : {}) }).catch(() => null);
  if (!admitted) return json(503, { error: "The request could not be checked; try again." });
  if (!admitted.ok) {
    const wait = admitted.reason === "busy" || admitted.reason === "budget";
    return json(wait ? 429 : 403, { error: admitted.message, reason: admitted.reason, ...(admitted.retry_at ? { retry_at: admitted.retry_at } : {}) });
  }

  // The browser is closed and its time reported even when nobody waits for the pictures any more. Cloudflare gives that
  // 30 seconds; what is cut off then ends at the browser's idle limit, and the time held covers both (PAGE_SHOT_LIMITS).
  const work = drawAdmitted(admitted, req.widths, env, origins, deps, (seconds) => convex({ op: "settle", receipt, seconds }));
  ctx.waitUntil(work);
  return work;
}

async function drawAdmitted(admitted: PageToDraw, widths: number[], env: ShotEnv, origins: Origins, deps: Deps, settle: (seconds: number) => Promise<unknown>): Promise<Response> {
  const start = Date.now();
  let browser: Browser | undefined;
  let over: ReturnType<typeof setTimeout> | undefined;
  const seconds = () => (Date.now() - start) / 1000;
  try {
    browser = await (deps.launch ?? (() => puppeteer.launch(env.BROWSER)))();
    const target: PageToDraw = { slug: admitted.slug, version: admitted.version, keys: admitted.keys };
    const late = new Promise<never>((_, no) => { over = setTimeout(() => no(new ShotError("The page took too long to draw", 504)), start + PAGE_SHOT_LIMITS.draw_ms - Date.now()); });
    const drawn = await Promise.race([(deps.draw ?? drawPage)(browser, target, widths, origins, start + PAGE_SHOT_LIMITS.draw_ms), late]);
    return json(200, { version: target.version, seconds: Math.round(seconds() * 10) / 10, ...drawn } satisfies PageShotResult);
  } catch (err) {
    if (err instanceof ShotError) return json(err.status, { error: err.message });
    const message = err instanceof Error ? err.message : String(err);
    if (/rate limit|429|too many/i.test(message)) return json(429, { error: "Every browser is busy; try again in a minute.", reason: "busy" });
    return json(502, { error: `The page could not be drawn: ${message}` });
  } finally {
    clearTimeout(over);
    // A drawing that failed or ran out of time still has its page open.
    const opened = browser?.pages().then((pages) => Promise.all(pages.map(leave))).catch(() => {});
    await Promise.race([opened, new Promise((r) => setTimeout(r, 3_000))]);
    await browser?.close().catch(() => {});
    await settle(seconds()).catch(() => null);
  }
}
