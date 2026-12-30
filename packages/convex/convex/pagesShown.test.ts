// The look `cast publish set - --team` takes before it closes a list: which of the account's own pages another decision
// shows (lib/pagesShown). Such a page would be lost to that decision's readers.
import { expect, setDefaultTimeout, test } from "bun:test";
import { internal } from "./_generated/api";
import { BODY, OPTIONS, type World, world } from "./cardPages.testkit";
import { userMayRead } from "./lib/decisionAccess";
import { finishPageIndex } from "./pagesShown.testkit";
import { makeDecisionPageReferencesDb } from "./lib/decisionParkWake";
import { SHOWN_BATCH, SHOWN_PAGES } from "./lib/pagesShown";

setDefaultTimeout(120_000);

let files = 0;
/** An open page of the owner's with the decision it was asked with, from before the server closed such pages. */
async function asked(w: World, how: "report" | "answer" = "report") {
  const conv = await w.session("team");
  const { slug } = await w.publish(conv, { access: undefined, source_path: `/w/shown-${++files}.html` });
  const card = await w.askedBefore(conv, how === "report" ? { report_slug: slug } : { options: [{ ...OPTIONS[0], page_slug: slug }, OPTIONS[1]] });
  return { conv, slug, card };
}
const look = async (w: World, slugs: string[], next?: string) => {
  await finishPageIndex(w);
  return w.post("/cli/artifacts/shown", { slugs, ...(next ? { next } : {}) });
};
async function lookAll(w: World, slugs: string[]) {
  const shown: string[] = [];
  let calls = 0;
  let not_known = false;
  for (let next: string | null | undefined; next !== null; calls++) {
    const { status, body } = await look(w, slugs, next);
    expect([status, body.error]).toEqual([200, undefined]);
    not_known ||= !!body.not_known;
    shown.push(...body.shown);
    next = body.next;
  }
  return { shown: [...new Set(shown)].sort(), not_known, calls };
}
/** A decision as another session or account left it, written as a row. */
const decision = (w: World, of: Record<string, unknown>) => w.t.run(async (ctx: any) => {
  const conversation_id = await ctx.db.insert("conversations", { user_id: w.mate, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: 1, updated_at: 1, message_count: 0, status: "active", is_private: true });
  return makeDecisionPageReferencesDb(ctx.db, ctx.db).insert("session_decisions", { conversation_id, session_id: "s", user_id: w.mate, question: "Which?", options: OPTIONS, blocking: true, status: "answered", asked_user_ids: [w.owner], created_at: 1, ...of });
});
const beside = (slug: string) => ({ options: [{ ...OPTIONS[0], page_slug: slug }, OPTIONS[1]] });

test("a page beside an answer of another session's decision is found, and one only its own decisions show is not", async () => {
  const w = await world();
  const [mine, answer, shared, report] = [await asked(w), await asked(w, "answer"), await asked(w), await asked(w)];
  await w.askedBefore(await w.session("private"), beside(shared.slug));
  await decision(w, { team_id: w.team, report_slug: report.slug });
  expect((await lookAll(w, [mine.slug, answer.slug, shared.slug, report.slug])).shown).toEqual([shared.slug, report.slug].sort());
});

test("a page republished from a second session is that session's too, and the look agrees with what a close would find", async () => {
  const w = await world();
  for (const changed of [true, false]) {
    const { slug, card } = await asked(w);
    const second = await w.session("team");
    await w.publish(second, { access: undefined, source_path: `/w/shown-${files}.html`, ...(changed ? { content: `${BODY}<p>v2</p>` } : {}) });
    const later = await w.askedBefore(second, beside(slug));
    const would = await w.post("/cli/artifacts/audience", { slug, audience: "team", dry_run: true });
    // Unchanged, the page stays the first session's: a close would not find the second's decision, so the look has to.
    expect([would.body.decisions, (await lookAll(w, [slug])).shown]).toEqual(changed ? [[card.short_id, later.short_id], []] : [[card.short_id], [slug]]);
  }
});

test("the account's own decisions count in any status and with no team", async () => {
  const w = await world();
  const pages = [];
  for (const status of ["checking", "pending", "answered", "dismissed", "withdrawn", "suggested"]) {
    const { slug } = await asked(w);
    await decision(w, { user_id: w.owner, status, ...beside(slug) });
    pages.push(slug);
  }
  expect((await lookAll(w, pages)).shown).toEqual(pages.sort());
});

