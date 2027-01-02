// The server closes the open pages a decision takes up when it is posted (lib/cardPageClose), and the key its readers
// open them with reads those pages only, and ends.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { formatDecisionAnswer } from "@codecast/shared/contracts";
import { OPTIONS, TITLE, type World, world } from "./cardPages.testkit";
import { closedPagesNote, composerSendContent } from "./sendAttribution";
import { takeCardPages } from "./lib/cardPageClose";
import { redactSecrets } from "./redact";
import { readVerdictCore, registerReadersCore } from "./decisionReaders";

setDefaultTimeout(120_000);

const HOUR = 3_600_000;
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const said = (w: World, conv: Id<"conversations">): Promise<string[]> =>
  w.t.run(async (ctx: any) => (await ctx.db.query("pending_messages").collect()).filter((m: any) => m.conversation_id === conv).map((m: any) => String(m.content)));
const status = async (w: World, slug: string, query = "") => (await w.serve(slug, query)).status;
const patchPage = (w: World, slug: string, patch: Record<string, unknown>) => w.t.run(async (ctx: any) => ctx.db.patch((await ctx.db.query("artifacts").withIndex("by_slug", (q: any) => q.eq("slug", slug)).first())._id, patch));
/** A page as a cast that asks for no closing, or a plain `cast publish`, puts it out. */
const openPage = async (w: World, conv: Id<"conversations">, path = "/w/open.html", age = 0) => {
  const made = await w.publish(conv, { source_path: path, access: undefined });
  if (age) await patchPage(w, made.slug, { created_at: Date.now() - age });
  expect(await status(w, made.slug)).toBe(200);
  return made;
};
const edit = async (w: World, id: string, changes: Record<string, unknown>) => {
  const res = await w.post("/cli/decide", { action: "edit", decision_id: String(id), ...changes });
  expect(res.body.error).toBeUndefined();
  return res.body;
};
/** Two reader sessions of the asker, seated on the card's version. */
const seat = (w: World, conv: Id<"conversations">, decision_id: string, version = 1): Promise<string[]> =>
  w.t.run(async (ctx: any) => {
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) ids.push(String(await ctx.db.insert("conversations", { user_id: w.owner, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: 1, updated_at: 1, message_count: 0, status: "active", parent_conversation_id: conv, is_subagent: true })));
    const res = await registerReadersCore(ctx, { userId: w.owner }, { decision_id, session_id: String(conv), version, readers: [{ angle: "cold", session: ids[0] }, { angle: "record", session: ids[1] }] });
    expect(res.error).toBeUndefined();
    return ids;
  });
const verdict = (w: World, decision_id: string, reader: string, word: string) =>
  w.t.run(async (ctx: any) => {
    const res = await readVerdictCore(ctx, { userId: w.owner }, { decision_id, session_id: reader, verdict: word, findings: "seen" });
    expect(res.error).toBeUndefined();
  });

