// The server's own dry run of the decision backfills (decisionBackfillJob.ts), under convex-test: the cron starts it
// once, it counts the team_id it would set, change and clear, leaves priority cards alone, counts the closed pages
// whose team the stamp would open or close, and the search rows it would write, and it writes none of them. A dead
// page chain is picked up from the saved cursor, and stops as failed after five tries; a finished run never starts again.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { MAX_ATTEMPTS, PAGES_NOTE, RUN_NAME, STALE_MS, searchAfterTeamWrite } from "./decisionBackfillJob";
import { searchBackfillPage } from "./decisionSearchBackfill";

setDefaultTimeout(120_000);

async function setup() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const me = await ctx.db.insert("users", { name: "Me", email: "me@acme.dev" } as any);
    const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME1234", created_at: 1 } as any);
    const other = await ctx.db.insert("teams", { name: "Else", invite_code: "ELSE1234", created_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: me, team_id: team, role: "member", joined_at: 1 } as any);
    const conv = (extra: Record<string, unknown>) =>
      ctx.db.insert("conversations", {
        user_id: me, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: 1, updated_at: 1, message_count: 0, status: "active", ...extra,
      } as any);
    const inTeam = await conv({ team_id: team, is_private: false, team_visibility: "full" });
    const personal = await conv({});
    // Written straight to the table, as the decisions answered before ct-119216 were: no search rows.
    const decide = (conversation: Id<"conversations">, extra: Record<string, unknown>) =>
      ctx.db.insert("session_decisions", {
        conversation_id: conversation, session_id: "s", user_id: me, question: "Which way?", options: [{ label: "Left" }, { label: "Right" }],
        blocking: true, status: "answered", answer_index: 0, created_at: 1_000, resolved_at: 2_000, ...extra,
      } as any);
    const decisions = {
      // Its closed pages: pg-set alone, and pg-both, which also hangs on the changed card.
      set: await decide(inTeam, { report_slug: "pg-set", options: [{ label: "Left", page_slug: "pg-both" }, { label: "Right" }] }),
      changed: await decide(inTeam, { team_id: other, report_slug: "pg-both" }),
      cleared: await decide(personal, { team_id: team }),
      same: await decide(inTeam, { team_id: team }),
      // Routed by its workspace, not its session: the backfill leaves its team as it is.
      priority: await decide(inTeam, { team_id: other, priority_card: { changes: [] } }),
      // First on pg-moved's card_gate, but its page was republished for a later card: it names that page no more.
      renamed: await decide(inTeam, { report_slug: "pg-elsewhere" }),
      later: await decide(inTeam, { report_slug: "pg-moved" }),
      open: await decide(inTeam, { status: "pending", answer_index: undefined, resolved_at: undefined }),
    };
    const page = async (slug: string, card_gate: Id<"session_decisions">[]) =>
      ctx.db.insert("artifacts", {
        slug, user_id: me, title: "A page", storage_id: await ctx.storage.store(new Blob(["<h1>x</h1>"], { type: "text/html" })),
        size: 9, version: 1, owner_key: `${slug}-owner`, card_gate, created_at: 1, updated_at: 1,
      } as any);
    await page("pg-set", [decisions.set]);
    await page("pg-both", [decisions.set, decisions.changed]);
    await page("pg-moved", [decisions.renamed, decisions.later]);
    return { team, other, decisions };
  });
  return { t, ...ids };
}

const runRow = (t: any) => t.run((ctx: any) => ctx.db.query("decision_backfill_runs").withIndex("by_name", (q: any) => q.eq("name", RUN_NAME)).first());

/** Every page the run would take, called in turn as the scheduler would. */
async function drain(t: any) {
  for (let i = 0; i < 20; i++) {
    const run = await runRow(t);
    if (!run || run.status !== "running") return run;
    await t.mutation(internal.decisionBackfillJob.page, { run: run._id });
  }
  throw new Error("the run never finished");
}

const searchDry = (t: any) => t.run((ctx: any) => searchBackfillPage(ctx, { dryRun: true, cursor: null, numItems: 50 }));

