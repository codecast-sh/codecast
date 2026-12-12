// Fix work and workflow stations stay off the priorities list (ct-103717,
// lib/priorityFixSessions): a station of any flow and a session working a bug
// never reach the pass or the per-session classifier; an ordinary session and
// a /design session do; and the backfill lets go of the fix work the pass or
// classifier placed before, keeping what the person placed and the stations
// that are not fix work. A milestone's task still counts toward done.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { H, pass, stubModel, typedIn, world } from "./priorityPassRun.testkit";
import * as backfill from "./priorityFixSessionBackfill";

setDefaultTimeout(60_000);

const model = stubModel();
const fn = internal as any;
type World = Awaited<ReturnType<typeof world>>;

/** Ana's sessions in Acme: a fix-flow station, a session on a bug, a station of a bug's run on another flow, a /design session and an ordinary one. */
async function fixWorld() {
  const w = await world();
  const ids = await w.t.run(async (ctx) => {
    // Each typed in, so only what each session is keeps it out.
    const make = async (short_id: string, fields: Record<string, unknown> = {}) => {
      const id = await ctx.db.insert("conversations", {
        user_id: w.ana, agent_type: "claude_code", session_id: short_id, short_id, title: `Session ${short_id}`, first_prompt: `work on ${short_id}`,
        team_id: w.acme, is_private: false, team_visibility: "full", started_at: w.now - 2 * H, updated_at: w.now - H, message_count: 3, status: "active", ...fields,
      } as any);
      await typedIn(ctx, id);
      return id;
    };
    const task = async (short_id: string, task_type: string) =>
      ctx.db.insert("tasks", { user_id: w.ana, team_id: w.acme, workspace: w.team, short_id, title: `Task ${short_id}`, task_type, priority: "medium", source: "human", status: "in_progress", created_at: 1, updated_at: 1 } as any);
    const workflow = (slug: string) => ctx.db.insert("workflows", { user_id: w.ana, name: slug, slug, nodes: [], edges: [], created_at: 1, updated_at: 1 } as any);
    const fixFlow = await workflow("acme-fix");
    const change = await workflow("change");
    await ctx.db.insert("live_flows", { workspace: w.team, team_id: w.acme, workflow_id: fixFlow, on: true, changed_by: w.ana, changed_at: 1, created_at: 1 });
    const featureTask = await task("ct-1", "feature");
    const bugTask = await task("ct-2", "bug");
    // A station agent: a subagent whose parent is its run's log, with no run id of its own (as stations are stored).
    const station = async (short_id: string, workflow_id: Id<"workflows">, task_id: Id<"tasks">) => {
      const run = await ctx.db.insert("workflow_runs", { user_id: w.ana, workflow_id, task_id, workspace: w.team, status: "running", node_statuses: [], created_at: 1, updated_at: 1 } as any);
      const log = await make(`${short_id}log`, { workflow_run_id: run, is_workflow_primary: true });
      return make(short_id, { is_subagent: true, parent_conversation_id: log, title: `Ground · ${short_id}` });
    };
    return {
      fixStation: await station("jx7fix", fixFlow, featureTask),
      bugStation: await station("jx7bugrun", change, bugTask),
      changeStation: await station("jx7chg", change, featureTask),
      bugSession: await make("jx7bug", { active_task_id: bugTask }),
      featureSession: await make("jx7feat", { active_task_id: featureTask }),
      design: await make("jx7design", { title: "Priorities page design", first_prompt: "/design a page that shows the ten priorities" }),
      plain: w.teamConv,
    };
  });
  return { ...w, ...ids };
}

const touch = async (w: World, ids: Id<"conversations">[]) => {
  for (const id of ids) await w.pin(w.ana, id, w.now - H, "Working on it");
};

