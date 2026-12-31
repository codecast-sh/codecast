// A page's held copies are cleared when its access changes. The real publish,
// manage and serve routes run behind the real edge worker, with Cloudflare
// itself played by infra/artifact-edge/edge.testkit.js: a page is opened at
// two locations at every kind of address, changed, and opened again.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { gateTrialPages } from "./lib/trialDecision";
import { clearHeldCopies, HELD_BOUND_MS, patchPageAccess } from "./lib/heldCopies";
// @ts-expect-error a plain ES module without types
import { makeEdge } from "../../../infra/artifact-edge/edge.testkit.js";

setDefaultTimeout(120_000);

const SITE = "https://convex.codecast.sh";
const saved = { fetch: globalThis.fetch, caches: globalThis.caches, now: Date.now, error: console.error, site: process.env.CONVEX_SITE_URL, secret: process.env.EDGE_CLEAR_SECRET };
let t: any;
let edge: any;
let owner: Id<"users">;
let ahead: number;
let asked: string[][];
let sent: unknown[];
let logged: string[];

beforeEach(async () => {
  ahead = 0;
  asked = [];
  sent = [];
  logged = [];
  Date.now = () => saved.now() + ahead;
  console.error = (...args: unknown[]) => void logged.push(args.join(" "));
  process.env.CONVEX_SITE_URL = SITE;
  process.env.EDGE_CLEAR_SECRET = "clear-secret";
  t = convexTest(schema, allModules);
  const origin = async (url: string) => t.fetch(url.slice(SITE.length), { method: "GET", redirect: "manual" });
  edge = makeEdge(origin);
  globalThis.fetch = (async (url: any, init: any) => {
    if (String(url) !== "https://a.codecast.sh/_clear") return edge.fetch(url, init);
    sent.push(JSON.parse(init.body));
    asked.push(JSON.parse(init.body).slugs);
    return edge.at("IAD", "/_clear", init);
  }) as typeof fetch;
  await t.run(async (ctx: any) => {
    owner = await ctx.db.insert("users", { name: "Ada", email: "ada@acme.dev" });
    await ctx.db.insert("api_tokens", { user_id: owner, token_hash: await hashToken("tok"), name: "mac", created_at: 1, last_used_at: 1 });
  });
});
afterEach(async () => {
  await quiet();
  Object.assign(globalThis, { fetch: saved.fetch, caches: saved.caches });
  Date.now = saved.now;
  console.error = saved.error;
  for (const [name, value] of [["CONVEX_SITE_URL", saved.site], ["EDGE_CLEAR_SECRET", saved.secret]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

/** Let what was scheduled to run about now run. */
async function quiet() {
  await new Promise((resolve) => setTimeout(resolve, 350));
  await t.finishInProgressScheduledFunctions();
  await edge.settle();
}
const post = async (route: string, body: Record<string, unknown>) =>
  (await t.fetch(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const publish = async (body: string, extra: Record<string, unknown> = {}) => {
  const files = { "index.html": `<!doctype html><title>Sample</title><p>${body}</p>`, "notes.txt": `file of ${body}` };
  const res = await post("/cli/artifacts/publish", {
    api_token: "tok", title: "Sample", kind: "bundle", source_path: "/w/sample",
    files: Object.entries(files).map(([path, text]) => ({ path, content_b64: btoa(text) })), ...extra,
  });
  expect(res.error).toBeUndefined();
  return { slug: res.slug as string, owner_key: String(res.manage_url).split("#o=")[1] };
};
const addresses = (slug: string) => [
  `/${slug}/`, `/${slug}/?v=1`, `/${slug}/?r=v2`, `/${slug}/?raw=1`, `/${slug}/?src=raw`, `/${slug}/?diff=1..2`, `/${slug}/notes.txt`, `/${slug}/_v/1/notes.txt`,
];
const PLACES = ["PDX", "FRA"];
const open = async (place: string, path: string) => {
  const res: Response = await edge.at(place, path);
  return { status: res.status, state: res.headers.get("X-Edge-Cache"), text: await res.text() };
};
/** A page of two versions, every address of it held at both locations. */
async function heldPage() {
  await publish("alpha words");
  const page = await publish("beta words");
  await quiet();
  for (const place of PLACES) for (const path of addresses(page.slug)) {
    expect(await open(place, path)).toMatchObject({ status: 200, state: "MISS", text: expect.stringMatching(/(alpha|beta) words/) });
    expect((await open(place, path)).state).toBe("HIT");
  }
  return page;
}
async function expectClosed(slug: string) {
  for (const place of PLACES) for (const path of addresses(slug)) {
    const got = await open(place, path);
    expect([place, path, got.state]).toEqual([place, path, "MISS"]);
    expect(got.text).not.toMatch(/(alpha|beta) words/);
  }
}
const manage = (page: { slug: string; owner_key: string }, set: Record<string, unknown>) =>
  post("/cli/artifacts/manage", { slug: page.slug, owner_key: page.owner_key, set }).then((r) => expect(r.error).toBeUndefined());
const rowOfIn = (ctx: any, slug: string) => ctx.db.query("artifacts").withIndex("by_slug", (q: any) => q.eq("slug", slug)).first();
const rowOf = (slug: string) => t.run((ctx: any) => rowOfIn(ctx, slug));
const waiting = () => t.run((ctx: any) => ctx.db.query("page_clears").collect());

describe("an access change clears every address of the page, in every location", () => {
  const changes: Record<string, (page: { slug: string; owner_key: string }) => Promise<unknown>> = {
    "a password from the page": (page) => manage(page, { password: "sample-pass" }),
    "a password on an unchanged republish": () => publish("beta words", { access: { password: "sample-pass" } }),
    "a password with a new version": () => publish("beta words, again", { access: { password: "sample-pass" } }),
    "an email gate": (page) => manage(page, { email_gate: true }),
    "a team gate": async (page) => {
      const team = await t.run(async (ctx: any) => {
        const id = await ctx.db.insert("teams", { name: "Clinic", invite_code: "CLINIC12", created_at: 1 });
        await ctx.db.insert("team_memberships", { user_id: owner, team_id: id, role: "admin", joined_at: 1 });
        return id;
      });
      await t.mutation(internal.artifacts.applyManage, { artifact_id: (await rowOf(page.slug))._id, set: { team_gate: team } });
    },
    "being kept to its card's team": (page) => t.mutation(async (ctx: any) => patchPageAccess(ctx, await rowOfIn(ctx, page.slug), { card_gate: [] })),
    "a trial's page password": (page) => t.mutation(async (ctx: any) => {
      const project = await ctx.db.insert("projects", { title: "Trial", user_id: owner, created_at: 1, updated_at: 1 } as any);
      await gateTrialPages(ctx, { _id: project, line_trial: { page_password: "sample-pass" } } as any, [page.slug], Date.now());
    }),
    "an expiry that has passed": async (page) => t.mutation(internal.artifacts.applyManage, { artifact_id: (await rowOf(page.slug))._id, set: { expires_at: Date.now() - 1 } }),
    "unpublishing from the CLI": (page) => t.mutation(api.artifacts.deleteFromCLI, { api_token: "tok", target: page.slug }),
    "deleting in the app": (page) => t.withIdentity({ subject: `${owner}|session` }).mutation(api.artifacts.deleteForWeb, { slug: page.slug }),
  };
  for (const [name, change] of Object.entries(changes)) {
    test(name, async () => {
      const page = await heldPage();
      await change(page);
      await quiet();
      await expectClosed(page.slug);
      expect([asked, await waiting(), logged]).toEqual([[[page.slug]], [], []]);
    });
  }

  test("taking a gate off clears too", async () => {
    const page = await heldPage();
    await manage(page, { password: "sample-pass" });
    await quiet();
    expect((await open("PDX", `/${page.slug}/`)).text).not.toContain("beta words");
    await manage(page, { password: null });
    await quiet();
    expect((await open("PDX", `/${page.slug}/`)).text).toContain("beta words");
  });

  test("opening a page that was kept to its card's team clears too", async () => {
    const page = await publish("beta words", { access: { card_only: true } });
    expect((await rowOf(page.slug)).card_gate).toEqual([]);
    await quiet();
    expect(asked).toEqual([]);
    await manage(page, { card_only: false });
    await quiet();
    expect(asked).toEqual([[page.slug]]);
    expect((await open("PDX", `/${page.slug}/`)).text).toContain("beta words");
  });

  test("an expiry closes every address at its moment, with no clear then", async () => {
    const page = await heldPage();
    await manage(page, { expires_in_ms: 3600_000 });
    await quiet();
    const calls = asked.length;
    ahead = 3600_000 - 30_000;
    for (const path of addresses(page.slug)) expect((await open("PDX", path)).status).toBe(200);
    ahead = 3600_000 + 1_000;
    for (const path of addresses(page.slug)) expect(await open("PDX", path)).toMatchObject({ status: 410, state: "MISS" });
    expect(asked).toHaveLength(calls);
  });
});

describe("asking the edge", () => {
  test("changes to one page close together are one clear; a change that touches no reader is none", async () => {
    const page = await publish("alpha words");
    await quiet();
    expect(asked).toEqual([]);
    await manage(page, { title: "Renamed", comments: false });
    await manage(page, { password: "one" });
    await manage(page, { password: "two" });
    await manage(page, { email_gate: true });
    await quiet();
    expect([asked, edge.purges]).toEqual([[[page.slug]], [[`page-${page.slug}`]]]);
  });

  test("changing one page names only that page to the edge, also when it is tried again", async () => {
    const page = await publish("alpha words");
    const other = await publish("gamma words", { force_new: true, source_path: "/w/other" });
    expect(other.slug).not.toBe(page.slug);
    await quiet();
    await open("PDX", `/${other.slug}/`);
    const purge = { url: "https://api.cloudflare.com/client/v4/zones/zone1/purge_cache", method: "POST", body: { tags: [`page-${page.slug}`] } };
    edge.purgeAnswer = () => Response.json({ success: false, errors: [] }, { status: 403 });
    await manage(page, { password: "sample-pass" });
    await quiet();
    expect([sent, edge.apiCalls]).toEqual([[{ slugs: [page.slug] }], [purge]]);
    edge.purgeAnswer = null;
    await new Promise((resolve) => setTimeout(resolve, 800));
    await quiet();
    expect([sent, edge.apiCalls]).toEqual([[{ slugs: [page.slug] }, { slugs: [page.slug] }], [purge, purge]]);
    expect((await open("PDX", `/${other.slug}/`)).state).toBe("HIT");
  });

  test("a clear that fails says why, is tried again, and then lands", async () => {
    const page = await heldPage();
    edge.purgeAnswer = () => Response.json({ success: false, errors: [{ code: 971, message: "slow down" }] }, { status: 429 });
    await manage(page, { password: "sample-pass" });
    await quiet();
    const status = await t.query(internal.pageClears.status, {});
    expect(status.waiting).toEqual([{ slug: page.slug, requested_at: expect.any(String), attempts: 1, last_error: expect.stringContaining("Purge refused (429): 971 slow down") }]);
    expect(logged.join()).toContain("1 page(s) not cleared: Edge 429");
    edge.purgeAnswer = null;
    await new Promise((resolve) => setTimeout(resolve, 800));
    await quiet();
    await expectClosed(page.slug);
    expect(await waiting()).toEqual([]);
  });

  test("a change made while a clear is on its way gets its own", async () => {
    const page = await publish("alpha words");
    await manage(page, { email_gate: true });
    ahead = 300;
    const claimed = await t.mutation(internal.pageClears.claim, {});
    expect(claimed).toHaveLength(1);
    await manage(page, { password: "sample-pass" });
    await t.mutation(internal.pageClears.settle, { claimed });
    expect(await waiting()).toHaveLength(1);
    await quiet();
    expect(await waiting()).toEqual([]);
    expect(asked).toEqual([[page.slug]]);
  });

  test("a run that died is picked up again", async () => {
    const page = await publish("alpha words");
    await manage(page, { email_gate: true });
    ahead = 300;
    await t.mutation(internal.pageClears.claim, {});
    await quiet();
    expect([asked, (await waiting()).length]).toEqual([[], 1]);
    ahead = 30_000;
    await t.mutation(internal.pageClears.sweep, {});
    await quiet();
    expect([asked, await waiting()]).toEqual([[[page.slug]], []]);
  });

  test("without the secret a change is recorded once and never tried again", async () => {
    delete process.env.EDGE_CLEAR_SECRET;
    const page = await publish("alpha words");
    await manage(page, { password: "sample-pass" });
    await quiet();
    expect((await rowOf(page.slug)).password_hash).toBeDefined();
    expect(await t.query(internal.pageClears.status, {})).toEqual({ waiting: [], given_up: [{ slug: page.slug, requested_at: expect.any(String), attempts: 1, last_error: "EDGE_CLEAR_SECRET is not set" }] });
    await t.mutation(internal.pageClears.sweep, {});
    await quiet();
    expect([asked, logged.length, (await waiting()).length]).toEqual([[], 1, 1]);
  });

  test("many pages in one change share one run, a hundred to a request, whether or not it works", async () => {
    const slugs = Array.from({ length: 250 }, (_, i) => `sample${String(i).padStart(6, "0")}`);
    const runs = () => t.run((ctx: any) => ctx.db.system.query("_scheduled_functions").collect()).then((all: any[]) => all.filter((f) => f.name.startsWith("pageClears")).length);
    // A mutation's clock stands still on Convex.
    const change = async () => {
      const [now, at] = [Date.now, Date.now()];
      Date.now = () => at;
      await t.mutation(async (ctx: any) => { for (const slug of slugs) await clearHeldCopies(ctx, slug); });
      Date.now = now;
    };
    await change();
    expect(await runs()).toBe(1);
    await quiet();
    expect([asked.map((a) => a.length), await waiting(), await runs()]).toEqual([[100, 100, 50], [], 1]);
    asked.length = 0;
    delete process.env.EDGE_CLEAR_SECRET;
    await change();
    await quiet();
    expect([asked, await runs(), (await waiting()).filter((r: any) => r.due_at !== undefined)]).toEqual([[], 2, []]);
  });

  test("an edge that knows no clears is asked only while a copy can live", async () => {
    globalThis.fetch = (async () => new Response("Method not allowed", { status: 405 })) as any;
    const page = await publish("alpha words");
    await manage(page, { password: "sample-pass" });
    await quiet();
    expect((await t.query(internal.pageClears.status, {})).waiting).toMatchObject([{ slug: page.slug, last_error: "Edge 405: Method not allowed" }]);
    ahead = HELD_BOUND_MS + 60_000;
    await t.action(internal.pageClears.drain, {});
    expect(await t.query(internal.pageClears.status, {})).toMatchObject({ waiting: [], given_up: [{ slug: page.slug }] });
    ahead += 8 * 24 * 3600_000;
    await t.mutation(internal.pageClears.sweep, {});
    expect(await waiting()).toEqual([]);
  });

  test("a deployment with no edge asks nobody", async () => {
    process.env.CONVEX_SITE_URL = "https://self.hosted.example";
    const page = await publish("alpha words");
    await manage(page, { password: "sample-pass" });
    await quiet();
    expect([asked, await waiting()]).toEqual([[], []]);
  });
});
