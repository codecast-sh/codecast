import { expect, test } from "bun:test";
import { internal } from "./_generated/api";
import crons from "./crons";
import { ensureIndex } from "./pagesShown";
import { OPTIONS, world, type World } from "./cardPages.testkit";
import { finishPageIndex } from "./pagesShown.testkit";
import { makeDecisionPageReferencesDb, PAGE_REFERENCE_BATCH, PAGE_REFERENCE_DELAY, PAGE_REFERENCE_LIMIT } from "./lib/decisionParkWake";

const state = (w: World) => w.t.run((ctx) => ctx.db.query("decision_page_reference_index").first());
const refs = (w: World) => w.t.run((ctx) => ctx.db.query("decision_page_references").collect());
const look = (w: World, slug: string) => w.post("/cli/artifacts/shown", { slugs: [slug] });
const fill = (w: World) => w.t.mutation(internal.pagesShown.fillIndex, { dry_run: false });

async function legacy(w: World, n: number, slug?: string) {
  const conversation_id = await w.session("personal");
  return w.t.run(async (ctx) => {
    const ids = [];
    for (let i = 0; i < n; i++) ids.push(await ctx.db.insert("session_decisions", { conversation_id, user_id: w.owner, session_id: "legacy", question: "Which?", options: OPTIONS, report_slug: slug, blocking: true, status: "answered", created_at: i }));
    return ids;
  });
}

test("missing and partially filled indexes refuse lists; dry runs never mark completion", async () => {
  const w = await world();
  const { slug } = await w.publish(await w.session("personal"), { access: undefined });
  await legacy(w, PAGE_REFERENCE_BATCH + 1, slug);
  expect(await state(w)).toBeNull();
  const dry = await w.t.mutation(internal.pagesShown.fillIndex, {});
  expect([dry.read, dry.references, dry.complete]).toEqual([PAGE_REFERENCE_BATCH, PAGE_REFERENCE_BATCH, false]);
  expect([await state(w), (await refs(w)).length]).toEqual([null, 0]);
  const missing = await look(w, slug);
  expect(missing.body).toEqual({ shown: [], not_known: true, preparing: true, next: null });
  const initial = (await state(w))!;
  expect(initial.complete).toBe(false);
  const job = await w.t.run((ctx) => ctx.db.system.get(initial.job_id!));
  // The row is written after its time is taken, later still on a busy machine.
  expect(job!.scheduledTime - job!._creationTime).toBeGreaterThan(PAGE_REFERENCE_DELAY - 5_000);
  await w.t.mutation(internal.pagesShown.ensureIndex, {});
  expect((await state(w))!.job_id).toBe(initial.job_id);
  await fill(w);
  expect([(await state(w))!.complete, (await refs(w)).length]).toEqual([false, PAGE_REFERENCE_BATCH]);
  expect((await look(w, slug)).body).toEqual(missing.body);
  await fill(w);
  expect((await state(w))!.complete).toBe(true);
  expect((await refs(w)).length).toBe(PAGE_REFERENCE_BATCH + 1);
  expect((await fill(w)).read).toBe(0);
});

test("the deployed cron starts preparation without a lookup, owns one continuation, and stops at completion", async () => {
  const job = (crons as any).crons["prepare decision page references"];
  expect(job.schedule).toEqual({ type: "interval", minutes: 5 });
  expect(job.name).toBe("pagesShown:ensureIndex");
  const w = await world();
  await legacy(w, PAGE_REFERENCE_BATCH + 1);
  expect(await state(w)).toBeNull();
  await w.t.mutation(internal.pagesShown.ensureIndex, {});
  const first = (await state(w))!;
  expect(first.complete).toBe(false);
  await w.t.mutation(internal.pagesShown.ensureIndex, {});
  expect((await state(w))!.job_id).toBe(first.job_id);
  await fill(w);
  const halfway = (await state(w))!;
  await w.t.mutation(internal.pagesShown.ensureIndex, {});
  expect((await state(w))!.job_id).toBe(halfway.job_id);
  await fill(w);
  const calls: string[] = [];
  const complete = await w.t.run((ctx) => (ensureIndex as any)._handler({ ...ctx, db: new Proxy(ctx.db, {
    get(target, key) {
      const value = Reflect.get(target, key);
      return typeof value === "function" ? (...args: unknown[]) => { calls.push(String(key)); return value.apply(target, args); } : value;
    },
  }) }, {}));
  expect(complete).toBe(true);
  expect(calls).toEqual(["query"]);
  expect(await state(w)).toMatchObject({ complete: true });
});

