// The Answered view past its live week, under convex-test: listAnsweredPage
// walks a team's answers back to its first, a page at a time, and
// searchAnswered finds a card by the words of its question, context, options or
// answer. Both answer to userMayRead row by row: a private session's card is its
// owner's, in a page and in a search. decision_search follows every write
// (lib/decisionParkWake.ts): an answer adds a card's row, a reopen drops it, an
// edit re-derives it.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { makeDecisionSearchDb } from "./lib/decisionParkWake";

setDefaultTimeout(120_000);

const NOW = Date.now();
const DAY = 24 * 60 * 60 * 1000;
const BEFORE = NOW - 7 * DAY;
const OLD_ANSWERS = 30;

async function setup() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const me = await ctx.db.insert("users", { name: "Me", email: "me@acme.dev" } as any);
    const mate = await ctx.db.insert("users", { name: "Mate", email: "mate@acme.dev" } as any);
    const outsider = await ctx.db.insert("users", { name: "Out", email: "out@else.dev" } as any);
    const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME1234", created_at: 1 } as any);
    const other = await ctx.db.insert("teams", { name: "Else", invite_code: "ELSE1234", created_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: me, team_id: team, role: "member", joined_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: mate, team_id: team, role: "member", joined_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: outsider, team_id: other, role: "member", joined_at: 1 } as any);
    const conv = (user: Id<"users">, extra: Record<string, unknown>) =>
      ctx.db.insert("conversations", {
        user_id: user, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: 1, updated_at: 1, message_count: 0,
        status: "active", team_id: team, ...extra,
      } as any);
    const shared = await conv(mate, { is_private: false, team_visibility: "full", short_id: "jx7shar" });
    const hidden = await conv(mate, { is_private: true, short_id: "jx7priv" });
    return { me, mate, outsider, team, shared, hidden };
  });
  // Decisions are written through the search layer, as every wrapped mutation's are.
  const decide = (conversation: Id<"conversations">, extra: Record<string, unknown>) =>
    t.run(async (ctx) => {
      const db = makeDecisionSearchDb(ctx.db, ctx.db);
      return (await db.insert("session_decisions", {
        conversation_id: conversation, session_id: "s", user_id: ids.mate, question: "Which way?", options: [{ label: "Left" }, { label: "Right" }],
        blocking: true, status: "answered", answer_index: 0, created_at: NOW - 100 * DAY, team_id: ids.team, ...extra,
      })) as Id<"session_decisions">;
    });
  const as = (user: Id<"users">) => t.withIdentity({ subject: `${user}|session` });
  return { t, ...ids, decide, as };
}

/** Every page of the walk back, as the client reads it. */
async function walk(as: any, workspace: string, numItems = 7) {
  const seen: string[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 50; i++) {
    const res: any = await as.query(api.decisionTeamList.listAnsweredPage, { workspace, before: BEFORE, paginationOpts: { numItems, cursor } });
    seen.push(...res.page.map((r: any) => r.question));
    if (res.isDone) return seen;
    cursor = res.continueCursor;
  }
  throw new Error("the walk never ended");
}

const search = async (as: any, workspace: string, query: string) =>
  ((await as.query(api.decisionTeamList.searchAnswered, { workspace, query, paginationOpts: { numItems: 20, cursor: null } })) as any).page.map((r: any) => r.question);