describe("posting a decision", () => {
  test("closes its open report and answers' pages, however long they were open, for the people a page of its own opens for", async () => {
    const w = await world();
    const conv = await w.session("team");
    const [report, option] = [await openPage(w, conv, "/w/a.html", 30 * 24 * HOUR), await openPage(w, conv, "/w/b.html")];
    const card = await w.ask(conv, { report_slug: report.slug, options: [{ ...OPTIONS[0], page_slug: option.slug }, OPTIONS[1]] });
    expect((card as any).open_pages).toBeUndefined();
    for (const { slug } of [report, option]) {
      expect(await status(w, slug)).toBe(403);
      expect([await w.opens(w.owner, slug), await w.opens(w.mate, slug), await w.opens(w.outsider, slug)]).toEqual([true, true, false]);
      expect((await w.page(slug)).card_gate).toEqual([card.id]);
    }
  });

  test("leaves a page alone that was opened on purpose, each way there is, until it is closed on purpose", async () => {
    const w = await world();
    const conv = await w.session("team");
    const ways: Array<(slug: string, owner_key: string) => Promise<unknown>> = [
      (_slug, _key) => w.publish(conv, { source_path: "/w/0.html", access: { card_only: false } }),
      (slug, owner_key) => w.post("/cli/artifacts/manage", { slug, owner_key, set: { card_only: false } }),
      (slug) => w.post("/cli/artifacts/audience", { slug, audience: "public" }),
    ];
    for (const [i, open] of ways.entries()) {
      const { slug, owner_key } = await openPage(w, conv, `/w/${i}.html`);
      await open(slug, owner_key);
      expect(await w.ask(conv, { report_slug: slug, question: `Shade ${i}?` })).toMatchObject({ open_pages: [slug] });
      expect(await status(w, slug)).toBe(200);
      await w.post("/cli/artifacts/audience", { slug, audience: "team" });
      expect((await w.page(slug)).opened_on_purpose).toBeUndefined();
    }
    // A dry run marks nothing.
    const { slug } = await openPage(w, conv, "/w/dry.html");
    await w.post("/cli/artifacts/audience", { slug, audience: "public", dry_run: true });
    expect((await w.page(slug)).opened_on_purpose).toBeUndefined();
    expect(await said(w, conv)).toEqual([]);
  });

  test("leaves a password, an email wall and another account's page as they are, and says nothing of them", async () => {
    const w = await world();
    const conv = await w.session("team");
    const [locked, walled, foreign] = [await w.publish(conv, { source_path: "/w/p.html", access: { password: "a word" } }), await w.publish(conv, { source_path: "/w/e.html", access: { email_gate: true } }), await openPage(w, conv, "/w/f.html", 5 * HOUR)];
    await patchPage(w, foreign.slug, { user_id: w.outsider });
    for (const { slug } of [locked, walled, foreign]) {
      const before = await w.page(slug);
      await w.ask(conv, { report_slug: slug, question: `About ${slug}?` });
      expect(await w.page(slug)).toEqual(before);
    }
    expect(await said(w, conv)).toEqual([]);
  });

  test("a page an earlier decision hangs on keeps that decision's people, and a post reads a bounded number of decisions", async () => {
    const w = await world();
    const conv = await w.session("team");
    const { slug } = await openPage(w, conv);
    const first = await w.askedBefore(conv, { report_slug: slug, question: "First?" });
    const second = await w.ask(conv, { report_slug: slug, question: "Second?" });
    expect((await w.page(slug)).card_gate).toEqual([first.id, second.id]);

    const busy = await openPage(w, conv, "/w/busy.html");
    await w.t.run(async (ctx: any) => {
      const { _id, _creationTime, ...row } = await ctx.db.get(first.id);
      for (let i = 0; i < 90; i++) await ctx.db.insert("session_decisions", { ...row, short_id: `sd-9${i}`, question: `Old ${i}?`, status: "answered", report_slug: busy.slug });
    });
    const last = await w.ask(conv, { report_slug: busy.slug, question: "Last?" });
    const { card_gate } = await w.page(busy.slug);
    expect([card_gate.length, card_gate.at(-1)]).toEqual([20, last.id]);
    // Decisions taken back don't crowd out an answered one that shows the page beside an answer.
    const beside = await openPage(w, conv, "/w/beside.html");
    const answered = await w.t.run(async (ctx: any) => {
      const { _id, _creationTime, ...row } = await ctx.db.get(first.id);
      const id = await ctx.db.insert("session_decisions", { ...row, short_id: "sd-800", status: "answered", report_slug: undefined, options: [{ ...OPTIONS[0], page_slug: beside.slug }, OPTIONS[1]] });
      for (let i = 0; i < 120; i++) await ctx.db.insert("session_decisions", { ...row, short_id: `sd-8${i + 1}`, status: "withdrawn", report_slug: undefined });
      return id;
    });
    await w.ask(conv, { report_slug: beside.slug, question: "Beside?" });
    expect((await w.page(beside.slug)).card_gate).toContain(answered);
  });
});

test("closing on a post clears the copies held on the way to a reader", async () => {
  const saved = { site: process.env.CONVEX_SITE_URL, secret: process.env.EDGE_CLEAR_SECRET };
  process.env.CONVEX_SITE_URL = "https://convex.codecast.sh";
  delete process.env.EDGE_CLEAR_SECRET;
  try {
    const w = await world();
    const conv = await w.session("team");
    const { slug } = await openPage(w, conv);
    await w.ask(conv, { report_slug: slug });
    expect(await w.t.run(async (ctx: any) => (await ctx.db.query("page_clears").collect()).map((r: any) => r.slug))).toEqual([slug]);
  } finally {
    if (saved.site === undefined) delete process.env.CONVEX_SITE_URL;
    else process.env.CONVEX_SITE_URL = saved.site;
    if (saved.secret !== undefined) process.env.EDGE_CLEAR_SECRET = saved.secret;
  }
});