describe("the decision backfills' dry run", () => {
  test("starts once and counts set, changed, cleared, priority cards and pages apart, writing nothing", async () => {
    const { t, team, other, decisions } = await setup();
    expect(await t.mutation(internal.decisionBackfillJob.tend, {})).toBe("started");
    expect(await t.mutation(internal.decisionBackfillJob.tend, {})).toBe("running");
    const done = await drain(t);
    expect(done.status).toBe("done");
    expect(done.team).toMatchObject({ scanned: 7, stamped: 5, set: 3, changed: 1, cleared: 1, priority: 1 });
    // pg-set and pg-both open to the team when the set card is stamped, pg-both counted once, at the set card; pg-moved
    // once, at the later card, the first stamped one that still names it.
    expect(done.team).toMatchObject({ pageOpens_set: 3, pageOpens_changed: 0, pageOpens_cleared: 0, pageCloses_set: 0, pageCloses_changed: 0, pageCloses_cleared: 0, pageCardsPrivate: 0, pagesUnread: 0 });
    expect(done.search).toMatchObject({ scanned: 7, inserted: 7, replaced: 0, deleted: 0 });

    const after = await t.run(async (ctx: any) => ({
      set: (await ctx.db.get(decisions.set)).team_id,
      changed: (await ctx.db.get(decisions.changed)).team_id,
      cleared: (await ctx.db.get(decisions.cleared)).team_id,
      priority: (await ctx.db.get(decisions.priority)).team_id,
      searchRows: (await ctx.db.query("decision_search").collect()).length,
    }));
    expect(after).toEqual({ set: undefined, changed: other, cleared: team, priority: other, searchRows: 0 });

    expect(await t.mutation(internal.decisionBackfillJob.tend, {})).toBe("done");
    expect(await t.run((ctx: any) => ctx.db.query("decision_backfill_runs").collect())).toHaveLength(1);
  });

  test("the team write itself writes the search rows of the cards it touches, so the search step finds that many fewer", async () => {
    const { t, decisions, team } = await setup();
    expect((await searchDry(t)).inserted).toBe(7);
    // The real write, through the wrapped db as any later run of it would be: never done by the job.
    const wrote = await t.mutation(internal.decisionTeamBackfill.run, { dryRun: false, status: "answered", since: 0, numItems: 50 });
    expect(wrote).toMatchObject({ stamped: 5, priority: 1 });
    expect(await t.run(async (ctx: any) => ((await ctx.db.get(decisions.priority)).team_id))).not.toBe(team);
    expect(await t.run(async (ctx: any) => (await ctx.db.query("decision_search").collect()).length)).toBe(5);
    const after = await searchDry(t);
    expect(after).toMatchObject({ inserted: 2, replaced: 0 });
    expect(searchAfterTeamWrite({ set: 3, changed: 1, cleared: 1 })).toContain("up to 5 inserted by the team write");
  });

  test("a run whose page chain died is picked up from where it stopped, and stops as failed after five tries", async () => {
    const { t } = await setup();
    await t.mutation(internal.decisionBackfillJob.tend, {});
    const stale = async () => {
      const run = await runRow(t);
      await t.run((ctx: any) => ctx.db.patch(run._id, { updated_at: Date.now() - STALE_MS - 1 }));
      return t.mutation(internal.decisionBackfillJob.tend, {});
    };
    for (let i = 1; i < MAX_ATTEMPTS; i++) expect(await stale()).toBe("resumed");
    expect(await stale()).toBe("failed");
    expect(await runRow(t)).toMatchObject({ status: "failed", step: "team" });
    expect(await t.mutation(internal.decisionBackfillJob.tend, {})).toBe("failed");
  });

  test("a page that gets through resets the tries", async () => {
    const { t } = await setup();
    await t.mutation(internal.decisionBackfillJob.tend, {});
    const run = await runRow(t);
    await t.mutation(internal.decisionBackfillJob.page, { run: run._id });
    expect((await runRow(t)).attempts).toBe(0);
  });

  test("says whether the search counts would come out differently after the team write", () => {
    expect(searchAfterTeamWrite({ set: 0, changed: 0, cleared: 0 })).toStartWith("same");
    expect(searchAfterTeamWrite({ set: 2, changed: 1, cleared: 1 })).toContain("insert up to 4 fewer, and replaced would not grow");
  });

  test("has no way to start a write: every page passes the one dry-run constant, and nothing takes a flag", () => {
    const src = readFileSync(new URL("./decisionBackfillJob.ts", import.meta.url), "utf8");
    expect(src).toContain("const DRY_RUN = true;");
    const passed = [...src.matchAll(/dryRun: (\w+)/g)].map((m) => m[1]);
    expect(passed.length).toBeGreaterThan(0);
    expect(new Set(passed)).toEqual(new Set(["DRY_RUN"]));
    expect(src).not.toMatch(/v\.boolean\(\)/);
  });
});

describe("the staff view of the totals", () => {
  async function viewers() {
    const { t } = await setup();
    const as = async (extra: Record<string, unknown>) => {
      const id = await t.run((ctx) => ctx.db.insert("users", { name: "Viewer", email: `${crypto.randomUUID()}@acme.dev`, ...extra } as any));
      return t.withIdentity({ subject: `${id}|session` });
    };
    // role "admin" marks every team founder, never staff.
    return { t, staff: await as({ staff: true }), founder: await as({ role: "admin" }) };
  }

  test("staff see the counts, with no cursor and no id, midway and at the end", async () => {
    const { t, staff } = await viewers();
    await t.mutation(internal.decisionBackfillJob.tend, {});
    const { _id: id } = await runRow(t);
    await t.run((ctx: any) => ctx.db.patch(id, { cursor: "secret-cursor" }));
    const midway = await staff.query(api.decisionBackfillJob.staffTotals, {});
    expect(midway?.run).toMatchObject({ name: RUN_NAME, status: "running", step: "team", attempts: 1 });
    expect(JSON.stringify(midway)).not.toContain("secret-cursor");

    await t.run((ctx: any) => ctx.db.patch(id, { cursor: undefined }));
    const row = await drain(t);
    const { _id, _creationTime, ...shown } = row;
    expect(await staff.query(api.decisionBackfillJob.staffTotals, {})).toEqual({ run: shown, pagesNote: PAGES_NOTE });
    expect(shown.team).toMatchObject({ set: 3, changed: 1, cleared: 1 });
    expect(Object.keys(shown)).not.toContain("cursor");
  });

  test("a signed-in person who isn't staff and a signed-out caller get nothing", async () => {
    const { t, founder } = await viewers();
    await t.mutation(internal.decisionBackfillJob.tend, {});
    await drain(t);
    expect(await founder.query(api.decisionBackfillJob.staffTotals, {})).toBeNull();
    expect(await t.query(api.decisionBackfillJob.staffTotals, {})).toBeNull();
  });

  test("before the run has started there is no row, and looking starts none", async () => {
    const { t, staff } = await viewers();
    expect(await staff.query(api.decisionBackfillJob.staffTotals, {})).toEqual({ run: null, pagesNote: PAGES_NOTE });
    expect(await runRow(t)).toBeNull();
  });
});
