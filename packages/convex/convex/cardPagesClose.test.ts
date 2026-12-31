// `cast publish set <page> --team`: a page a decision already put out opens, from then on, for the people a new one opens
// for (lib/cardPages audienceChange), and `--public` puts it back.
import { expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { BODY, OPTIONS, type World, world } from "./cardPages.testkit";

setDefaultTimeout(120_000);

const set = async (w: World, slug: string, audience: "team" | "public" = "team", extra: Record<string, unknown> = {}) =>
  (await w.post("/cli/artifacts/audience", { slug, audience, ...extra })).body;

/** A decision whose page was published open, as every one was before pages started closed. */
async function old(w: World, kind: "team" | "personal" = "team") {
  const conv = await w.session(kind);
  const { slug } = await w.publish(conv, { access: undefined, source_path: `/w/${kind}.html` });
  const card = await w.askedBefore(conv, { report_slug: slug });
  expect((await w.serve(slug)).status).toBe(200);
  return { conv, slug, card };
}

test("closes every version at once, with no copy to be kept, for exactly the people a new page opens for", async () => {
  const w = await world();
  const { slug, conv } = await old(w);
  await w.publish(conv, { access: undefined, source_path: "/w/team.html", content: `${BODY}<p>v2</p>` });
  expect((await w.page(slug)).version).toBe(2);
  expect(await set(w, slug)).toMatchObject({ slug, result: "closed", gate: "none", teams: ["Studio"] });
  for (const query of ["", "?v=1", "?v=2", "?r=v1", "?meta=1", "?src=raw", "?diff=1..2"]) {
    const res = await w.serve(slug, query);
    expect([query, res.status, /public/.test(res.cache ?? ""), res.text.includes("Two swatches")]).toEqual([query, 403, false, false]);
  }
  const fresh = await w.card("team");
  for (const user of [w.owner, w.mate, w.admin, w.outsider]) expect(await w.opens(user, slug)).toBe(await w.opens(user, fresh.slug));
  expect([await w.opens(w.mate, slug), await w.opens(w.outsider, slug)]).toEqual([true, false]);
});

test("a dry run says who it would open for and changes nothing", async () => {
  const w = await world();
  const { slug, card } = await old(w);
  const before = await w.page(slug);
  expect(await set(w, slug, "team", { dry_run: true })).toMatchObject({ result: "would_close", teams: ["Studio"], decisions: [card.short_id], owner: "olive@example.test", last_viewed_at: null });
  expect(await w.page(slug)).toEqual(before);
});

test("closing and opening again each clear the copies held on the way to a reader; a dry run clears none", async () => {
  // The deployment that has an edge, and no secret to ask it with: each clear stays on its row and no request goes out.
  const saved = { site: process.env.CONVEX_SITE_URL, secret: process.env.EDGE_CLEAR_SECRET };
  process.env.CONVEX_SITE_URL = "https://convex.codecast.sh";
  delete process.env.EDGE_CLEAR_SECRET;
  try {
    const w = await world();
    const { slug } = await old(w);
    const clears = () => w.t.run(async (ctx: any) => (await ctx.db.query("page_clears").collect()).map((r: any) => [r.slug, r.seq]));
    await set(w, slug, "team", { dry_run: true });
    expect(await clears()).toEqual([]);
    await set(w, slug);
    expect(await clears()).toEqual([[slug, 1]]);
    await set(w, slug, "public");
    expect(await clears()).toEqual([[slug, 2]]);
  } finally {
    if (saved.site === undefined) delete process.env.CONVEX_SITE_URL;
    else process.env.CONVEX_SITE_URL = saved.site;
    if (saved.secret !== undefined) process.env.EDGE_CLEAR_SECRET = saved.secret;
  }
});

test("--public puts it back exactly as it stood, marked as opened on purpose", async () => {
  const w = await world();
  const { slug } = await old(w);
  const before = await w.page(slug);
  await set(w, slug);
  expect(await set(w, slug, "public")).toMatchObject({ result: "opened" });
  expect(await w.page(slug)).toEqual({ ...before, opened_on_purpose: true });
  expect(await set(w, slug, "public")).toMatchObject({ result: "already_open" });
});

test("someone the decision asks from another team keeps the page; a personal decision's page is its owner's", async () => {
  const w = await world();
  const { slug, card } = await old(w);
  await w.t.run((ctx: any) => ctx.db.patch(card.id, { asked_user_ids: [w.outsider] }));
  await set(w, slug);
  const reads = await w.as(w.outsider).query(api.artifacts.ownerUnlock, { slug });
  const fresh = await w.card("team");
  await w.t.run((ctx: any) => ctx.db.patch(fresh.id, { asked_user_ids: [w.outsider] }));
  expect(!!reads).toBe(!!(await w.as(w.outsider).query(api.artifacts.ownerUnlock, { slug: fresh.slug })));

  const own = await old(w, "personal");
  expect(await set(w, own.slug)).toMatchObject({ result: "closed", teams: [] });
  expect([await w.opens(w.owner, own.slug), await w.opens(w.mate, own.slug)]).toEqual([true, false]);
});

test("an answer's page closes with its decision, also once the session has ended and the decision is settled", async () => {
  const w = await world();
  const conv = await w.session("team");
  const { slug } = await w.publish(conv, { access: undefined });
  const card = await w.askedBefore(conv, { options: [{ ...OPTIONS[0], page_slug: slug }, OPTIONS[1]] });
  await w.t.run(async (ctx: any) => {
    await ctx.db.patch(card.id, { status: "answered", answer_index: 0, resolved_at: 5 });
    await ctx.db.patch(conv, { status: "completed" });
  });
  expect(await set(w, slug)).toMatchObject({ result: "closed", decisions: [card.short_id] });
  expect([await w.opens(w.mate, slug), await w.opens(w.outsider, slug)]).toEqual([true, false]);
});

test("what stays as it is: a page with its own lock, one no decision was asked with, a regulated one, one closed before, another account's", async () => {
  const w = await world();
  const conv = await w.session("team");
  const page = async (path: string, access?: Record<string, unknown>) => (await w.publish(conv, { source_path: path, access })).slug;
  const [password, email, plain, regulated, foreign] = [await page("/w/p.html", { password: "a word" }), await page("/w/e.html", { email_gate: true }), await page("/w/plain.html"), await page("/w/r.html"), await page("/w/f.html")];
  for (const slug of [password, email, regulated, foreign]) await w.askedBefore(conv, { report_slug: slug });
  await w.t.run(async (ctx: any) => {
    const row = (slug: string) => ctx.db.query("artifacts").withIndex("by_slug", (q: any) => q.eq("slug", slug)).first();
    await ctx.db.patch((await row(regulated))._id, { team_gate: w.team });
    await ctx.db.patch((await row(foreign))._id, { user_id: w.outsider });
  });
  const closed = (await w.card("team")).slug;
  for (const [slug, result] of [[password, "own_lock"], [email, "own_lock"], [plain, "no_decision"], [regulated, "regulated"], [closed, "already_closed"], [foreign, "not_found"], ["Zz99zz99Zz99", "not_found"]]) {
    const before = slug === "Zz99zz99Zz99" ? null : await w.page(slug);
    expect(await set(w, slug)).toMatchObject({ slug, result });
    if (before) expect(await w.page(slug)).toEqual(before);
  }
  expect((await set(w, foreign)).title).toBeUndefined();
  // A closed page is described by the decision it holds, not by a search.
  expect(await set(w, closed)).toMatchObject({ teams: ["Studio"], decisions: [expect.stringMatching(/^sd-/)] });
  await w.t.run(async (ctx: any) => {
    const row = await ctx.db.query("artifacts").withIndex("by_slug", (q: any) => q.eq("slug", closed)).first();
    await ctx.db.patch(row._id, { session_conversation_id: await ctx.db.insert("conversations", { user_id: w.owner, agent_type: "claude_code", session_id: "elsewhere", started_at: 1, updated_at: 1, message_count: 0, status: "active" }), session_short_id: undefined });
    const card = await ctx.db.get(row.card_gate[0]);
    await ctx.db.patch(card._id, { report_slug: undefined, options: [{ ...OPTIONS[0], page_slug: closed }, OPTIONS[1]] });
  });
  expect(await set(w, closed)).toMatchObject({ result: "already_closed", teams: ["Studio"], decisions: [expect.stringMatching(/^sd-/)] });
});

test("an older command line does not open it again, by publishing the file or asking with it, from its session or another", async () => {
  const w = await world();
  const { slug, conv } = await old(w);
  await set(w, slug);
  const other = await w.session("team");
  let n = 2;
  for (const from of [conv, other]) for (const content of [`${BODY}<p>v${n++}</p>`, undefined]) {
    // It sends no card_only at all.
    const again = await w.publish(from, { access: undefined, source_path: "/w/team.html", ...(content ? { content } : {}) });
    expect(again.card_only).toBe(true);
    // Another session gets a page of its own, closed as well.
    expect(again.slug === slug).toBe(from === conv);
    await w.ask(from, { report_slug: again.slug });
    for (const page of [slug, again.slug]) expect((await w.serve(page)).status).toBe(403);
  }
});

test("a decision's publish still leaves an open page open, unchanged or not", async () => {
  const w = await world();
  const { slug, conv } = await old(w);
  for (const content of [BODY, `${BODY}<p>v2</p>`]) expect(await w.publish(conv, { content, source_path: "/w/team.html" })).toMatchObject({ slug, card_only: false });
  expect((await w.serve(slug)).status).toBe(200);
});

test("a page keeps the newest twenty of its decisions, and says how many it left out", async () => {
  const w = await world();
  const { slug, conv, card } = await old(w);
  let last: { id: Id<"session_decisions"> } = card;
  for (let i = 0; i < 21; i++) last = await w.askedBefore(conv, { report_slug: slug, question: `Round ${i}?` });
  expect(await set(w, slug)).toMatchObject({ result: "closed", older_decisions: 2 });
  const { card_gate } = await w.page(slug);
  expect([card_gate.length, card_gate.at(-1), card_gate.includes(card.id)]).toEqual([20, last.id, false]);
});

test("a file another session published since still belongs to the decision of the session before", async () => {
  const w = await world();
  for (const named of [true, false]) {
    const [first, second] = [await w.session("team"), await w.session("team")];
    for (const [id, short_id] of [[first, named ? "jxfirst" : undefined], [second, `jxsecn${named}`]] as const) await w.t.run((ctx: any) => ctx.db.patch(id, { short_id }));
    const source_path = `/w/passed-on-${named}.html`;
    const { slug } = await w.publish(first, { source_path, access: undefined });
    const card = await w.askedBefore(first, { options: [{ ...OPTIONS[0], page_slug: slug }, OPTIONS[1]] });
    await w.publish(second, { source_path, access: undefined, content: `${BODY}<p>v2</p>` });
    expect((await w.page(slug)).session_conversation_id).toBe(second);
    // A session stored without a short id can't be looked up, and the row says one was missed.
    expect(await set(w, slug)).toMatchObject(named ? { result: "closed", decisions: [card.short_id], older_decisions: 0, sessions_not_found: 0 } : { result: "no_decision", sessions_not_found: 1 });
  }
});

test("a page whose team became regulated after it was published is left alone and says why, dry run and run alike", async () => {
  const w = await world();
  const { slug } = await old(w);
  await w.t.run((ctx: any) => ctx.db.patch(w.team, { policy: { regulated_data: true } }));
  const before = await w.page(slug);
  for (const extra of [{ dry_run: true }, {}]) expect(await set(w, slug, "team", extra)).toMatchObject({ result: "regulated_later" });
  expect(await w.page(slug)).toEqual(before);
});

test("the write judges the page as it stands then: a lock put on since is kept, and a page closed since is not called closed by this", async () => {
  const w = await world();
  const { slug } = await old(w);
  const { _id } = await w.page(slug);
  const write = async () => (await w.t.mutation(internal.artifacts.applyManage, { artifact_id: _id, audience: "team" })).page;
  await w.t.run((ctx: any) => ctx.db.patch(_id, { password_hash: "h" }));
  expect(await write()).toMatchObject({ skip: "own_lock", done: false });
  expect((await w.page(slug)).card_gate).toBeUndefined();
  await w.t.run((ctx: any) => ctx.db.patch(_id, { password_hash: undefined }));
  expect(await write()).toMatchObject({ skip: null, done: true });
  expect(await write()).toMatchObject({ skip: "already_closed", done: false });
});

test("an edit link given out while the page was open edits nothing once it is closed, and works again when it is opened", async () => {
  const w = await world();
  const conv = await w.session("team");
  const { slug } = await w.publish(conv, { access: { edit_mode: "link" }, source_path: "/w/linked.html" });
  await w.askedBefore(conv, { report_slug: slug });
  const { edit_key: key, owner_key: owner } = await w.page(slug);
  const edit = (k: string, text: string) => w.post("/cli/artifacts/edit", { slug, key: k, content: `${BODY}<p>${text}</p>` });
  expect(key).toBeTruthy();
  expect((await edit(key, "one")).body).toMatchObject({ version: 2 });

  expect((await set(w, slug)).result).toBe("closed");
  expect((await edit(key, "two")).status).toBe(403);
  expect((await w.page(slug)).version).toBe(2);
  expect((await edit(owner, "three")).body).toMatchObject({ version: 3 });

  expect((await set(w, slug, "public")).result).toBe("opened");
  expect((await edit(key, "four")).body).toMatchObject({ version: 4 });
});