describe("editing a decision", () => {
  test("closes only the pages the edit adds; one it carried before stays open, also when the question is asked again", async () => {
    const w = await world();
    const conv = await w.session("team");
    const [old, added] = [await openPage(w, conv, "/w/old.html", 48 * HOUR), await openPage(w, conv, "/w/added.html", 48 * HOUR)];
    const card = await w.askedBefore(conv, { report_slug: old.slug });
    const options = [{ ...OPTIONS[0], page_slug: added.slug }, OPTIONS[1]];
    expect((await edit(w, card.id, { context_md: "New words" })).open_pages).toEqual([old.slug]);
    expect((await edit(w, card.id, { options })).open_pages).toEqual([old.slug]);
    expect([await status(w, old.slug), await status(w, added.slug)]).toEqual([200, 403]);
    // Opened again on the same decision, it stays open through the next edit.
    await w.post("/cli/artifacts/audience", { slug: added.slug, audience: "public" });
    await edit(w, card.id, { options, context_md: "Newer words" });
    expect((await w.ask(conv, { report_slug: old.slug, options })).id).toBe(card.id);
    expect([await status(w, old.slug), await status(w, added.slug)]).toEqual([200, 200]);
    // A slot that moves from an answer to the report adds nothing.
    await edit(w, card.id, { report_slug: added.slug, options: [{ ...OPTIONS[0], page_slug: old.slug }, OPTIONS[1]] });
    expect(await status(w, old.slug)).toBe(200);
  });
});

describe("when a page can't be closed", () => {
  test("the decision stands and the session is told the page is still open", async () => {
    const w = await world();
    const conv = await w.session("team");
    const [a, b] = [await openPage(w, conv, "/w/a.html"), await openPage(w, conv, "/w/b.html")];
    const card = await w.askedBefore(conv, { report_slug: a.slug, options: [{ ...OPTIONS[0], page_slug: b.slug }, OPTIONS[1]] });
    const open = await w.t.run((ctx: any) => takeCardPages(ctx, card.id, undefined, async (_ctx, _card, page) => {
      if (page.slug === a.slug) throw new Error("no");
      return false;
    }));
    expect(open).toEqual([a.slug, b.slug]);
    const [line, ...more] = await said(w, conv);
    expect(more).toEqual([]);
    expect(line).toContain("could not be closed");
    for (const { slug } of [a, b]) expect(line).toContain(slug);
    expect((await w.t.run((ctx: any) => ctx.db.get(card.id))).closed_pages).toBeUndefined();
  });

  test("a page of a team that became regulated since is named the same way", async () => {
    const w = await world();
    const conv = await w.session("team");
    const { slug } = await openPage(w, conv);
    await w.t.run((ctx: any) => ctx.db.patch(w.team, { policy: { regulated_data: true } }));
    expect(await w.ask(conv, { report_slug: slug })).toMatchObject({ short_id: expect.stringMatching(/^sd-/), open_pages: [slug] });
    expect((await said(w, conv))[0]).toContain("could not be closed");
  });
});

test("a page closed before its copies could be cleared counts as closed, and a very long question does not undo the posting", async () => {
  const w = await world();
  const conv = await w.session("team");
  const { slug } = await openPage(w, conv, "/w/a.html", 5 * HOUR);
  const card = await w.askedBefore(conv, { report_slug: slug, question: "Why? ".repeat(8000) });
  const open = await w.t.run((ctx: any) => takeCardPages(ctx, card.id, undefined, async (c, _card, page) => {
    await c.db.patch(page._id, { card_gate: [card.id] });
    throw new Error("the copies");
  }));
  expect(open).toEqual([]);
  const [line] = await said(w, conv);
  expect([line.includes("the server closed it"), line.includes("could not be closed"), line.length < 1500]).toEqual([true, false, true]);
});

