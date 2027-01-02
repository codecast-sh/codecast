// A run on a machine that went offline for good ends: one that never got past its start goes back in its line's queue for
// another machine, and started work stays stopped with a blocker saying where it is (goneMachines.ts, ct-117625).
// Through the sweep and the death's own reading, under convex-test.
import { afterEach, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { GONE_AFTER_MS, GONE_PER_PASS } from "./goneMachines";

const internal = anyApi as any;
const T0 = Date.now();
const HOUR = 60 * 60_000;
const LONG_AGO = T0 - GONE_AFTER_MS - HOUR;

const realWarn = console.warn;
afterEach(() => { console.warn = realWarn; });

async function world(o: { seen?: number } = {}) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const bot = await ctx.db.insert("users", { name: "Bot" });
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: T0, features: { line: true, org: true } });
    await ctx.db.insert("team_memberships", { user_id: bot, team_id: team, role: "admin", joined_at: T0 });
    await ctx.db.insert("devices", { user_id: bot, device_id: "mini", label: "Mini", platform: "darwin", last_seen: o.seen ?? LONG_AGO });
    const role = await ctx.db.insert("org_roles", { name: "Line", handle: "line", host_user_id: bot, team_id: team, scope: { project_ids: [], plan_ids: [] }, status: "active", line_workflow_slug: "onefix", created_at: T0, updated_at: T0 });
    const project = await ctx.db.insert("projects", { user_id: bot, team_id: team, title: "Fixes", status: "active", owner_role_id: role, created_at: T0, updated_at: T0 });
    const flow = (slug: string) => ctx.db.insert("workflows", { user_id: bot, team_id: team, name: slug, slug, nodes: [{ id: "start", label: "Start", type: "start" }, { id: "build", label: "Build", type: "command" }], edges: [{ from: "start", to: "build" }], created_at: T0, updated_at: T0 });
    return { bot, team, project, role, onefix: await flow("onefix"), change: await flow("change") };
  });
  let n = 0;
  const newRun = (extra: Record<string, unknown> = {}, taskStatus = "in_progress") => t.run(async (ctx: any) => {
    const task = await ctx.db.insert("tasks", { user_id: ids.bot, team_id: ids.team, workspace: `team:${ids.team}`, project_id: ids.project, short_id: `ct-${++n}`, title: "A fix", status: taskStatus, task_type: "task", priority: "high", source: "human", created_at: T0, updated_at: T0 });
    const run = await ctx.db.insert("workflow_runs", {
      user_id: ids.bot, workflow_id: ids.onefix, task_id: task, workspace: `team:${ids.team}`, team_id: ids.team, status: "running", current_node_id: "build", runner_device: "mini", project_path: "/src/app",
      node_statuses: [{ node_id: "start", status: "completed", completed_at: LONG_AGO }], created_at: LONG_AGO, updated_at: LONG_AGO, ...extra,
    });
    await ctx.db.patch(task, { workflow_run_id: run });
    return { task, run };
  });
  const drain = async () => { await new Promise((done) => setTimeout(done, 20)); await t.finishInProgressScheduledFunctions(); };
  const get = (id: any) => t.run((ctx: any) => ctx.db.get(id)) as Promise<any>;
  const notes = async (task: any) => ((await t.run((ctx: any) => ctx.db.query("task_comments").withIndex("by_task_id", (q: any) => q.eq("task_id", task)).collect())) as any[]).map((c) => `${c.comment_type}: ${c.text}`);
  const plan = () => t.query(internal.goneMachines.plan, {}) as Promise<any[]>;
  const end = async (run_id: any, on_origin: boolean, branch: string | null = "codecast/onefix-ct-1") => { const r = await t.mutation(internal.goneMachines.end, { run_id, branch, on_origin }); await drain(); return r; };
  return { t, ids, newRun, drain, get, notes, plan, end };
}

