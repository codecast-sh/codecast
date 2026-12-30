// A queued resume (cast workflow resume --queue, or an incident's close). One no
// line would ever carry out, a person's run on a machine that offers no line
// slot, resumes at once on its own machine, so it never stands in the queue for
// good ahead of the runs a line does carry out. A line's run (a role's, or one on
// a machine with a line slot) waits while Flows or Org is off, the emergency stop
// (linesRunIn), and resumes from the same row once it is on. Under convex-test
// through the sweep's own pass. Synthetic data.
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { sweepCore } from "./orgLine";
import { resumeFailedRunCore } from "./failedRunResume";
import { OLD_RESUME_MS, resumeOldCore, resumePlanned } from "./orgLineResumes";

const T0 = Date.now();

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const me = await ctx.db.insert("users", { name: "Ana" });
    const team = (features: Record<string, boolean>) => ctx.db.insert("teams", { name: "Acme", created_at: T0, features });
    const [off, on] = [await team({ line: false, org: true }), await team({ line: true, org: true })];
    for (const t of [off, on]) await ctx.db.insert("team_memberships", { user_id: me, team_id: t, role: "member", joined_at: T0 });
    const role = await ctx.db.insert("org_roles", { name: "Release", handle: "release", host_user_id: me, team_id: off, scope: { project_ids: [], plan_ids: [] }, status: "active", created_at: T0, updated_at: T0 });
    // The machine with a line slot for /code/app; the laptop offers none.
    await ctx.db.insert("devices", { user_id: me, device_id: "host", platform: "linux", last_seen: T0, line_slots: [{ root: "/code/app", runs: 2 }] });
    await ctx.db.insert("devices", { user_id: me, device_id: "laptop", platform: "darwin", last_seen: T0 });
    const queued = async (teamId: any, device: string, since: number, extra: Record<string, unknown> = {}) => ctx.db.insert("workflow_runs", {
      user_id: me, workspace: `team:${teamId}`, team_id: teamId, status: "failed", current_node_id: "stopped", fail_reason: "Stopped: main stayed red",
      node_statuses: [{ node_id: "pr", status: "completed", completed_at: T0 }, { node_id: "stopped", status: "failed", completed_at: T0 }],
      runner_device: device, project_path: "/code/app", resume_queued: { at: "ci", by: me, since }, created_at: T0, updated_at: T0, ...extra,
    });
    return {
      off,
      offNoSlot: await queued(off, "laptop", T0 - 5_000),
      offSlotted: await queued(off, "host", T0 - 4_000),
      offRole: await queued(off, "host", T0 - 3_000, { org_role_id: role }),
      noSlot: await queued(on, "laptop", T0 - 2_000),
      slotted: await queued(on, "host", T0 - 1_000),
    };
  });
  return { t, ids, get: (id: any) => t.run((ctx: any) => ctx.db.get(id)) };
}

const resumed = (run: any) => {
  expect(run).toMatchObject({ status: "running", current_node_id: "ci" });
  expect(run.resume_queued).toBeUndefined();
};