test("a decision of a team the account is not in is never counted, and no cursor opens that team", async () => {
  const w = await world();
  const { slug } = await asked(w);
  await decision(w, { user_id: w.outsider, team_id: w.other, asked_user_ids: [w.outsider], ...beside(slug) });
  await decision(w, { user_id: w.outsider, asked_user_ids: [w.outsider], ...beside(slug) });
  expect((await lookAll(w, [slug])).not_known).toBe(true);
  const forged = await look(w, [slug], JSON.stringify({ team: w.other, status: 2, cursor: null }));
  expect([forged.status === 200 && !forged.body.error, forged.body.shown]).toEqual([false, undefined]);
  await w.t.run((ctx: any) => ctx.db.insert("team_memberships", { user_id: w.owner, team_id: w.other, role: "member", joined_at: 1 }));
  const inaccessible = await lookAll(w, [slug]);
  expect([inaccessible.shown, inaccessible.not_known]).toEqual([[], true]);
});

test("the account is the token's: another's page gets no answer, whatever the request says", async () => {
  const w = await world();
  const { slug } = await asked(w);
  await decision(w, { team_id: w.team, ...beside(slug) });
  await w.t.run(async (ctx: any) => {
    const page = await ctx.db.query("artifacts").withIndex("by_slug", (q: any) => q.eq("slug", slug)).first();
    await ctx.db.patch(page._id, { user_id: w.mate });
  });
  expect((await lookAll(w, [slug, "nosuchpage"])).shown).toEqual([]);
  const claimed = await w.post("/cli/artifacts/shown", { slugs: [slug], user_id: w.mate });
  expect(claimed.body.shown).toBeUndefined();
  const unsigned = await w.post("/cli/artifacts/shown", { slugs: [slug], api_token: "not-a-token" });
  expect(unsigned.body.shown).toBeUndefined();
});

test("one call bounds indexed references, continues over requested pages, and refuses too long a list", async () => {
  const w = await world();
  const slugs = [];
  const perPage = Math.floor(SHOWN_BATCH / 3) + 1;
  for (let page = 0; page < 3; page++) {
    const { slug } = await asked(w);
    slugs.push(slug);
    for (let i = 0; i < perPage; i++) await decision(w, { team_id: w.team, created_at: i + 1, ...beside(slug) });
  }
  const first = await look(w, slugs);
  expect([first.body.shown, typeof first.body.next]).toEqual([slugs.slice(0, 2), "string"]);
  const all = await lookAll(w, slugs);
  expect(all.shown).toEqual([...slugs].sort());
  expect(all.calls).toBeGreaterThanOrEqual(2);
  const step = await w.t.query(internal.pagesShown.stretch, { user_id: w.owner, slugs, limit: 50, at: { page: 0 } });
  expect([step.read, step.next]).toEqual([perPage + 1, { page: 1 }]);
  expect((await look(w, Array.from({ length: SHOWN_PAGES + 1 }, (_, i) => `p${i}`))).body.shown).toBeUndefined();
});

test("a closed page is still found, unless it opens for that decision's readers", async () => {
  const w = await world();
  const { slug } = await asked(w);
  expect((await w.post("/cli/artifacts/audience", { slug, audience: "team" })).body.result).toBe("closed");
  await w.ask(await w.session("team"), beside(slug));
  expect([(await w.page(slug)).card_gate.length, (await lookAll(w, [slug])).shown]).toEqual([2, []]);
  await decision(w, { team_id: w.team, ...beside(slug) });
  expect((await lookAll(w, [slug])).shown).toEqual([slug]);
});

test("a page with more decisions than it can hold: the dry run counts the one left out, and once closed the look finds it", async () => {
  const w = await world();
  const { slug, card } = await asked(w);
  for (let i = 0; i < 20; i++) await w.askedBefore(await w.session("private"), { report_slug: slug });
  const dry = await w.post("/cli/artifacts/audience", { slug, audience: "team", dry_run: true });
  expect([dry.body.result, dry.body.older_decisions, (await lookAll(w, [slug])).shown]).toEqual(["would_close", 1, []]);
  expect((await w.post("/cli/artifacts/audience", { slug, audience: "team" })).body.result).toBe("closed");
  expect((await w.page(slug)).card_gate).not.toContain(card.id);
  expect((await lookAll(w, [slug])).shown).toEqual([slug]);
});