describe("what the session is told", () => {
  test("a message of its own for an older page or another session's; none for one it just made", async () => {
    const w = await world();
    const [conv, other] = [await w.session("team"), await w.session("team")];
    const fresh = await openPage(w, conv, "/w/fresh.html");
    await w.ask(conv, { report_slug: fresh.slug, question: "Fresh?" });
    expect(await said(w, conv)).toEqual([]);
    const pages = [await openPage(w, conv, "/w/older.html", 2 * HOUR), await openPage(w, other, "/w/others.html")];
    for (const [i, { slug }] of pages.entries()) {
      await w.ask(conv, { report_slug: slug, question: `Page ${i}?` });
      const lines = await said(w, conv);
      expect(lines.length).toBe(i + 1);
      expect(lines[i]).toContain("the server closed it");
      expect(lines[i]).toContain(slug);
    }
    expect(await said(w, other)).toEqual([]);
  });

  test("a page it just made is named in the readers' verdict, passed or not, once", async () => {
    for (const last of ["pass", "revise"]) {
      const w = await world();
      const conv = await w.session("team");
      const { slug } = await openPage(w, conv);
      const card = await w.ask(conv, { report_slug: slug, check: true });
      const [cold, record] = await seat(w, conv, card.short_id);
      await verdict(w, card.short_id, cold, "pass");
      expect(await said(w, conv)).toEqual([]);
      await verdict(w, card.short_id, record, last);
      const lines = await said(w, conv);
      expect([lines.length, lines[0].includes(slug), lines[0].includes("the server closed it")]).toEqual([1, true, true]);
      expect((await w.t.run((ctx: any) => ctx.db.get(card.id))).closed_pages).toEqual([{ slug, told: true }]);
    }
  });

  test("the answer says a page is closed that was open before, by the command line and from the app; not once it is open again", async () => {
    const w = await world();
    const conv = await w.session("team");
    const { slug } = await openPage(w, conv);
    const NOTE = "was open to anyone with its link before and is closed now";
    const card = await w.ask(conv, { report_slug: slug });
    const fromApp = () => w.t.run((ctx: any) => composerSendContent(ctx, conv, w.owner, formatDecisionAnswer({ id: String(card.id), question: TITLE, answer: "Blue" })));
    expect(await fromApp()).toContain(NOTE);
    expect((await w.post("/cli/decide/answer", { decision_id: card.short_id, answer_index: 0 })).body.error).toBeUndefined();
    const lines = await said(w, conv);
    expect([lines.length, lines[0].includes(NOTE)]).toEqual([1, true]);
    await w.post("/cli/artifacts/audience", { slug, audience: "public" });
    expect(await fromApp()).not.toContain(NOTE);
    // A page that was closed from its first moment is not spoken of.
    const own = await w.card("team");
    expect(await w.t.run(async (ctx: any) => closedPagesNote(ctx, await ctx.db.get(own.id)))).toBeNull();
  });
});