describe("the pass", () => {
  test("never reads a station of any flow or a session working a bug; reads a /design session and ordinary ones", async () => {
    const w = await fixWorld();
    await touch(w, [w.fixStation, w.bugStation, w.bugSession, w.featureSession, w.design, w.plain, w.changeStation]);
    const { input } = await w.t.query(pass.passInputs, { user_id: w.ana, workspace: w.team });
    const read = input.sessions.map((s: { id: string }) => s.id).sort();
    expect(read).toEqual(["jx7design", "jx7feat", "jx7team"]);
  });

  test("a milestone's task a station carried still reaches the pass, with its status, through the milestone's refs", async () => {
    const w = await fixWorld();
    await w.t.run(async (ctx) => {
      await ctx.db.insert("priorities", {
        user_id: w.ana, workspace: w.team, short_id: "pri-1", title: "Trusted evals", summary: "going", status: "active", ai_rank: 1,
        steps: [{ key: "s1", title: "Grader under 10%", tier: "critical", tier_set_by: "pass", refs: [{ kind: "task", id: "ct-1" }], done: false }],
        first_seen_at: 1, last_active_at: w.now, pass_at: 1, created_at: 1, updated_at: 1, session_count: 0,
      } as any);
    });
    await touch(w, [w.changeStation]);
    const { input } = await w.t.query(pass.passInputs, { user_id: w.ana, workspace: w.team });
    expect(input.sessions).toEqual([]);
    expect(input.step_tasks).toEqual([{ short_id: "ct-1", title: "Task ct-1", status: "in_progress" }]);
  });

  test("a run's task and pull request reach the pass on the session that started it, though its stations do not", async () => {
    const w = await fixWorld();
    await w.t.run(async (ctx) => {
      const run = (await ctx.db.get((await ctx.db.get(w.changeStation))!.parent_conversation_id!))!.workflow_run_id!;
      await ctx.db.patch(run, { spawner_conversation_id: w.design, pr: { repository: "acme/app", number: 9, first_head_sha: "a", head_sha: "b", at: w.now - 2 * H }, merge: { sha: "c", branch: "x", into: "main", at: w.now - H } } as any);
    });
    await touch(w, [w.design, w.changeStation]);
    const { input } = await w.t.query(pass.passInputs, { user_id: w.ana, workspace: w.team });
    expect(input.sessions).toHaveLength(1);
    expect(input.sessions[0]).toMatchObject({ id: "jx7design", tasks: [{ short_id: "ct-1", status: "in_progress" }], prs: [{ ref: "acme/app#9", merged: true }] });
  });

  test("a session that started more than ten runs hands the pass its newest, whatever their status", async () => {
    const w = await fixWorld();
    await w.t.run(async (ctx) => {
      const sample = (await ctx.db.get((await ctx.db.get((await ctx.db.get(w.changeStation))!.parent_conversation_id!))!.workflow_run_id!))!;
      for (let i = 0; i < 12; i++) await ctx.db.insert("workflow_runs", { user_id: w.ana, workflow_id: sample.workflow_id, workspace: w.team, status: "completed", node_statuses: [], created_at: 1, updated_at: 1, spawner_conversation_id: w.design } as any);
      await ctx.db.insert("workflow_runs", {
        user_id: w.ana, workflow_id: sample.workflow_id, task_id: sample.task_id, workspace: w.team, status: "running", node_statuses: [], created_at: 1, updated_at: 1, spawner_conversation_id: w.design,
        pr: { repository: "acme/app", number: 11, first_head_sha: "a", head_sha: "b", at: w.now - 2 * H },
      } as any);
    });
    await touch(w, [w.design]);
    const { input } = await w.t.query(pass.passInputs, { user_id: w.ana, workspace: w.team });
    expect(input.sessions[0]).toMatchObject({ id: "jx7design", tasks: [{ short_id: "ct-1" }], prs: [{ ref: "acme/app#11", merged: false }] });
  });
});

describe("the classifier", () => {
  test("is never asked about a session working a bug; an ordinary session is asked", async () => {
    const w = await fixWorld();
    await w.t.run(async (ctx) => {
      await ctx.db.patch(w.acme, { features: { priorities: true, priority_classifier: true } } as any);
      await ctx.db.insert("priorities", {
        user_id: w.ana, workspace: w.team, short_id: "pri-1", title: "Trusted evals", summary: "going", status: "active", ai_rank: 1,
        steps: [{ key: "s1", title: "Grader under 10%", tier: "critical", tier_set_by: "pass", refs: [], done: false }],
        first_seen_at: 1, last_active_at: w.now, pass_at: 1, created_at: 1, updated_at: 1, session_count: 0,
      } as any);
    });
    model.reply = () => JSON.stringify({ reason: "fits", choice: "new" });
    for (const id of [w.bugSession, w.design]) await w.t.mutation(fn.titleGeneration.setTitleAndSubtitle, { conversation_id: id, title: "Retry the grader", subtitle: "sub" });
    const asked = await w.t.run(async (ctx) => (await ctx.db.query("priority_classifications").collect()).map((r) => r.conversation_id));
    expect(asked).toEqual([w.design]);

    // An ask already pending when its session took a bug stands down without a model call.
    const row = await w.t.run(async (ctx) => {
      const bugTask = (await ctx.db.get(w.bugSession))!.active_task_id;
      await ctx.db.patch(w.design, { active_task_id: bugTask });
      return (await ctx.db.query("priority_classifications").first())!._id;
    });
    expect(await w.t.query(fn.priorityClassifier.classifierInput, { classification_id: row })).toEqual({ skip: "fix work" });
  });
});

