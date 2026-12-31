// The passes that start work for many leads or problems at once: a machine reserved for its records costs only the
// starts bound for it, which wait with the refusal as their reason, and the pass goes on with everyone else's.

import { describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { sweepJudgeReviews, markFindingWrong } from "./judgeReview";
import { admitRoleRun } from "./lib/lineLoad";
import { moveStart, placeAnywhere } from "./lib/anyMachine";
import { queueRunOnDaemon } from "./workflow_runs";
import { dispatchPass } from "./lineTrial";
import { lineQueueFor, planSweep, startPlanned } from "./orgLine";
import { ORIGIN, PATH, setup, TOKEN } from "./recordsMachines.testkit";

const HELD = /^rec is reserved for its records \(records, until further notice\) and takes no new work/;

/** A lead per machine in `on`, its standing session there, each with a project, a ready problem and a finding marked wrong. */
async function leads(on: readonly string[]) {
  const s = await setup();
  const seats = await s.t.run(async (ctx: any) => {
    const now = Date.now();
    const team = await ctx.db.insert("teams", { name: "T", created_at: now, features: { org: true, line: true } });
    await ctx.db.insert("team_memberships", { user_id: s.user, team_id: team, role: "admin", joined_at: now });
    const at = { user_id: s.user, team_id: team, workspace: `team:${team}`, created_at: now, updated_at: now };
    const out: Record<string, { role: any; task: any; finding: any }> = {};
    for (const [n, device] of on.entries()) {
      const standing = await ctx.db.insert("conversations", { session_id: `lead-${device}`, user_id: s.user, team_id: team, status: "active", title: "Lead", agent_type: "claude_code", message_count: 1, project_path: PATH, git_root: PATH, owner_device_id: device, started_at: now, updated_at: now });
      const anchor = await ctx.db.insert("anchors", { scope_type: "team", team_id: team, bot_user_id: s.user, host_user_id: s.user, conversation_id: standing, name: "Lead", status: "active", created_at: now });
      const role = await ctx.db.insert("org_roles", {
        short_id: `or-${n}`, scope_type: "team", team_id: team, host_user_id: s.user, name: `Lead ${device}`, handle: device, scope: { project_ids: [], plan_ids: [] }, reports_to: { kind: "user", user_id: s.user },
        status: "active", trust: "direct", anchor_id: anchor, caps: { hands_per_day: 5, wakes_per_day: 10, tokens_per_day: 1_000_000, line_on: true }, created_by: s.user, created_at: now, updated_at: now,
      });
      const project = await ctx.db.insert("projects", { ...at, short_id: `pr-${n}`, title: `P ${device}`, status: "active", owner_role_id: role });
      await ctx.db.patch(role, { scope: { project_ids: [project], plan_ids: [] } });
      const task = await ctx.db.insert("tasks", { ...at, created_at: now - 1000 + n, short_id: `ct-${n}`, title: `Fix ${device}`, status: "open", priority: "medium", blocks: [], source: "human", assignee: `agent:${device}`, project_id: project, attempt_count: 0, retry_count: 0, max_retries: 3 });
      const finding = await ctx.db.insert("signals", { ...at, updated_at: undefined, short_id: `sg-${n}`, source: "agentwatch", kind: "prompt_miss", fingerprint: `f${n}`, title: "Missed", observed_at: now, task_id: task, project_id: project, attach: "fingerprint", judge: "comms", severity: 5, judge_review: { trigger: "label", at: now, state: "waiting", attempts: 0 } });
      out[device] = { role, task, finding };
    }
    return out;
  });
  const row = (id: any) => s.t.run((ctx: any) => ctx.db.get(id)) as Promise<any>;
  return { ...s, seats, row };
}

describe("the line sweep", () => {
  test("with both leads' machines open starts a run for each", async () => {
    const s = await leads(["rec", "lap"]);
    await s.reserve("rec", null);
    expect((await s.t.action(internal.orgLine.sweep, {})).started).toHaveLength(2);
    expect((await s.runTargets()).sort()).toEqual(["lap", "rec"]);
  });

  test("a lead seated on a records machine waits, and the lead behind it starts", async () => {
    const s = await leads(["rec", "lap"]);
    const swept = await s.t.action(internal.orgLine.sweep, {});
    expect(swept.started.map((x: any) => x.role_id)).toEqual([String(s.seats.lap.role)]);
    expect(swept.skipped_busy).toEqual([String(s.seats.rec.role)]);
    expect(await s.runTargets()).toEqual(["lap"]);
    expect(await s.row(s.seats.rec.task)).toMatchObject({ status: "open" });
    // The line page says why, for the queue and for the problem.
    const queue = await s.t.run(async (ctx: any) => lineQueueFor(ctx, await ctx.db.get(s.seats.rec.role)));
    expect(queue.waiting).toMatch(HELD);
    expect(queue.items.map((i) => i.waiting)).toEqual([queue.waiting]);
    // Open again, the next pass starts it.
    await s.reserve("rec", null);
    expect((await s.t.action(internal.orgLine.sweep, {})).started.map((x: any) => x.role_id)).toEqual([String(s.seats.rec.role)]);
  });

  test("a machine reserved between the plan and the start starts nothing, and does not throw", async () => {
    const s = await leads(["rec"]);
    await s.reserve("rec", null);
    const planned = await s.t.run((ctx: any) => planSweep(ctx));
    expect(planned.started).toHaveLength(1);
    await s.reserve("rec");
    expect(await s.t.run((ctx: any) => startPlanned(ctx, planned.started[0]!))).toBeNull();
    expect(await s.row(s.seats.rec.task)).toMatchObject({ status: "open" });
  });

  test("a lead whose session moved off, and one with no session, start on an open machine", async () => {
    const s = await leads(["lap", "ci"]);
    await s.t.run(async (ctx: any) => {
      const anchor = await ctx.db.get((await ctx.db.get(s.seats.ci.role)).anchor_id);
      await ctx.db.patch(anchor._id, { conversation_id: undefined });
    });
    expect((await s.t.action(internal.orgLine.sweep, {})).started).toHaveLength(2);
    expect(await s.runTargets()).not.toContain("rec");
  });
});

describe("a line run started by hand for a problem whose lead sits on a records machine", () => {
  const start = (s: any, device: string) => s.t.mutation(api.workflow_runs.createFromCli, { api_token: TOKEN, workflow_name: "line", task_id: "ct-0", project_path: PATH, detach: true, run_on_device: device });

  test("runs on the open machine that asked, and is not held for the lead's", async () => {
    const s = await leads(["rec"]);
    expect((await start(s, "lap")).run_id).toBeTruthy();
    expect(await s.runTargets()).toEqual(["lap"]);
    expect(await s.t.run(async (ctx: any) => admitRoleRun(ctx, await ctx.db.get(s.seats.rec.role), Date.now()))).toMatchObject({ pooled: false, waiting: expect.stringMatching(HELD), until: "once a machine can take it" });
  });
});

describe("the judge review sweep", () => {
  test("a finding whose lead sits on a records machine waits with the reason, and the other project's diagnosis starts", async () => {
    const s = await leads(["rec", "lap"]);
    expect(await s.t.run((ctx: any) => sweepJudgeReviews(ctx, Date.now()))).toMatchObject({ started: 1 });
    expect((await s.row(s.seats.rec.finding)).judge_review).toMatchObject({ state: "waiting", attempts: 0, waiting_on: expect.stringMatching(/^rec is reserved for its records .*; the diagnosis starts once a machine can take it\.$/) });
    expect((await s.row(s.seats.lap.finding)).judge_review).toMatchObject({ state: "diagnosing" });
    await s.reserve("rec", null);
    expect(await s.t.run((ctx: any) => sweepJudgeReviews(ctx, Date.now()))).toMatchObject({ started: 1 });
  });

  test("a person who marks such a finding wrong keeps the mark", async () => {
    const s = await leads(["rec"]);
    await s.t.run((ctx: any) => ctx.db.patch(s.seats.rec.finding, { judge_review: undefined }));
    const review = await s.t.run(async (ctx: any) => markFindingWrong(ctx, await ctx.db.get(s.seats.rec.finding), { trigger: "label", by: s.user, now: Date.now(), note: "not so" }));
    expect(review).toMatchObject({ state: "waiting", note: "not so", waiting_on: expect.stringMatching(HELD) });
    expect((await s.row(s.seats.rec.finding)).judge_review).toMatchObject({ state: "waiting", note: "not so" });
  });
});

describe("the trial dispatch pass", () => {
  test("a machine kept for its records holds only its own route: the rest of the pass goes through and the hold says why", async () => {
    const { t, user, reserve, runTargets } = await leads([]);
    const project = await t.run(async (ctx: any) => {
      const now = Date.now();
      const at = { user_id: user, workspace: `user:${user}`, created_at: now, updated_at: now };
      const project = await ctx.db.insert("projects", { ...at, short_id: "pr-t", title: "Trial", status: "active", line_trial: { since: now - 1000, by: user, judge: { graph: "/u/judge.cast", cwd: "/u", name: "judge_flow" }, dispatch: { cap_usd: 100 } } });
      const problem = async (id: string, status: string, o: { cause?: object; run?: { status: string; flow: string; device: string }; findings?: number }) => {
        const task = await ctx.db.insert("tasks", { ...at, short_id: id, title: id, status, priority: "medium", blocks: [], source: "signal", project_id: project, attempt_count: 0, retry_count: 0, max_retries: 3, ...(o.cause ? { cause: { signal_count: 1, first_seen: now, last_seen: now, ...o.cause } } : {}) });
        if (o.run) await ctx.db.patch(task, { workflow_run_id: await ctx.db.insert("workflow_runs", { user_id: user, task_id: task, status: o.run.status, workflow_name: o.run.flow, runner_device: o.run.device, node_statuses: [], created_at: now - 100, updated_at: now - 100 }) });
        for (let n = 0; n < (o.findings ?? 0); n++) await ctx.db.insert("signals", { ...at, updated_at: undefined, short_id: `sg-${id}-${n}`, source: "agentwatch", kind: "prompt_miss", fingerprint: id, title: "Missed", observed_at: now, task_id: task, project_id: project, attach: "fingerprint", severity: 5 });
      };
      // Each route copies its newest run: the product's is on the kept machine, the judge's on the open one.
      await problem("ct-product-ran", "done", { run: { status: "completed", flow: "product_flow", device: "rec" } });
      await problem("ct-judge-ran", "done", { run: { status: "completed", flow: "judge_flow", device: "lap" } });
      await problem("ct-product", "open", { findings: 5 });
      await problem("ct-judge", "open", { findings: 2, cause: { issue_key: "extractor:union-moments:contact-conversation", fingerprints: ["extractor:union-moments:contact-conversation"] } });
      // A run left waiting on a closed problem, which every pass ends.
      await problem("ct-shut", "done", { run: { status: "paused", flow: "product_flow", device: "rec" } });
      return project;
    });
    const pass = () => t.run(async (ctx: any) => dispatchPass(ctx, await ctx.db.get(project), Date.now()));
    const held = await pass();
    expect(held).toMatchObject({ started: ["ct-judge"], ended: ["ct-shut"], held: expect.stringMatching(HELD) });
    expect(await runTargets()).toEqual(["lap"]);
    expect((await t.run((ctx: any) => ctx.db.get(project)) as any).line_trial.dispatch.last).toMatchObject({ started: ["ct-judge"], held: held.held });
    await reserve("rec", null);
    expect(await pass()).toMatchObject({ started: ["ct-product"], held: null });
    expect(await runTargets()).toEqual(["lap", "rec"]);
  });
});

describe("a run codecast places on any machine", () => {
  test("never goes to a cloud machine kept for its records, by its own id or an older one, and moving a failed start there does not throw", async () => {
    const { t, user, runTargets } = await setup();
    const cloud_host = { managed_by: "lap", instance_id: "i-1", provider: "aws", state: "running", images: [], logins_held: [], at: Date.now() };
    const fit = { is_remote: true, cli_version: "9.0.0", git_plane: [{ root: PATH, origin: ORIGIN, origin_ok: true }] };
    const box2 = await t.run(async (ctx: any) => {
      const rows = await ctx.db.query("devices").collect();
      const of = (id: string) => rows.find((d: any) => d.device_id === id)._id;
      await ctx.db.patch(of("rec"), { ...fit, cloud_host });
      await ctx.db.patch(of("box2"), { ...fit, cloud_host });
      return of("box2");
    });
    const ask = { origin: ORIGIN, needs: [], now: Date.now() };
    const place = () => t.run((ctx: any) => placeAnywhere(ctx, user, ask));
    const run = await t.run((ctx: any) => ctx.db.insert("workflow_runs", { user_id: user, status: "pending", node_statuses: [], workflow_name: "change", project_path: PATH, runner_device: "lap", placed_change: { branch: "b" }, anywhere: { origin: "github.com/acme/app", needs: [], tried: [] }, created_at: 1, updated_at: 1 } as any));
    const move = () => t.run(async (ctx: any) => moveStart(ctx, await ctx.db.get(run), Date.now(), { queue: (device) => queueRunOnDaemon(ctx, user, run as any, { device }) }));
    expect(await place()).toEqual({ refusal: "no machine can take the change right now" });
    expect(await move()).toBe(false);
    expect(await runTargets()).toEqual([]);
    // The same machine as another instance is open.
    await t.run((ctx: any) => ctx.db.patch(box2, { cloud_host: { ...cloud_host, instance_id: "i-2" } }));
    expect(await place()).toMatchObject({ device: "box2" });
    expect(await move()).toBe(true);
    expect(await runTargets()).toEqual(["box2"]);
  });
});

test("a claim whose answer was lost is handed over again, though its machine was reserved for its records since", async () => {
  const { t, user, reserve } = await setup();
  await reserve("rec", null);
  const task = await t.run((ctx: any) => ctx.db.insert("agent_tasks", { user_id: user, title: "a check", prompt: "look", schedule_type: "recurring", mode: "apply", status: "scheduled", retry_count: 0, run_count: 1, created_at: 1, run_at: 1, created_device_id: "rec", last_run_summary: "earlier" } as any));
  const claim = (daemon_id: string) => t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: task as any, daemon_id, delivery_protocol: "claim-v1" });
  const first = await claim("d1");
  await reserve("rec");
  expect(await claim("d1")).toMatchObject({ status: "running", firing_generation: first!.firing_generation, last_run_summary: "earlier" });
  expect(await claim("d2")).toBeNull();
});