describe("queued resumes in the line's sweep", () => {
  test("one outside any line resumes at once, beside one a line's slot takes; a line's waits while Flows is off, and resumes once it is on", async () => {
    const { t, ids, get } = await world();
    const res = await t.run((ctx: any) => sweepCore(ctx, T0));
    expect((res.resumed ?? []).map((r: any) => r.run_id).sort()).toEqual([ids.offNoSlot, ids.noSlot, ids.slotted].map(String).sort());
    for (const id of [ids.offNoSlot, ids.noSlot, ids.slotted]) resumed(await get(id));
    for (const id of [ids.offSlotted, ids.offRole]) expect(await get(id)).toMatchObject({ status: "failed", resume_queued: { at: "ci" } });

    await t.run((ctx: any) => ctx.db.patch(ids.off, { features: { line: true, org: true } }));
    const again = await t.run((ctx: any) => sweepCore(ctx, T0 + 1_000));
    expect((again.resumed ?? []).map((r: any) => r.run_id)).toContain(String(ids.offSlotted));
    resumed(await get(ids.offSlotted));
  });

  test("one whose machine is kept for its records stays queued, and resumes once the reservation ends", async () => {
    const { t, ids, get } = await world();
    const reserve = (reserved_for?: string) => t.run(async (ctx: any) => { for (const d of await ctx.db.query("devices").collect()) await ctx.db.patch(d._id, { reserved_for }); });
    await reserve("records");
    expect((await t.run((ctx: any) => sweepCore(ctx, T0))).resumed ?? []).toEqual([]);
    expect(await t.run((ctx: any) => resumePlanned(ctx, String(ids.noSlot), T0))).toBeNull();
    for (const id of [ids.offNoSlot, ids.noSlot, ids.slotted]) expect(await get(id)).toMatchObject({ status: "failed", resume_queued: { at: "ci" } });
    await reserve(undefined);
    await t.run((ctx: any) => sweepCore(ctx, T0 + 1_000));
    for (const id of [ids.offNoSlot, ids.noSlot, ids.slotted]) resumed(await get(id));
  });

  // "starts again in 2 minutes" for 13 runs that never did (ct-117625): no runner claimed them, so no row named a machine.
  // The line's machine is another account's than the role's runner, as the team's pool machines are.
  for (const recorded of [false, true]) test(`an unclaimed run resumes in its original repository on its command's machine (${recorded ? "recorded" : "legacy"}), holding its slot`, async () => {
    const t = convexTest(schema, allModules);
    const origin = "github.com/acme/app";
    const [first, second] = await t.run(async (ctx: any) => {
      const [lead, box] = [await ctx.db.insert("users", { name: "Ana" }), await ctx.db.insert("users", { name: "Box" })];
      const team = await ctx.db.insert("teams", { name: "Acme", created_at: T0, features: { line: true, org: true } });
      for (const user_id of [lead, box]) await ctx.db.insert("team_memberships", { user_id, team_id: team, role: "member", joined_at: T0 });
      const standing = await ctx.db.insert("conversations", { user_id: lead, session_id: "lead-1", agent_type: "claude_code", status: "active", message_count: 1, started_at: T0, updated_at: T0, project_path: "/home/ana/app", git_root: "/home/ana/app", git_remote_url: "https://github.com/acme/tool.git" });
      const anchor = await ctx.db.insert("anchors", { scope_type: "team", team_id: team, bot_user_id: lead, host_user_id: lead, conversation_id: standing, name: "Fixes", status: "active", created_at: T0, updated_at: T0 });
      const role = await ctx.db.insert("org_roles", { name: "Fixes", handle: "fixes", host_user_id: lead, anchor_id: anchor, team_id: team, scope: { project_ids: [], plan_ids: [] }, status: "active", created_at: T0, updated_at: T0 });
      await ctx.db.insert("devices", { user_id: box, device_id: "pool-1", platform: "linux", last_seen: T0, line_slots: [{ root: "/code/app", origin, runs: 1 }] });
      // The role sits in tool, and the flow has been moved there since this run started in app.
      const workflow = await ctx.db.insert("workflows", { user_id: lead, workspace: `team:${team}`, name: "onefix", slug: "onefix", nodes: [], edges: [], runs_from: "library", repository: "github.com/acme/tool", created_at: T0, updated_at: T0 });
      const out = [];
      for (const since of [T0 - 2_000, T0 - 1_000]) {
        const id = await ctx.db.insert("workflow_runs", {
          user_id: box, workspace: `team:${team}`, team_id: team, org_role_id: role, status: "failed", fail_reason: "No runner started it: a machine took the run 10 minutes ago and nothing claimed it. Rerun it.",
          workflow_id: workflow, ...(recorded ? { flow_repository: origin } : {}),
          node_statuses: [], project_path: "/code/app", resume_queued: { at: "start", by: box, since }, created_at: T0 - 60_000, updated_at: T0,
        });
        await ctx.db.insert("daemon_commands", { user_id: box, command: "run_workflow", args: JSON.stringify({ workflow_run_id: id }), claimed_device: "pool-1", created_at: T0 - 60_000, executed_at: T0 - 50_000 });
        out.push(id);
      }
      return out;
    });
    const get = (id: any) => t.run((ctx: any) => ctx.db.get(id));
    await t.run((ctx: any) => sweepCore(ctx, T0));
    expect(await get(first)).toMatchObject({ status: "pending", runner_device: "pool-1" });
    // One slot: the second waits for it, in this pass and the next.
    await t.run((ctx: any) => sweepCore(ctx, T0 + 1_000));
    expect(await get(second)).toMatchObject({ status: "failed", resume_queued: { at: "start" } });
  });

  // 13 such runs had waited for days: they must not all start at once, nor one whose problem was parked meanwhile. The
  // oldest here is of someone who left the team: it stays, and the runs behind it still get their turn.
  test("unclaimed runs that waited over a day start one a pass of their own, and never one whose problem was closed, overtaken or parked, or whose person left the team", async () => {
    const t = convexTest(schema, allModules);
    const long = T0 - OLD_RESUME_MS - 10_000;
    const ids = await t.run(async (ctx: any) => {
      const me = await ctx.db.insert("users", { name: "Ana" });
      const team = await ctx.db.insert("teams", { name: "Acme", created_at: T0, features: { line: true, org: true } });
      await ctx.db.insert("team_memberships", { user_id: me, team_id: team, role: "member", joined_at: T0 });
      await ctx.db.insert("devices", { user_id: me, device_id: "host", platform: "linux", last_seen: T0, line_slots: [{ root: "/code/app", runs: 9 }] });
      const gone = await ctx.db.insert("users", { name: "Bo" });
      let n = 0;
      const task = (extra: Record<string, unknown> = {}) => ctx.db.insert("tasks", { user_id: me, team_id: team, workspace: `team:${team}`, short_id: `ct-${++n}`, title: "A fix", status: "in_progress", task_type: "task", priority: "high", source: "human", created_at: T0, updated_at: T0, ...extra });
      const queued = async (task_id: any, since: number, extra: Record<string, unknown> = {}) => {
        const id = await ctx.db.insert("workflow_runs", {
          user_id: me, workspace: `team:${team}`, team_id: team, task_id, status: "failed", fail_reason: "No runner started it", node_statuses: [], project_path: "/code/app",
          resume_queued: { at: "start", by: me, since }, created_at: since, updated_at: since, ...extra,
        });
        await ctx.db.insert("daemon_commands", { user_id: extra.user_id ?? me, command: "run_workflow", args: JSON.stringify({ workflow_run_id: id }), claimed_device: "host", created_at: since, executed_at: since });
        return id;
      };
      await task();
      const overtaken = await task();
      return {
        left: await queued(await task(), long - 2, { user_id: gone }),
        overtaken: await queued(overtaken, long - 1),
        newer: await queued(overtaken, long, { resume_queued: undefined }),
        parked: await queued(await task({ blocked_by: ["ct-1"] }), long),
        closed: await queued(await task({ status: "done" }), long + 1),
        first: await queued(await task(), long + 2),
        second: await queued(await task(), long + 3),
        claimed: await queued(await task(), long + 4, { runner_device: "host" }),
        recent: await queued(await task(), T0 - 1_000),
      };
    });
    const waiting = async () => t.run(async (ctx: any) => {
      const out: string[] = [];
      for (const [name, id] of Object.entries(ids)) if ((await ctx.db.get(id))?.resume_queued) out.push(name);
      return out.sort();
    });
    // The line's own passes take the two that are not old, one a pass on one machine.
    for (const at of [T0, T0 + 1_000, T0 + 2_000]) await t.run((ctx: any) => sweepCore(ctx, at));
    expect(await waiting()).toEqual(["closed", "first", "left", "overtaken", "parked", "second"]);
    expect(await t.run((ctx: any) => resumeOldCore(ctx, T0))).toBe(String(ids.first));
    expect(await waiting()).toEqual(["closed", "left", "overtaken", "parked", "second"]);
    expect(await t.run((ctx: any) => resumeOldCore(ctx, T0))).toBe(String(ids.second));
    expect(await t.run((ctx: any) => resumeOldCore(ctx, T0))).toBeNull();
    expect(await waiting()).toEqual(["closed", "left", "overtaken", "parked"]);
  });
  test("a run no runner claimed, known only by the command sent to its machine, waits there too and starts again once it is released", async () => {
    const { t, ids, get } = await world();
    const { me, run } = await t.run(async (ctx: any) => {
      const slotted = await ctx.db.get(ids.slotted);
      const me = slotted.user_id;
      const host = (await ctx.db.query("devices").collect()).find((d: any) => d.device_id === "host");
      await ctx.db.patch(host._id, { reserved_for: "records, until released" });
      const run = await ctx.db.insert("workflow_runs", { user_id: me, workspace: slotted.workspace, team_id: slotted.team_id, status: "failed", fail_reason: "No runner started it", node_statuses: [], project_path: "/code/app", created_at: T0, updated_at: T0 });
      await ctx.db.insert("daemon_commands", { user_id: me, command: "run_workflow", args: JSON.stringify({ workflow_run_id: run }), target_device_id: "host", created_at: T0, executed_at: T0 + 1 });
      return { me, run };
    });
    expect(await t.run((ctx: any) => resumeFailedRunCore(ctx, me, run, "ci", { queue: true }, T0 + 2))).toMatchObject({ queued: true });
    await t.run((ctx: any) => sweepCore(ctx, T0 + 3));
    expect(await get(run)).toMatchObject({ status: "failed", resume_queued: { at: "ci" } });

    await t.run(async (ctx: any) => { for (const d of await ctx.db.query("devices").collect()) await ctx.db.patch(d._id, { reserved_for: undefined }); });
    // One run a pass on each machine, oldest first: the run queued before it, then this one.
    await t.run((ctx: any) => sweepCore(ctx, T0 + 4));
    const res = await t.run((ctx: any) => sweepCore(ctx, T0 + 5));
    expect((res.resumed ?? []).map((r: any) => r.run_id)).toEqual([String(run)]);
    const after = await get(run);
    expect(after).toMatchObject({ status: "pending", runner_device: "host" });
    expect(after.resume_queued).toBeUndefined();
  });
});