describe("the readers' key", () => {
  const reading = async (w: World) => {
    const conv = await w.session("team");
    const { slug } = await openPage(w, conv);
    const card = await w.ask(conv, { report_slug: slug, check: true });
    const { decision } = (await w.post("/cli/decide/show", { decision_id: card.short_id })).body;
    // What a cast from before `reader_pages` hands its readers.
    const m = new URL(decision.report_url).searchParams.get("m")!;
    expect(await status(w, slug, `?m=${m}`)).toBe(200);
    return { conv, slug, card, m };
  };
  const admits = async (w: World, slug: string, m: string, at: number) => w.t.query(internal.artifacts.teamGateAdmits, { artifact_id: (await w.page(slug))._id, m, at });

  test("opens nothing after the second verdict, whatever it was", async () => {
    for (const last of ["pass", "revise"]) {
      const w = await world();
      const { conv, slug, card, m } = await reading(w);
      const [cold, record] = await seat(w, conv, card.short_id);
      await verdict(w, card.short_id, cold, "pass");
      expect(await status(w, slug, `?m=${m}`)).toBe(200);
      await verdict(w, card.short_id, record, last);
      expect(await status(w, slug, `?m=${m}`)).toBe(403);
    }
  });

  test("readers started again after both verdicts get a key that works, and the last round's stays dead", async () => {
    const w = await world();
    const { conv, slug, card, m } = await reading(w);
    const [cold, record] = await seat(w, conv, card.short_id);
    await verdict(w, card.short_id, cold, "pass");
    await verdict(w, card.short_id, record, "revise");
    const { decision } = (await w.post("/cli/decide/show", { decision_id: card.short_id })).body;
    const next = new URL(decision.report_url).search;
    expect(await status(w, slug, next)).toBe(403);
    await seat(w, conv, card.short_id);
    expect([await status(w, slug, next), await status(w, slug, `?m=${m}`)]).toEqual([200, 403]);
  });

  test("opens the page as it is now, not its earlier versions", async () => {
    const w = await world();
    const { conv, slug, m } = await reading(w);
    await w.publish(conv, { source_path: "/w/open.html", access: undefined, content: "<h1>Two swatches</h1><p>v2</p>" });
    expect([await status(w, slug, `?m=${m}`), await status(w, slug, `?m=${m}&v=1`), await status(w, slug, `?m=${m}&diff=1..2`)]).toEqual([200, 403, 403]);
    expect(JSON.parse((await w.serve(slug, `?m=${m}&meta=1`)).text).versions).toEqual([]);
  });

  test("shows the page's pictures, and none of an earlier version's", async () => {
    const w = await world();
    const conv = await w.session("team");
    const picture = `_pic/${"a".repeat(32)}.png`;
    const publish = (n: number) => w.publish(conv, { source_path: "/w/pic.html", access: undefined, content: `<h1>Two swatches</h1><p>v${n}</p><img src="${picture}">`, files: [{ path: picture, content_b64: PNG, content_type: "image/png" }] });
    const { slug } = await publish(1);
    await publish(2);
    const card = await w.ask(conv, { report_slug: slug, check: true });
    const { decision } = (await w.post("/cli/decide/show", { decision_id: card.short_id })).body;
    const { search } = new URL(decision.report_url);
    const { text } = await w.serve(slug, search);
    const src = new URL(text.match(/<img[^>]*src="([^"]+)"/)![1].replace(/&amp;/g, "&"), "https://pages.test");
    expect(src.pathname).toContain("/_v/2/");
    const at = async (path: string) => (await w.t.fetch(path, { method: "GET" })).status;
    expect(await at(src.pathname + src.search)).toBe(200);
    expect(await at(src.pathname.replace("/_v/2/", "/_v/1/") + src.search)).toBe(403);
    expect([await status(w, slug, `${search}&v=2`), await status(w, slug, `${search}&v=1`)]).toEqual([200, 403]);
  });

  test("opens nothing two hours on, though no reader ever finished, and at least one hour in it does", async () => {
    const w = await world();
    const { slug, m } = await reading(w);
    const now = Date.now();
    expect([await admits(w, slug, m, now + HOUR - 60_000), await admits(w, slug, m, now + 2 * HOUR), await admits(w, slug, m, now + 90 * 24 * HOUR), await admits(w, slug, m, now - 2 * HOUR)]).toEqual([true, false, false, false]);
    // The hour in it can't be moved on.
    const later = m.replace(/-(\d+)\./, (_all, hour) => `-${Number(hour) + 2}.`);
    expect(await admits(w, slug, later, now + 2 * HOUR)).toBe(false);
  });

  test("writes nothing: no comment, no page state, no edit, no viewer", async () => {
    const w = await world();
    const { slug, m } = await reading(w);
    const comment = await w.t.mutation(api.artifacts.submitComments, { slug, m, author_name: "R", comments: [{ text: "hello" }] });
    expect(comment).toEqual({ error: "This address opens the page for reading only" });
    await w.t.run(async (ctx: any) => {
      const page = await ctx.db.query("artifacts").withIndex("by_slug", (q: any) => q.eq("slug", slug)).first();
      await ctx.db.insert("page_state_config", { artifact_id: page._id, workspace: `team:${w.team}`, collections_json: JSON.stringify([{ id: "notes", write: "anyone", read: "viewers" }]), updated_at: 1 } as any);
    });
    expect(await w.t.mutation(api.pageState.write, { slug, m, collection: "notes", op: "insert", value_json: "1" })).toEqual({ error: "This address opens the page for reading only" });
    expect(await w.t.mutation(api.artifacts.recordView, { slug, m, email: "r@example.test" })).toEqual({ ok: false });
    expect(await w.t.run(async (ctx: any) => [(await ctx.db.query("artifact_comments").collect()).length, (await ctx.db.query("page_state").collect()).length, (await ctx.db.query("artifact_viewers").collect()).length])).toEqual([0, 0, 0]);
  });

  test("goes from what a thread keeps, and stays in the brief that is sent", async () => {
    const w = await world();
    const { slug, card, m } = await reading(w);
    const text = `Its page: https://codecast.sh/a/${slug}?m=${m}\nNext line`;
    expect(redactSecrets(text)).toBe(`Its page: https://codecast.sh/a/${slug}?m=[REDACTED_API_KEY]\nNext line`);
    expect(redactSecrets(redactSecrets(text))).toBe(redactSecrets(text));
    await w.machineOnline();
    await w.t.run((ctx: any) => ctx.db.patch(card.id, { created_at: Date.now() - 24 * HOUR }));
    expect(await w.t.mutation(internal.cardRescue.move, { decision_id: card.id })).toBe("start");
    const briefs: string[] = await w.t.run(async (ctx: any) => (await ctx.db.query("pending_messages").collect()).map((p: any) => String(p.content)).filter((c: string) => c.includes("Its page: ")));
    expect(briefs.length).toBe(2);
    for (const brief of briefs) expect(await status(w, slug, new URL(brief.match(/Its page: (\S+)/)![1]).search)).toBe(200);
  });
});
