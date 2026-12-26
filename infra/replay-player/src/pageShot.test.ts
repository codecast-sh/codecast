import { describe, expect, test } from "bun:test";
import { PAGE_SHOT_LIMITS, PAGE_SHOT_WORKER_PATH } from "../../../packages/shared/contracts/pageShot";
import worker from "./worker";
import { drawPage, handlePage, validatePageRequest, type ShotEnv } from "./pageShot";
import { PageNet } from "./pageShotNet";

const env = { BROWSER: {} } as ShotEnv;
const O = { pages: "https://a.codecast.sh", convex: "https://convex.codecast.sh" };
const post = (body: unknown) => new Request("https://replay.codecast.sh/page", { method: "POST", body: JSON.stringify(body) });
const ADMITTED = { ok: true, slug: "abc", version: 4, keys: { k: "secret-k" } };

/** Convex as the worker sees it, and what it was told. */
function convex(admit: unknown) {
  const told: any[] = [];
  const fetch = (async (url: string, init: any) => {
    expect(url).toBe(`${O.convex}${PAGE_SHOT_WORKER_PATH}`);
    const body = JSON.parse(init.body);
    told.push(body);
    return Response.json(body.op === "admit" ? admit : { ok: true });
  }) as unknown as typeof globalThis.fetch;
  return { told, fetch };
}
function browser() {
  const it = { closed: 0, pages: async () => [], close: async () => { it.closed++; } };
  return it as any;
}
const DRAWN = { pages: [], left_out: { writes: 0, addresses: 0, frames: 0 } };

/** A worker's context: what it was asked to keep alive. */
function context() {
  const kept: Promise<unknown>[] = [];
  return { kept, waitUntil: (p: Promise<unknown>) => void kept.push(p) };
}