describe("runs on a machine that is gone", () => {
  test("a line's started run ends once, and its work is not built again: its blocker says the branch is on origin", async () => {
    const w = await world();
    const { task, run } = await w.newRun();
    expect(await w.plan()).toMatchObject([{ run_id: run, branch: "codecast/onefix-ct-1" }]);
    expect(await w.end(run, true)).toBe(true);
    expect(await w.get(run)).toMatchObject({ status: "failed", fail_reason: "its machine is gone: Mini has been offline for 7 days, and its branch codecast/onefix-ct-1 is on origin" });
    const t = await w.get(task);
    expect([t.status, t.workflow_run_id]).toEqual(["in_progress", run]);
    expect(await w.notes(task)).toEqual([expect.stringMatching(/^blocker: Build could not go on: its machine is gone: .* its branch codecast\/onefix-ct-1 is on origin\. A fresh run would start over without that work, so none starts by itself\./)]);
    // Once: the next pass has nothing left to end.
    expect(await w.plan()).toEqual([]);
    expect(await w.end(run, true)).toBe(false);
  });

  test("work only that machine holds, a flow no line starts, and an answer that was no yes all stay stopped, with a blocker", async () => {
    const w = await world();
    const gate = { gate_node_id: "build", gate_choices: [{ key: "S", label: "[S] Ship", target: "a" }, { key: "D", label: "[D] Drop", target: "b" }] };
    const cases: Array<[Record<string, unknown>, boolean, string]> = [
      [{}, false, "was not found on origin"],
      [{ workflow_id: w.ids.change, current_node_id: undefined, node_statuses: [] }, true, "The line does not start this run's flow"],
      [{ ...gate, gate_response: "D" }, true, `Its card was answered "Drop"`],
      // Past its gate, a Drop still stands.
      [{ ...gate, gate_node_id: "decide", gate_response: "D" }, true, `Its card was answered "Drop"`],
    ];
    for (const [extra, onOrigin, why] of cases) {
      const { task, run } = await w.newRun(extra);
      await w.end(run, onOrigin);
      expect((await w.get(run)).status).toBe("failed");
      const [note, ...rest] = await w.notes(task);
      expect(rest).toEqual([]);
      expect(note).toStartWith("blocker: ");
      expect(note).toContain(why);
      expect((await w.get(task)).status).not.toBe("open");
    }
  });

  test("a queued resume that no slot there will ever take goes back to the queue too, with nothing made to lose", async () => {
    const w = await world();
    const { task, run } = await w.newRun({ status: "failed", current_node_id: undefined, node_statuses: [], resume_queued: { at: "start", by: w.ids.bot, since: LONG_AGO } });
    expect(await w.end(run, false)).toBe(true);
    expect((await w.get(run)).resume_queued).toBeUndefined();
    expect((await w.get(task)).status).toBe("open");
  });

  // A live flow picks a run's flow by its rules (workflows.lineRouteFor), so it need not be the one the role names (ct-63281).
  test("a run the line started on a flow its role does not name goes back to the queue; one a person started does not", async () => {
    const w = await world();
    const unclaimed = { workflow_id: w.ids.change, status: "failed", current_node_id: undefined, node_statuses: [], resume_queued: { at: "start", by: w.ids.bot, since: LONG_AGO } };
    const lines = await w.newRun({ ...unclaimed, org_role_id: w.ids.role });
    const persons = await w.newRun(unclaimed);
    for (const { run } of [lines, persons]) expect(await w.end(run, false)).toBe(true);
    expect([(await w.get(lines.task)).status, (await w.get(persons.task)).status]).toEqual(["open", "in_progress"]);
    expect(await w.notes(lines.task)).toEqual([expect.stringMatching(/^note: .* is back in the line's queue/)]);
  });

  test("a closed problem's run ends without a word", async () => {
    const w = await world();
    const { task, run } = await w.newRun({}, "done");
    await w.end(run, true);
    expect([(await w.get(run)).status, (await w.get(task)).status, await w.notes(task)]).toEqual(["failed", "done", []]);
  });

  test("a laptop shut for the holidays is not gone, and a paused run waits for its person", async () => {
    const asleep = await world({ seen: T0 - 6 * 24 * HOUR });
    const { run } = await asleep.newRun();
    expect([await asleep.plan(), await asleep.end(run, true), (await asleep.get(run)).status]).toEqual([[], false, "running"]);
    const gone = await world();
    await gone.newRun({ status: "paused" });
    expect(await gone.plan()).toEqual([]);
  });

  test("a machine kept for its records is not gone, however long it is off, until its reservation ends", async () => {
    const w = await world();
    const { run } = await w.newRun();
    const reserve = (reserved_for?: string) => w.t.run(async (ctx: any) => { for (const d of await ctx.db.query("devices").collect()) await ctx.db.patch(d._id, { reserved_for }); });
    await reserve("records");
    expect([await w.plan(), await w.end(run, true), (await w.get(run)).status]).toEqual([[], false, "running"]);
    await reserve(undefined);
    expect((await w.plan()).map((g) => g.run_id)).toEqual([run]);
  });

  test("a run whose task waits on a blocker or has a card open is left as it is, until neither holds", async () => {
    const w = await world();
    const blocker = await w.newRun({ status: "completed" });
    const { short_id } = await w.get(blocker.task);
    const parked = await w.newRun();
    await w.t.run((ctx: any) => ctx.db.patch(parked.task, { blocked_by: [short_id] }));
    const carded = await w.newRun();
    const card = await w.t.run(async (ctx: any) => {
      const conversation_id = await ctx.db.insert("conversations", { user_id: w.ids.bot, session_id: "asker", agent_type: "claude_code", status: "active", message_count: 1, started_at: T0, updated_at: T0 });
      return ctx.db.insert("session_decisions", { user_id: w.ids.bot, conversation_id, task_id: carded.task, short_id: "sd-1", question: "Ship it?", options: [{ label: "Ship" }], blocking: true, status: "checking", created_at: T0, updated_at: T0 });
    });
    expect(await w.plan()).toEqual([]);
    for (const { run } of [parked, carded]) expect([await w.end(run, true), (await w.get(run)).status]).toEqual([false, "running"]);
    await w.t.run(async (ctx: any) => { await ctx.db.patch(card, { status: "answered" }); await ctx.db.patch(blocker.task, { status: "done" }); });
    expect((await w.plan()).map((g) => g.run_id)).toEqual([parked.run, carded.run]);
  });

  test("a pass ends a few, oldest first, and one whose branch GitHub would not say is asked about again", async () => {
    console.warn = () => {};
    const w = await world();
    const unread = await w.newRun({ repository: "acme/app", updated_at: LONG_AGO - HOUR });
    const runs = [];
    for (let i = 0; i < GONE_PER_PASS + 1; i++) runs.push(await w.newRun({ updated_at: LONG_AGO + i }));
    expect(await w.t.action(internal.goneMachines.sweep, {})).toBe(GONE_PER_PASS);
    await w.drain();
    expect((await w.get(unread.run)).status).toBe("running");
    expect((await Promise.all(runs.map((r) => w.get(r.run)))).map((r) => r.status)).toEqual([...Array(GONE_PER_PASS).fill("failed"), "running"]);
  });
});