describe("the Answered view past the week", () => {
  test("pages back to the team's first answer, newest first, leaving the live week and a private session's card out", async () => {
    const { decide, shared, hidden, team, me, mate, as } = await setup();
    for (let i = 0; i < OLD_ANSWERS; i++) await decide(shared, { question: `Old ${i}`, resolved_at: BEFORE - (i + 1) * DAY });
    await decide(shared, { question: "This week", resolved_at: NOW - DAY });
    await decide(hidden, { question: "Private", resolved_at: BEFORE - 3.5 * DAY });
    const mine = await walk(as(me), `team:${team}`);
    expect(mine).toEqual(Array.from({ length: OLD_ANSWERS }, (_, i) => `Old ${i}`));
    expect(await walk(as(mate), `team:${team}`)).toContain("Private");
  });

  // The live read stops at 500 answers. What it leaves of the week is the older pages' to send, from where it ended.
  const CAP = 500;
  const at = (i: number) => NOW - 3 * DAY - i * 1000;
  const many = (t: any, n: number, row: (i: number) => Record<string, unknown>) =>
    t.run(async (ctx: any) => {
      for (let i = 0; i < n; i++) {
        await ctx.db.insert("session_decisions", {
          session_id: "s", question: `Q${i}`, options: [{ label: "A" }], blocking: true, status: "answered", answer_index: 0, created_at: at(i), resolved_at: at(i), ...row(i),
        });
      }
    });
  const older = async (as: any, workspace: string, before: number) =>
    ((await as.query(api.decisionTeamList.listAnsweredPage, { workspace, before, paginationOpts: { numItems: 25, cursor: null } })) as any).page.map((r: any) => r.question);

  test("a team with more answers in the week than the live read takes: it says so, and a page from its oldest brings the rest, ties too", async () => {
    const { t, shared, team, mate, me, as } = await setup();
    // The last two past the cap: one answered in the same millisecond as the oldest the live read takes, one before it.
    await many(t, CAP + 2, (i) => ({ conversation_id: shared, user_id: mate, team_id: team, ...(i === CAP ? { resolved_at: at(CAP - 1) } : {}) }));
    const live: any = await as(me).query(api.decisionTeamList.listForTeam, { workspace: `team:${team}`, reach: true });
    expect([live.rows.length, live.capped]).toEqual([CAP, true]);
    const oldest = Math.min(...live.rows.map((r: any) => r.resolved_at));
    const sent = new Set(live.rows.map((r: any) => r.question));
    const rest = (await older(as(me), `team:${team}`, oldest + 1)).filter((q: string) => !sent.has(q));
    expect(sent.size + rest.length).toBe(CAP + 2);
    // A client from before `reach` reads the rows alone.
    expect(await as(me).query(api.decisionTeamList.listForTeam, { workspace: `team:${team}` })).toHaveLength(CAP);
  });

  test("a personal workspace whose newest answers are all a team's: the live read is capped with none to send, and a page from the newest brings its own", async () => {
    const { t, shared, team, mate, as } = await setup();
    await many(t, CAP + 1, (i) => ({ conversation_id: shared, user_id: mate, team_id: i < CAP ? team : undefined }));
    const live: any = await as(mate).query(api.decisionTeamList.listForTeam, { workspace: `user:${mate}`, reach: true });
    expect(live).toEqual({ rows: [], capped: true });
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 40; i++) {
      const res: any = await as(mate).query(api.decisionTeamList.listAnsweredPage, { workspace: `user:${mate}`, before: NOW + DAY, paginationOpts: { numItems: 100, cursor } });
      seen.push(...res.page.map((r: any) => r.question));
      if (res.isDone) break;
      cursor = res.continueCursor;
    }
    expect(seen).toEqual([`Q${CAP}`]);
  });

  test("a week the live read holds whole is not capped", async () => {
    const { decide, shared, team, me, as } = await setup();
    await decide(shared, { question: "This week", resolved_at: NOW - DAY });
    const live: any = await as(me).query(api.decisionTeamList.listForTeam, { workspace: `team:${team}`, reach: true });
    expect([live.rows.length, live.capped]).toEqual([1, false]);
  });

  test("a page tells a teammate nothing of a private session's card it skipped, not even when it was answered", async () => {
    const { decide, shared, hidden, team, me, as } = await setup();
    await decide(shared, { question: "Readable", resolved_at: BEFORE - DAY });
    await decide(hidden, { question: "Private", resolved_at: BEFORE - 2 * DAY });
    const res: any = await as(me).query(api.decisionTeamList.listAnsweredPage, { workspace: `team:${team}`, before: BEFORE, paginationOpts: { numItems: 10, cursor: null } });
    expect(res.page.map((r: any) => r.question)).toEqual(["Readable"]);
    expect(Object.keys(res).sort()).toEqual(["continueCursor", "isDone", "page"]);
    expect(res.page[0].team_workspace).toBe(`team:${team}`);
  });

  test("someone outside the team reads nothing of it", async () => {
    const { decide, shared, team, outsider, as } = await setup();
    await decide(shared, { question: "Old", resolved_at: BEFORE - DAY, context_md: "zebra" });
    expect(await walk(as(outsider), `team:${team}`)).toEqual([]);
    expect(await search(as(outsider), `team:${team}`, "zebra")).toEqual([]);
  });

  test("search finds a card by its question, context, an option or its typed answer, and never a private session's for another reader", async () => {
    const { decide, shared, hidden, team, me, mate, as } = await setup();
    await decide(shared, { question: "Ship the walrus migration?", resolved_at: BEFORE - 40 * DAY });
    await decide(shared, { question: "By context", context_md: "The **pelican** report says so.", resolved_at: BEFORE - 41 * DAY });
    await decide(shared, { question: "By option", options: [{ label: "Keep", description: "keeps the narwhal cache" }, { label: "Drop" }], resolved_at: BEFORE - 42 * DAY });
    await decide(shared, { question: "By answer", answer_index: undefined, answer_text: "only the flamingo path", resolved_at: BEFORE - 43 * DAY });
    await decide(hidden, { question: "Private", context_md: "pelican notes", resolved_at: BEFORE - 44 * DAY });
    const ws = `team:${team}`;
    expect(await search(as(me), ws, "walrus")).toEqual(["Ship the walrus migration?"]);
    expect(await search(as(me), ws, "pelican")).toEqual(["By context"]);
    expect(await search(as(me), ws, "narwhal")).toEqual(["By option"]);
    expect(await search(as(me), ws, "flamingo")).toEqual(["By answer"]);
    expect((await search(as(mate), ws, "pelican")).sort()).toEqual(["By context", "Private"]);
  });

  test("the personal workspace pages and searches the viewer's own cards routed to no team", async () => {
    const { decide, shared, team, mate, me, as } = await setup();
    await decide(shared, { question: "Personal", team_id: undefined, context_md: "otter", resolved_at: BEFORE - DAY });
    await decide(shared, { question: "Team", context_md: "otter", resolved_at: BEFORE - DAY });
    expect(await walk(as(mate), `user:${mate}`)).toEqual(["Personal"]);
    expect(await search(as(mate), `user:${mate}`, "otter")).toEqual(["Personal"]);
    expect(await walk(as(me), `user:${mate}`)).toEqual([]);
    expect(await search(as(mate), `team:${team}`, "otter")).toEqual(["Team"]);
  });
});