describe("the request", () => {
  test("names a pass and widths, never an address", () => {
    expect(validatePageRequest({ pass: "p".repeat(40), widths: [390, 390, 1280], url: "https://evil.example.org" })).toEqual({ pass: "p".repeat(40), widths: [390, 1280] });
    for (const bad of [null, {}, { pass: "short", widths: [390] }, { pass: "p".repeat(40), widths: [] }, { pass: "p".repeat(40), widths: [10] }, { pass: "p".repeat(40), widths: [390, 1, 2, 3] }, { pass: "p".repeat(40), widths: [390], k: 5 }]) {
      expect(typeof validatePageRequest(bad)).toBe("string");
    }
  });

  test("is a POST, and no other site's page may read the answer", async () => {
    expect((await worker.fetch(new Request("https://replay.codecast.sh/page"), env as any, context())).status).toBe(405);
    const res = await worker.fetch(new Request("https://replay.codecast.sh/page", { method: "POST", body: "{}" }), env as any, context());
    expect(res.status).toBe(400);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("before a browser starts", () => {
  test("a refusal is passed on and nothing is launched", async () => {
    for (const [reason, status] of [["password", 403], ["not_found", 403], ["budget", 429]] as const) {
      const c = convex({ ok: false, reason, message: "No.", ...(reason === "budget" ? { retry_at: 9 } : {}) });
      const res = await handlePage(post({ pass: "p".repeat(40), widths: [390] }), env, context(), { fetch: c.fetch, launch: async () => { throw new Error("launched"); } });
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ error: "No.", reason, ...(reason === "budget" ? { retry_at: 9 } : {}) } as any);
      expect(c.told.map((t) => t.op)).toEqual(["admit"]);
    }
  });

  test("an unreachable check draws nothing", async () => {
    const res = await handlePage(post({ pass: "p".repeat(40), widths: [390] }), env, context(), { fetch: (async () => { throw new Error("down"); }) as any, launch: async () => { throw new Error("launched"); } });
    expect(res.status).toBe(503);
  });
});

describe("the browser", () => {
  test("is closed and its seconds reported, with a receipt only the worker had, drawn or not", async () => {
    for (const [draw, status] of [[async () => DRAWN, 200], [async () => { throw new Error("crashed"); }, 502]] as const) {
      const c = convex(ADMITTED);
      const b = browser();
      const res = await handlePage(post({ pass: "p".repeat(40), widths: [390], k: "secret-k" }), env, context(), { fetch: c.fetch, launch: async () => b, draw: draw as any });
      expect(res.status).toBe(status);
      const text = await res.text();
      expect(text).not.toContain("secret-k");
      expect(b.closed).toBe(1);
      const [admit, settle] = c.told;
      expect(admit).toMatchObject({ op: "admit", k: "secret-k" });
      expect(settle.op).toBe("settle");
      expect(settle.seconds).toBeNumber();
      expect(admit.receipt_hash).toBe(new Bun.CryptoHasher("sha256").update(settle.receipt).digest("hex"));
      expect(text).not.toContain(settle.receipt);
    }
  });
});

test("a caller that hangs up leaves no browser behind: the drawing is kept alive, and a page still open is left before the browser closes", async () => {
  const c = convex(ADMITTED);
  const steps: string[] = [];
  const page = { goto: async (url: string) => { steps.push(url); }, close: async () => { steps.push("page closed"); } };
  const b = { pages: async () => [page], close: async () => { steps.push("browser closed"); } } as any;
  const ctx = context();
  // Nobody reads the answer: only the context waits.
  void handlePage(post({ pass: "p".repeat(40), widths: [390] }), env, ctx, { fetch: c.fetch, launch: async () => b, draw: (async () => { throw new Error("crashed"); }) as any });
  await new Promise((r) => setTimeout(r, 20));
  expect(ctx.kept).toHaveLength(1);
  await ctx.kept[0];
  expect(steps).toEqual(["about:blank", "page closed", "browser closed"]);
  expect(c.told.at(-1).op).toBe("settle");
});

test("the time held covers a drawing and the browser's idle minute after it", () => {
  expect(PAGE_SHOT_LIMITS.reserved_s * 1000).toBeGreaterThanOrEqual(PAGE_SHOT_LIMITS.draw_ms + 60_000);
});

/** A browser with one page that only knows what drawPage asks of it. */
function fakeBrowser(height: number) {
  const handlers: Record<string, (x: any) => void> = {};
  const main = {};
  const seen: any = { shots: [], viewports: [], scripts: [], asked: [] };
  const ask = (url: string, more: any = {}) => new Promise<any>((done) => handlers.request({
    url: () => url, method: () => more.method ?? "GET", headers: () => ({}), resourceType: () => more.type ?? "image",
    isNavigationRequest: () => !!more.nav, frame: () => (more.frame ?? main),
    abort: async (why: string) => done({ aborted: why }), continue: async () => done({ continued: true }), respond: async (r: any) => done(r),
  }));
  const page = {
    evaluateOnNewDocument: async (s: string) => { seen.scripts.push(s); },
    setViewport: async (v: any) => { seen.viewports.push(v); },
    on: (name: string, f: any) => { handlers[name] = f; },
    setRequestInterception: async () => {}, mainFrame: () => main, waitForNetworkIdle: async () => {}, close: async () => { seen.closed = true; },
    goto: async (url: string) => { if (url === "about:blank") return void (await seen.leaving?.(ask)); seen.asked.push([url, await ask(url, { nav: true })]); await seen.during?.(ask); },
    evaluate: async (s: string) => (s.includes("Math.max(document") ? height : s.includes("iframe[src]") ? 1 : undefined),
    screenshot: async (o: any) => { seen.shots.push(o); return "abcd"; },
  };
  return { seen, browser: { userAgent: async () => "Chrome", newPage: async () => page } as any };
}
const pageNet = () => new PageNet({ slug: "abc", version: 4, keys: { k: "secret-k" } }, O, async () => new Response("<p>hi", { headers: { "X-Cast-Version": "4" } }));
const draw = (b: any, widths: number[]) => drawPage(b, { slug: "abc", version: 4, keys: { k: "secret-k" } }, widths, O, Date.now() + 45_000, pageNet());

describe("drawing", () => {
  test("the browser gets one address, without its key, and cannot be led off it", async () => {
    const { seen, browser } = fakeBrowser(500);
    const got: any = {};
    seen.during = async (ask: any) => {
      got.away = await ask("https://evil.example.org/", { nav: true });
      got.other = await ask("https://a.codecast.sh/other", { nav: true });
      got.again = await ask("https://a.codecast.sh/abc?r=v4", { nav: true });
      got.video = await ask("https://cdn.example.org/v.mp4", { type: "media" });
      got.write = await ask("https://cdn.example.org/", { method: "POST" });
      got.data = await ask("data:image/png;base64,AA");
      got.image = await ask("https://cdn.example.org/a.png");
    };
    const out = await draw(browser, [390]);
    expect(seen.asked[0][0]).toBe("https://a.codecast.sh/abc?r=v4");
    expect(seen.asked[0][1].status).toBe(200);
    for (const name of ["away", "other", "video", "write"]) expect(got[name].aborted).toBeString();
    expect(got.again.status).toBe(200);
    expect(got.data.continued).toBe(true);
    expect(got.image.status).toBe(200);
    expect(seen.scripts[0]).toContain("WebSocket");
    expect(out.left_out).toEqual({ writes: 1, addresses: 0, frames: 1 });
  });

  test("what the page sends as it is left is still refused, and only then is it closed", async () => {
    const { seen, browser } = fakeBrowser(500);
    seen.leaving = async (ask: any) => { seen.goodbye = [seen.closed, await ask("https://cdn.example.org/beacon", { method: "POST", type: "ping" })]; };
    const out = await draw(browser, [390]);
    expect(seen.goodbye).toEqual([undefined, { aborted: "blockedbyclient" }]);
    expect(seen.closed).toBe(true);
    expect(out.left_out.writes).toBe(1);
  });

  test("a page of its own in a frame gets the second policy too", async () => {
    const { seen, browser } = fakeBrowser(500);
    let framed: any;
    seen.during = async (ask: any) => { framed = await ask("https://a.codecast.sh/other", { nav: true, frame: {}, type: "document" }); };
    await draw(browser, [390]);
    for (const answer of [seen.asked[0][1], framed]) for (const rule of ["worker-src 'none'", "object-src 'none'", "frame-src https://a.codecast.sh"]) expect(answer.headers["content-security-policy"]).toContain(rule);
  });

  test("the whole page at each width, in strips that keep their size, and it says when it stopped short", async () => {
    const { seen, browser } = fakeBrowser(1700);
    const out = await draw(browser, [390, 1280]);
    expect(seen.viewports.map((v: any) => [v.width, v.deviceScaleFactor, v.isMobile])).toEqual([[390, 2, true], [1280, 1, false]]);
    expect(out.pages.map((p) => [p.width, p.height, p.cut, p.strips.map((s) => s.height)])).toEqual([[390, 1700, false, [780, 780, 140]], [1280, 1700, false, [1560, 140]]]);
    const long = await draw(fakeBrowser(PAGE_SHOT_LIMITS.max_height + 1).browser, [1280]);
    expect(long.pages[0].cut).toBe(true);
  });
});
