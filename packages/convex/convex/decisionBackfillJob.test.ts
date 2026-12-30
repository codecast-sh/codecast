// The server's own dry run of the decision backfills (decisionBackfillJob.ts), under convex-test: the cron starts it
// once, it counts the team_id it would set, change and clear and the search rows it would write, and it writes
// neither. A dead page chain is picked up from the saved cursor; a finished run never starts again.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { RUN_NAME, STALE_MS, searchAfterTeamWrite } from "./decisionBackfillJob";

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
      set: await decide(inTeam, {}),
      changed: await decide(inTeam, { team_id: other }),
      cleared: await decide(personal, { team_id: team }),
      same: await decide(inTeam, { team_id: team }),
      open: await decide(inTeam, { status: "pending", answer_index: undefined, resolved_at: undefined }),
    };
    return { team, other, decisions };
  });
  return { t, ...ids };
}

const runRow = (t: any) => t.run((ctx: any) => ctx.db.query("decision_backfill_runs").withIndex("by_name", (q: any) => q.eq("name", RUN_NAME)).first());

/** Every page the run would take, called in turn as the scheduler would. */
async function drain(t: any) {
  for (let i = 0; i < 20; i++) {
    const run = await runRow(t);
    if (!run || run.status === "done") return run;
    await t.mutation(internal.decisionBackfillJob.page, { run: run._id });
  }
  throw new Error("the run never finished");
}

describe("the decision backfills' dry run", () => {
  test("starts once, counts set, changed and cleared apart, and the search rows it would write, writing neither", async () => {
    const { t, team, other, decisions } = await setup();
    expect(await t.mutation(internal.decisionBackfillJob.tend, {})).toBe("started");
    expect(await t.mutation(internal.decisionBackfillJob.tend, {})).toBe("running");
    const done = await drain(t);
    expect(done.status).toBe("done");
    expect(done.team).toMatchObject({ scanned: 4, stamped: 3, set: 1, changed: 1, cleared: 1 });
    expect(done.search).toMatchObject({ scanned: 4, inserted: 4, replaced: 0, deleted: 0 });

    const after = await t.run(async (ctx: any) => ({
      set: (await ctx.db.get(decisions.set)).team_id,
      changed: (await ctx.db.get(decisions.changed)).team_id,
      cleared: (await ctx.db.get(decisions.cleared)).team_id,
      searchRows: (await ctx.db.query("decision_search").collect()).length,
    }));
    expect(after).toEqual({ set: undefined, changed: other, cleared: team, searchRows: 0 });

    expect(await t.mutation(internal.decisionBackfillJob.tend, {})).toBe("done");
    expect(await t.run((ctx: any) => ctx.db.query("decision_backfill_runs").collect())).toHaveLength(1);
  });

  test("a run whose page chain died is picked up from where it stopped", async () => {
    const { t } = await setup();
    await t.mutation(internal.decisionBackfillJob.tend, {});
    const run = await runRow(t);
    await t.run((ctx: any) => ctx.db.patch(run._id, { updated_at: Date.now() - STALE_MS - 1 }));
    expect(await t.mutation(internal.decisionBackfillJob.tend, {})).toBe("resumed");
    expect((await drain(t)).status).toBe("done");
  });

  test("says whether the search counts would come out differently after the team write", () => {
    expect(searchAfterTeamWrite({ set: 0, changed: 0, cleared: 0 })).toStartWith("same");
    expect(searchAfterTeamWrite({ set: 2, changed: 1, cleared: 1 })).toContain("changes the team_id of 4 answered decisions");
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