describe("decision_search follows the decision", () => {
  const searchRows = (t: any, id: Id<"session_decisions">) =>
    t.run(async (ctx: any) => ctx.db.query("decision_search").withIndex("by_decision", (q: any) => q.eq("decision_id", id)).collect());

  test("an answer adds the row, an edit re-derives it, a reopen drops it", async () => {
    const { t, decide, shared } = await setup();
    const id = await decide(shared, { status: "pending", answer_index: undefined, question: "Open one" });
    expect(await searchRows(t, id)).toEqual([]);
    const patch = (fields: Record<string, unknown>) => t.run(async (ctx) => makeDecisionSearchDb(ctx.db, ctx.db).patch(id, fields));
    await patch({ status: "answered", answer_index: 1, resolved_at: NOW });
    expect((await searchRows(t, id)).map((r: any) => r.text)).toEqual(["Open one Left Right"]);
    await patch({ context_md: "now with a heron" });
    expect((await searchRows(t, id))[0].text).toContain("heron");
    await patch({ status: "pending", answer_index: undefined, resolved_at: undefined });
    expect(await searchRows(t, id)).toEqual([]);
  });

  test("the backfill counts on a dry run, then writes a row for every answered card written before the layer", async () => {
    const { t, shared, mate, team } = await setup();
    const raw = await t.run(async (ctx) =>
      ctx.db.insert("session_decisions", {
        conversation_id: shared, session_id: "s", user_id: mate, team_id: team, question: "From before", options: [{ label: "A" }],
        blocking: true, status: "answered", answer_index: 0, created_at: NOW - 200 * DAY, resolved_at: NOW - 199 * DAY,
      }),
    );
    const dry: any = await t.mutation(internal.decisionSearchBackfill.run, {});
    expect(dry).toMatchObject({ dryRun: true, scanned: 1, inserted: 1, byTeam: { [team]: 1 } });
    expect(await searchRows(t, raw)).toEqual([]);
    const wet: any = await t.mutation(internal.decisionSearchBackfill.run, { dryRun: false });
    expect(wet).toMatchObject({ inserted: 1 });
    expect(await searchRows(t, raw)).toHaveLength(1);
    expect(await t.mutation(internal.decisionSearchBackfill.run, { dryRun: false })).toMatchObject({ inserted: 0, replaced: 0 });
  });
});
