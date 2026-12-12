// The person-typed backfill (priorityTypedBackfill): a session nobody typed in
// that a machine filed (the pass, the classifier, or inheritance onto a worker
// or station) lets go of its priority, and a milestone ref naming it goes; the
// person's placements, an ordinary session's known link, forks and every
// session the person typed in stay. Dry by default, and a second run changes
// nothing.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { typedIn, world } from "./priorityPassRun.testkit";

setDefaultTimeout(60_000);

const fn = internal as any;

async function backfillWorld() {
  const w = await world();
  const ids = await w.t.run(async (ctx) => {
    const prio = (short_id: string) => ctx.db.insert("priorities", {
      user_id: w.ana, workspace: w.team, short_id, title: `Priority ${short_id}`, summary: "", status: "active", ai_rank: 1,
      steps: [{ key: "s1", title: "Grader under 10%", tier: "critical", tier_set_by: "pass", refs: [], done: false }],
      first_seen_at: 1, last_active_at: w.now, pass_at: 1, created_at: 1, updated_at: 1, session_count: 0,
    } as any);
    const p1 = await prio("pri-1");
    const p2 = await prio("pri-2");
    const make = (short_id: string, fields: Record<string, unknown>) => ctx.db.insert("conversations", {
      user_id: w.ana, agent_type: "claude_code", session_id: short_id, short_id, title: short_id, team_id: w.acme, is_private: false, team_visibility: "full",
      started_at: 1, updated_at: 1, message_count: 3, status: "active", priority_id: p1, priority_step_key: "s1", ...fields,
    } as any);
    const worker = { is_subagent: true, parent_conversation_id: w.teamConv, spawned_by_conversation_id: w.teamConv };
    await ctx.db.patch(w.teamConv, { priority_id: p1, priority_step_key: "s1" } as any);
    const s = {
      passWorker: await make("jx7pwrk", { ...worker }),
      inheritedWorker: await make("jx7iwrk", { ...worker, priority_set_by: "link" }),
      // A worker a milestone's Start created under a plan's session (dispatch milestoneStart): a known link to the
      // milestone pressed, which its parent's placement does not match.
      startWorker: await make("jx7strt", { ...worker, priority_set_by: "link", priority_step_key: undefined }),
      station: await make("jx7stat", { is_subagent: true, is_workflow_sub: true, workflow_run_id: "run-1", priority_set_by: "classifier" }),
      taskLinked: await make("jx7task", { priority_set_by: "link" }),
      placed: await make("jx7plcd", { priority_set_by: "person" }),
      fork: await make("jx7fork", { forked_from: w.teamConv }),
      typedWorker: await make("jx7twrk", { ...worker, priority_set_by: "classifier" }),
      // On the second priority, so a run of one priority a page reaches it on the next page.
      otherWorker: await make("jx7owrk", { ...worker, priority_id: p2 }),
    };
    await typedIn(ctx, s.typedWorker);
    // The milestone names the pass's worker, Ana's own session and a task.
    await ctx.db.patch(p1, { steps: [{ key: "s1", title: "Grader under 10%", tier: "critical", tier_set_by: "pass", refs: [{ kind: "session", id: "jx7pwrk" }, { kind: "session", id: "jx7team" }, { kind: "task", id: "ct-1" }], done: false }], session_count: 8 } as any);
    return { p1, p2, ...s };
  });
  return { ...w, ...ids };
}

describe("the person-typed backfill", () => {
  test("lets go of what a machine filed and nobody typed in, drops the milestone refs naming it, keeps the rest, and a second run changes nothing", async () => {
    const w = await backfillWorld();
    const on = (id: Id<"conversations">) => w.conversation(id).then((c) => c!.priority_id ?? null);
    const stepRefs = () => w.t.run(async (ctx) => (await ctx.db.get(w.p1))!.steps[0].refs);

    const dry = await w.t.mutation(fn.priorityTypedBackfill.run, { numItems: 1 });
    expect(dry).toMatchObject({ dryRun: true, released: 3, refs_dropped: 1, kept_person: 1, kept_link: 2, kept_fork: 1, kept_typed: 2, done: false });
    expect(await on(w.passWorker)).toBe(w.p1);
    expect(await stepRefs()).toHaveLength(3);

    const real = await w.t.mutation(fn.priorityTypedBackfill.run, { dryRun: false, numItems: 1 });
    expect(real).toMatchObject({ dryRun: false, released: 3, refs_dropped: 1 });
    expect([await on(w.passWorker), await on(w.inheritedWorker), await on(w.station)]).toEqual([null, null, null]);
    expect([await on(w.teamConv), await on(w.taskLinked), await on(w.startWorker), await on(w.placed), await on(w.fork), await on(w.typedWorker)]).toEqual([w.p1, w.p1, w.p1, w.p1, w.p1, w.p1]);
    expect(await stepRefs()).toEqual([{ kind: "session", id: "jx7team" }, { kind: "task", id: "ct-1" }]);
    expect((await w.t.run((ctx) => ctx.db.get(w.p1)))!.session_count).toBe(6);

    // The next page holds the second priority.
    const next = await w.t.mutation(fn.priorityTypedBackfill.run, { dryRun: false, numItems: 1, cursor: real.cursor });
    expect(next).toMatchObject({ released: 1, done: true });
    expect(await on(w.otherWorker)).toBeNull();

    const again = await w.t.mutation(fn.priorityTypedBackfill.run, { dryRun: false, numItems: 10 });
    expect(again).toMatchObject({ released: 0, refs_dropped: 0, done: true });
  });
});