test("a decision that is answered while the look is under way is still found", async () => {
  const w = await world();
  const { slug } = await asked(w);
  const id = await decision(w, { team_id: w.team, status: "pending", ...beside(slug) });
  await finishPageIndex(w);
  // Indexed references do not depend on status; read the current decision when its page is checked.
  let at: any = { page: 0 };
  await w.t.run((ctx: any) => ctx.db.patch(id, { status: "checking" }));
  const shown: string[] = [];
  while (at) {
    const step: any = await w.t.query(internal.pagesShown.stretch, { user_id: w.owner, slugs: [slug], limit: 100, at });
    shown.push(...step.shown);
    at = step.next;
  }
  expect(shown).toEqual([slug]);
});


test("a personal decision directly addressed to the page owner protects its other reader", async () => {
  const w = await world();
  const { slug } = await asked(w);
  const card = await decision(w, { user_id: w.outsider, asked_user_ids: [w.owner, w.mate], report_slug: slug });
  expect(await w.t.run(async (ctx) => userMayRead(ctx, w.owner, (await ctx.db.get(card))!))).toBe(true);
  // No inbox row is required: old direct shares must be covered too.
  expect((await lookAll(w, [slug])).shown).toEqual([slug]);
  expect((await w.serve(slug)).status).toBe(200);
});

test("unreadable team decisions make the whole scan inconclusive without reporting their references", async () => {
  const w = await world();
  const first = await asked(w), second = await asked(w);
  const card = await decision(w, { team_id: w.team, asked_user_ids: [w.mate], ...beside(first.slug) });
  expect(await w.t.run(async (ctx) => userMayRead(ctx, w.owner, (await ctx.db.get(card))!))).toBe(false);
  const before = await lookAll(w, [first.slug, second.slug]);
  expect([before.shown, before.not_known]).toEqual([[], true]);
  await w.t.run((ctx) => ctx.db.patch(card, beside(second.slug)));
  const after = await lookAll(w, [first.slug, second.slug]);
  expect(after).toEqual(before);
  expect([(await w.serve(first.slug)).status, (await w.serve(second.slug)).status]).toEqual([200, 200]);
});

test("the list guard checks late filings inside the write and gives the same dry and real refusal", async () => {
  const w = await world();
  const { slug } = await asked(w);
  for (let i = 0; i < 19; i++) await w.askedBefore(await w.session("personal"), { report_slug: slug });
  await finishPageIndex(w);
  const preflight = await w.post("/cli/artifacts/audience", { slug, audience: "team", from_list: true, dry_run: true });
  expect(preflight.body.result).toBe("would_close");
  await w.askedBefore(await w.session("personal"), { report_slug: slug });
  const expected = { slug, result: "not_known", note: "This page was not closed. Close pages one by one by name." };
  for (const dry_run of [true, false]) {
    const res = await w.post("/cli/artifacts/audience", { slug, audience: "team", from_list: true, dry_run });
    expect(res.body).toEqual(expected);
    expect((await w.page(slug)).card_gate).toBeUndefined();
    expect((await w.serve(slug)).status).toBe(200);
  }
  // A named page still has the established single-page behavior. Opening a list is unaffected too.
  expect((await w.post("/cli/artifacts/audience", { slug, audience: "team" })).body.result).toBe("closed");
  expect((await w.post("/cli/artifacts/audience", { slug, audience: "team", from_list: true })).body.result).toBe("already_closed");
  expect((await w.post("/cli/artifacts/audience", { slug, audience: "public", from_list: true })).body.result).toBe("opened");
});


test("an existing whole-team gate keeps its ordinary answer rather than being held for a missing card gate", async () => {
  const w = await world();
  const { slug } = await asked(w);
  const page = await w.page(slug);
  await w.t.run((ctx) => ctx.db.patch(page._id, { team_gate: w.team }));
  const single = await w.post("/cli/artifacts/audience", { slug, audience: "team" });
  const list = await w.post("/cli/artifacts/audience", { slug, audience: "team", from_list: true });
  expect(list.body).toEqual(single.body);
  expect(list.body.result).toBe("regulated");
});