describe("the backfill", () => {
  test("lets go of fix work the pass or classifier placed, keeps the person's, ordinary ones and other stations, recounts, and a second run moves nothing", async () => {
    const w = await fixWorld();
    const prio = await w.t.run(async (ctx) => {
      const id = await ctx.db.insert("priorities", {
        user_id: w.ana, workspace: w.team, short_id: "pri-9", title: "Acme polish", summary: "small fixes", status: "active", ai_rank: 1, steps: [],
        first_seen_at: 1, last_active_at: w.now, pass_at: 1, created_at: 1, updated_at: 1, session_count: 5,
      } as any);
      await ctx.db.patch(w.fixStation, { priority_id: id });
      await ctx.db.patch(w.bugSession, { priority_id: id, priority_set_by: "classifier" });
      await ctx.db.patch(w.bugStation, { priority_id: id, priority_set_by: "person" });
      await ctx.db.patch(w.plain, { priority_id: id, priority_set_by: "pass" });
      await ctx.db.patch(w.design, { priority_id: id });
      await ctx.db.patch(w.changeStation, { priority_id: id, priority_set_by: "pass" });
      return id;
    });
    const dry = await w.t.mutation(fn.priorityFixSessionBackfill.run, {});
    expect(dry).toMatchObject({ dryRun: true, released: 2, kept_person: 1, done: true });
    expect((await w.conversation(w.fixStation))!.priority_id).toBe(prio);

    expect(await w.t.mutation(fn.priorityFixSessionBackfill.run, { dryRun: false })).toMatchObject({ released: 2, kept_person: 1 });
    const on = (id: Id<"conversations">) => w.conversation(id).then((c) => c!.priority_id ?? null);
    expect([await on(w.fixStation), await on(w.bugSession)]).toEqual([null, null]);
    expect([await on(w.bugStation), await on(w.plain), await on(w.design), await on(w.changeStation)]).toEqual([prio, prio, prio, prio]);
    expect((await w.t.run((ctx) => ctx.db.get(prio)))!.session_count).toBe(4);
    expect(await w.t.mutation(fn.priorityFixSessionBackfill.run, { dryRun: false })).toMatchObject({ released: 0, kept_person: 1 });
  });

  test("a priority holding more fix work than one run may release is finished by the runs after it", async () => {
    const w = await fixWorld();
    const total = backfill.RELEASE_BUDGET + 7;
    const prio = await w.t.run(async (ctx) => {
      const id = await ctx.db.insert("priorities", {
        user_id: w.ana, workspace: w.team, short_id: "pri-9", title: "Acme polish", summary: "small fixes", status: "active", ai_rank: 1, steps: [],
        first_seen_at: 1, last_active_at: w.now, pass_at: 1, created_at: 1, updated_at: 1, session_count: total,
      } as any);
      const { _id, _creationTime, ...bug } = (await ctx.db.get(w.bugSession))!;
      for (let i = 0; i < total; i++) await ctx.db.insert("conversations", { ...bug, short_id: `jx7many${i}`, session_id: `jx7many${i}`, priority_id: id, priority_set_by: "pass" } as any);
      return id;
    });
    const first = await w.t.mutation(fn.priorityFixSessionBackfill.run, { dryRun: false });
    expect(first).toMatchObject({ released: backfill.RELEASE_BUDGET, done: false });
    const second = await w.t.mutation(fn.priorityFixSessionBackfill.run, { dryRun: false, cursor: first.cursor, resume: first.resume });
    expect(second).toMatchObject({ released: 7, done: true });
    expect((await w.t.run((ctx) => ctx.db.get(prio)))!.session_count).toBe(0);
  });
});