test("the legacy fill stays idempotent across live filings, edits and deletion", async () => {
  const w = await world();
  const session = await w.session("personal");
  const { slug } = await w.publish(session, { access: undefined });
  await w.post("/cli/artifacts/audience", { slug, audience: "public" });
  const old = await legacy(w, PAGE_REFERENCE_BATCH + 2, slug);
  await w.t.mutation(internal.pagesShown.ensureIndex, {});
  await fill(w);
  const halfway = (await state(w))!;
  expect(halfway.complete).toBe(false);
  await w.t.run((ctx) => ctx.scheduler.cancel(halfway.job_id!));
  await w.t.mutation(internal.pagesShown.ensureIndex, {});
  const recovered = (await state(w))!;
  expect(recovered.cursor).toBe(halfway.cursor);
  expect(recovered.job_id).not.toBe(halfway.job_id);
  const fresh = await w.ask(session, { report_slug: slug });
  expect((await refs(w)).some((r) => r.decision_id === fresh.id)).toBe(true);
  await w.t.run(async (ctx) => {
    const db = makeDecisionPageReferencesDb(ctx.db, ctx.db);
    await db.patch(old[0], { report_slug: undefined });
    await db.delete(old[1]);
  });
  await expect(w.t.mutation(internal.pagesShown.fillIndex, { dry_run: false, cursor: "not-the-saved-cursor" })).rejects.toThrow("saved index cursor");
  await finishPageIndex(w);
  const indexed = await refs(w);
  expect(indexed.length).toBe(PAGE_REFERENCE_BATCH + 1);
  expect(new Set(indexed.map((r) => `${r.page_id}|${r.decision_id}`)).size).toBe(indexed.length);
  expect(indexed.some((r) => r.decision_id === old[0] || r.decision_id === old[1])).toBe(false);
  expect((await state(w))!.complete).toBe(true);
});

test("the shared writer derives references for insert, edit, replace, withdrawal and deletion", async () => {
  const w = await world();
  const session = await w.session("personal");
  const first = await w.publish(session, { access: undefined, source_path: "/w/one.html" });
  const second = await w.publish(session, { access: undefined, source_path: "/w/two.html" });
  const card = await w.ask(session, { report_slug: first.slug, options: [{ ...OPTIONS[0], page_slug: first.slug }, OPTIONS[1]] });
  expect((await refs(w)).length).toBe(1);
  await w.t.run((ctx) => makeDecisionPageReferencesDb(ctx.db, ctx.db).patch(card.id, { report_slug: second.slug }));
  expect((await refs(w)).length).toBe(2);
  await w.t.run(async (ctx) => {
    const { _id, _creationTime, ...row } = (await ctx.db.get(card.id))!;
    await makeDecisionPageReferencesDb(ctx.db, ctx.db).replace(_id, { ...row, options: OPTIONS, status: "withdrawn" });
  });
  expect((await refs(w)).map((r) => r.page_id)).toEqual([(await w.page(second.slug))._id]);
  await w.t.run((ctx) => makeDecisionPageReferencesDb(ctx.db, ctx.db).delete(card.id));
  expect(await refs(w)).toEqual([]);
});

test("reference bounds and stale entries refuse rather than authorizing a close", async () => {
  const w = await world();
  const { slug } = await w.publish(await w.session("personal"), { access: undefined });
  const ids = await legacy(w, PAGE_REFERENCE_LIMIT + 1, slug);
  await finishPageIndex(w);
  expect((await look(w, slug)).body.not_known).toBe(true);
  await w.t.run(async (ctx) => {
    const db = makeDecisionPageReferencesDb(ctx.db, ctx.db);
    for (const id of ids.slice(1)) await db.delete(id);
    // Simulate an old inconsistent entry, not a production write path.
    await ctx.db.delete(ids[0]);
  });
  expect((await look(w, slug)).body.not_known).toBe(true);
  expect((await w.page(slug)).card_gate).toBeUndefined();
});

test("after the one-time fill, unrelated accounts do not add lookup pages", async () => {
  const w = await world();
  const session = await w.session("personal");
  const { slug } = await w.publish(session, { access: undefined });
  await w.askedBefore(session, { report_slug: slug });
  await finishPageIndex(w);
  const before = (await look(w, slug)).body;
  await w.t.run(async (ctx) => {
    const db = makeDecisionPageReferencesDb(ctx.db, ctx.db);
    const conversation_id = await ctx.db.insert("conversations", { user_id: w.outsider, session_id: "unrelated", started_at: 1, updated_at: 1, message_count: 0, is_private: true });
    for (let i = 0; i < 250; i++) await db.insert("session_decisions", { conversation_id, user_id: w.outsider, session_id: "unrelated", question: "Which?", options: OPTIONS, blocking: true, status: "answered", created_at: i });
  });
  expect((await look(w, slug)).body).toEqual(before);
  expect(before.next).toBeNull();
});

test("indexed candidates use current session ownership rather than a stored reader list", async () => {
  const w = await world();
  const { slug } = await w.publish(await w.session("personal"), { access: undefined });
  const conversation = await w.t.run(async (ctx) => {
    const conversation_id = await ctx.db.insert("conversations", { user_id: w.mate, session_id: "ownership-change", started_at: 1, updated_at: 1, message_count: 0, is_private: true });
    await ctx.db.insert("session_decisions", { conversation_id, user_id: w.mate, asked_user_ids: [w.mate], session_id: "ownership-change", question: "Which?", options: [{ ...OPTIONS[0], page_slug: slug }, OPTIONS[1]], blocking: true, status: "answered", created_at: 1 });
    return conversation_id;
  });
  await finishPageIndex(w);
  expect((await look(w, slug)).body.shown).toEqual([]);
  const before = await refs(w);
  await w.t.run((ctx) => ctx.db.patch(conversation, { owner_user_id: w.owner }));
  expect((await look(w, slug)).body.shown).toEqual([slug]);
  expect(await refs(w)).toEqual(before);
});
