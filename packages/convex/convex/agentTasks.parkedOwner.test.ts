// A trigger's run parked at a usage limit stays parked and armed until the trigger SEES that the run went on: recovery writes
// nothing on the trigger, and the claim reads the run's own conversation (lib/roleRouteUp.ts parkedRunLook).
//   1 the conversation still stands at a limit: the trigger takes the run (and withdraws a continue still waiting to land)
//   2 it no longer stands at one and works: nothing starts, the trigger looks again a few minutes later
//   3 it no longer stands at one and has stopped, or went on past the cap: the firing ends as the one run it is
//   4 a command of recovery's is on its way: look again
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { pinModelLimitParks } from "./lib/modelLimitPins";
import { heldByTrigger, listBlockedConversations } from "./lib/recoveryParks";
import { CONTINUED_BY_RECOVERY, LOOK_AGAIN_MS } from "./lib/roleRouteUp";
import { RESUME_TEXT } from "./pendingMessageWrites";
import { enqueuePendingMessage } from "./pendingMessages";
import { H, T0, TOKEN, pinWorld, profile, taskOf } from "./pinWorld.testkit";

setDefaultTimeout(60_000);

const THREAD = "019e0000-aaaa-bbbb-cccc-000000000001";
const modes: Record<string, Record<string, unknown>> = { auto: { cc_auto_switch: true }, ask: { cc_recovery_ask: true }, resume: { cc_auto_continue: true }, off: {} };
const win = (percent: number, resetsIn: number) => ({ percent, resets_at: T0 + resetsIn });
// A Codex login with room again: its window rolled after the park, so recovery continues.
const codexLogin = {
  active_email: "a@x.com", active_since: T0 - 24 * H,
  profiles: [{ name: "a", email: "a@x.com", usage: { fetched_at: T0 - 1000, session: { percent: 4, resets_at: T0 - 5 * 60_000 }, weekly: win(30, 72 * H) } }],
};
// ... and one that is spent for hours: recovery finds no account with room.
const codexSpent = { ...codexLogin, profiles: [{ name: "a", email: "a@x.com", usage: { fetched_at: T0 - 1000, session: win(100, 5 * H), weekly: win(30, 72 * H) } }] };
const limited = { pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: T0 - 10 * 60_000, updated_at: T0 - 9 * 60_000 };
const claim = (w: any, id: any, says: Record<string, unknown> = {}) => w.t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: id, daemon_id: "d1", run_pins: true, profile_pins: true, codex_profile_runs: true, ...says });
const recover = (w: any) => w.t.mutation(internal.accountSwitch.autoSwitchCheck, { user_id: w.ids.user });
const sends = (w: any) => w.t.run(async (ctx: any) => (await ctx.db.query("pending_messages").collect()).filter((m: any) => m.content === "continue"));
const waiting = async (w: any) => (await sends(w)).filter((m: any) => m.status === "pending" || m.status === "injected");
const report = (w: any, id: any, summary = "all done") => w.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: id, run_session_uuid: THREAD, summary });
const due = (w: any) => w.t.query(api.agentTasks.getDueTasks, { api_token: TOKEN });

type Kind = "codex" | "claude";
type Parked = Awaited<ReturnType<typeof parked>>;
/** A trigger whose run hit the limit and was parked, with its conversation stamped as the run. */
async function parked(kind: Kind, o: { mode?: string; conv?: Record<string, unknown>; task?: Record<string, unknown>; profiles?: any[]; device?: Record<string, unknown> } = {}) {
  const w = await pinWorld([{ session_id: THREAD, agent_type: kind === "codex" ? "codex" : "claude_code", ...limited, ...o.conv }], {
    mode: modes[o.mode ?? "auto"], profiles: o.profiles, device: o.device ?? (kind === "codex" ? { codex_accounts: codexLogin, settings: { codex_reset_credit_auto: false } } : {}),
  });
  const owner = await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.ids.user, agent_type: "claude_code", session_id: "owner", status: "active", started_at: T0 - H, updated_at: T0, message_count: 1, project_path: "/r" }));
  const id = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, {
    agent_type: kind, status: "running", lease_holder: "d1", lease_expires_at: T0 + 300_000, firing_claimed_at: T0 - 5000, firing_generation: 1,
    created_by_conversation_id: owner, wake_creator: true, ...o.task,
  })));
  await w.t.mutation(api.agentTasks.failTaskRun, { api_token: TOKEN, task_id: id, daemon_id: "d1", error: "Exceeded max runtime", run_session_uuid: THREAD });
  return { w, id, conv: w.ids.convs[0], owner };
}
/** A trigger whose first run is still going (its pane sits at the banner): not parked yet. */
async function running(kind: Kind, o: { mode?: string; task?: Record<string, unknown> } = {}) {
  const w = await pinWorld([{ session_id: THREAD, agent_type: kind === "codex" ? "codex" : "claude_code", ...limited }], {
    mode: modes[o.mode ?? "auto"], device: kind === "codex" ? { codex_accounts: codexLogin, settings: { codex_reset_credit_auto: false } } : {},
  });
  const id = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, {
    agent_type: kind, status: "running", lease_holder: "d1", lease_expires_at: T0 + 300_000, firing_claimed_at: T0 - 5000, firing_generation: 1, ...o.task,
  })));
  await w.t.run((ctx: any) => ctx.db.patch(w.ids.convs[0], { agent_task_id: id }));
  return { w, id, conv: w.ids.convs[0] };
}
/** Somebody continued the run (recovery, or a person): its continue landed, the banner is gone, and the agent works or has stopped. */
async function wentOn(p: Pick<Parked, "w" | "conv">, status: "working" | "stopped" = "working", at = Date.now()) {
  await p.w.t.run(async (ctx: any) => {
    await ctx.db.patch(p.conv, { pending_api_error: false, pending_api_error_kind: undefined, pending_api_error_at: undefined, last_user_message_at: at, updated_at: at });
    for (const m of await ctx.db.query("pending_messages").collect()) if (m.content === "continue" && m.status !== "delivered") await ctx.db.patch(m._id, { status: "delivered" });
    const row = await ctx.db.query("managed_sessions").withIndex("by_session_id", (q: any) => q.eq("session_id", THREAD)).first();
    if (row) await ctx.db.patch(row._id, { agent_status: status, agent_status_updated_at: Date.now(), last_heartbeat: Date.now() });
    else await ctx.db.insert("managed_sessions", { session_id: THREAD, conversation_id: p.conv, user_id: p.w.ids.user, pid: 1, started_at: at, last_heartbeat: Date.now(), agent_status: status, agent_status_updated_at: Date.now() });
  });
}
/** The run met a limit again after it went on. */
const limitAgain = (p: Pick<Parked, "w" | "conv">, at = Date.now() + 1000) => p.w.t.run((ctx: any) => ctx.db.patch(p.conv, { ...limited, pending_api_error_at: at, updated_at: Date.now() + 1000 }));
const commandsOf = (w: any) => w.t.run((ctx: any) => ctx.db.query("daemon_commands").collect());
const patchCommands = (w: any, patch: (c: any) => Record<string, unknown>) => w.t.run(async (ctx: any) => { for (const c of await ctx.db.query("daemon_commands").collect()) await ctx.db.patch(c._id, patch(c)); });
const person = (w: any, conv: any) => w.as.mutation(api.accountSwitch.requestAccountSwitch, { profile: "spare", conversation_ids: [conv] });

const kinds = ["codex", "claude"] as const;

describe.each(kinds)("%s: the conversation still stands at the limit, so the trigger takes the run", (kind) => {
  test("recovery off: the trigger starts the run at the reset", async () => {
    const { w, id } = await parked(kind, { mode: "off" });
    expect(await recover(w)).toMatchObject({ acted: "off" });
    const claimed = await claim(w, id);
    expect(claimed).not.toBeNull();
    expect(await w.row(id)).toMatchObject({ status: "running", run_count: 0 });
    expect(claimed.parked_run_session_uuid).toBe(kind === "claude" ? THREAD : undefined); // a Claude run resumes its session, any other starts anew
  });

  test("recovery on and no account with room: the same", async () => {
    const { w, id } = await parked(kind, { profiles: kind === "claude" ? [profile("fleet", 100), profile("work", 100), profile("spare", 100)] : undefined, device: kind === "codex" ? { codex_accounts: codexSpent, settings: { codex_reset_credit_auto: false } } : undefined });
    await recover(w);
    expect(await sends(w)).toEqual([]);
    expect(await claim(w, id)).not.toBeNull();
    expect(await w.row(id)).toMatchObject({ status: "running", run_count: 0 });
  });

  test("a continue recovery queued that never lands is withdrawn, and the trigger starts the run once", async () => {
    const { w, id } = await parked(kind);
    expect(await recover(w)).toMatchObject({ acted: expect.stringMatching(/continue/) });
    expect(await waiting(w)).toHaveLength(1);
    expect(await w.row(id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD }); // recovery wrote nothing on the trigger
    expect(await claim(w, id)).not.toBeNull();
    expect(await waiting(w)).toEqual([]);
    expect(await sends(w)).toHaveLength(1);
    expect((await sends(w))[0].status).toBe("cancelled");
    expect(await w.row(id)).toMatchObject({ status: "running", run_count: 0 });
    expect(await recover(w)).toMatchObject({ acted: "nothing_blocked" }); // and recovery does not queue another beside it
    expect(await waiting(w)).toEqual([]);
  });

  test("a switch that is on its way holds the claim, and one that failed does not", async () => {
    const { w, id, conv } = await parked(kind, { conv: kind === "claude" ? { cc_account: "fleet", cc_account_auto: true } : undefined });
    if (kind === "codex") {
      await w.t.run((ctx: any) => ctx.db.insert("daemon_commands", { user_id: w.ids.user, command: "switch_account", args: JSON.stringify({ conversation_ids: [String(conv)], continue_blocked: true, cause: "x" }), created_at: Date.now(), target_device_id: "dev" }));
    } else {
      await person(w, conv);
    }
    expect((await commandsOf(w)).some((c: any) => c.args.includes(String(conv)))).toBe(true);
    const before = await w.row(id);
    expect(await claim(w, id)).toBeNull(); // on its way: look again
    expect(await w.row(id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD, run_count: 0 });
    expect((await w.row(id)).run_at).toBeGreaterThanOrEqual(Date.now() - 1000 + LOOK_AGAIN_MS - 60_000);
    expect((await w.row(id)).run_at).not.toBe(before.run_at);
    await patchCommands(w, () => ({ executed_at: Date.now(), error: "failed" })); // failed
    expect(await claim(w, id)).not.toBeNull();
  });

  test("a switch that was never picked up expires, and the trigger takes the run", async () => {
    const { w, id, conv } = await parked(kind);
    await w.t.run((ctx: any) => ctx.db.insert("daemon_commands", { user_id: w.ids.user, command: "switch_account", args: JSON.stringify({ conversation_ids: [String(conv)], cause: "x" }), created_at: Date.now() - 10 * 60_000, target_device_id: "dev" }));
    expect(await claim(w, id)).not.toBeNull();
  });

  test("a command of recovery's that ran and continued nothing holds for a moment, then the trigger starts the run", async () => {
    const { w, id, conv } = await parked(kind);
    await w.t.run((ctx: any) => ctx.db.insert("daemon_commands", { user_id: w.ids.user, command: "switch_account", args: JSON.stringify({ codex_reset_credit: { profile: "a" }, conversation_ids: [String(conv)], continue_blocked: true, cause: "x" }), created_at: Date.now() - 60_000, executed_at: Date.now() - 30_000, target_device_id: "dev" }));
    expect(await claim(w, id)).toBeNull(); // the redeem was just run: its continue may still arrive
    await patchCommands(w, () => ({ executed_at: Date.now() - 20 * 60_000 })); // a redeem refused long ago
    expect(await claim(w, id)).not.toBeNull();
    expect(await w.row(id)).toMatchObject({ status: "running", run_count: 0 });
  });

  test("a command naming another conversation holds nothing", async () => {
    const { w, id } = await parked(kind);
    await w.t.run((ctx: any) => ctx.db.insert("daemon_commands", { user_id: w.ids.user, command: "switch_account", args: JSON.stringify({ conversation_ids: ["somebody-else"], cause: "x" }), created_at: Date.now(), target_device_id: "dev" }));
    expect(await claim(w, id)).not.toBeNull();
  });

  test("a command that only mentions the conversation holds nothing either", async () => {
    const { w, id, conv } = await parked(kind);
    await w.t.run((ctx: any) => ctx.db.insert("daemon_commands", { user_id: w.ids.user, command: "switch_account", args: JSON.stringify({ conversation_ids: ["somebody-else"], only: String(conv), cause: "x" }), created_at: Date.now(), target_device_id: "dev" }));
    expect(await claim(w, id)).not.toBeNull();
  });

  test("a run whose conversation has not synced yet is the trigger's own", async () => {
    const { w, id, conv } = await parked(kind);
    await w.t.run((ctx: any) => ctx.db.patch(conv, { session_id: "another" }));
    expect(await claim(w, id)).not.toBeNull();
  });

  test("run now while parked at the limit starts the run at once", async () => {
    const { w, id } = await parked(kind);
    expect(await w.t.mutation(api.agentTasks.runTaskNow, { api_token: TOKEN, task_id: id })).toBe(true);
    expect(await claim(w, id)).not.toBeNull();
    expect(await w.row(id)).toMatchObject({ status: "running" });
  });
});

describe.each(kinds)("%s: the run went on without the trigger, and works", (kind) => {
  test("the trigger starts nothing, stays parked and armed, and is not offered again before its next look", async () => {
    const p = await parked(kind);
    await recover(p.w);
    await wentOn(p);
    const before = Date.now();
    expect(await claim(p.w, p.id)).toBeNull();
    const row = await p.w.row(p.id);
    expect(row).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD, run_count: 0, last_run_conversation_id: p.conv, last_run_failed: false });
    expect(row.last_run_summary).toContain("still running");
    expect(row.run_at).toBeGreaterThanOrEqual(before + LOOK_AGAIN_MS);
    expect(row.run_at).toBeLessThan(before + LOOK_AGAIN_MS + 60_000);
    expect(await due(p.w)).toEqual([]); // moving run_at keeps the poll quiet
    expect(await claim(p.w, p.id)).toBeNull(); // and a claim that comes anyway looks the same
  });

  test("a person's own continue is the same", async () => {
    const p = await parked(kind, { mode: "off" });
    await wentOn(p);
    expect(await claim(p.w, p.id)).toBeNull();
    expect((await p.w.row(p.id)).parked_run_session_uuid).toBe(THREAD);
  });

  test("it hits a limit again while the trigger waits: the trigger takes it at its next look when recovery does not", async () => {
    const p = await parked(kind, { mode: "off" });
    await wentOn(p);
    expect(await claim(p.w, p.id)).toBeNull();
    await limitAgain(p);
    expect(await claim(p.w, p.id)).not.toBeNull();
    expect(await p.w.row(p.id)).toMatchObject({ status: "running", run_count: 0 });
  });

  test("... and recovery takes the second limit when it has room, and the trigger keeps waiting", async () => {
    const p = await parked(kind);
    await wentOn(p);
    await limitAgain(p, T0 - 6 * 60_000); // before the Codex window rolled, so recovery has its evidence of room
    expect(await recover(p.w)).toMatchObject({ acted: expect.stringMatching(/continue|switch/) });
    expect((await waiting(p.w)).length + (await commandsOf(p.w)).filter((c: any) => c.command === "switch_account").length).toBeGreaterThan(0);
    await wentOn(p); // what recovery queued landed
    expect(await claim(p.w, p.id)).toBeNull();
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD, run_count: 0 });
  });

  test("the run finishes and reports first: the firing ends with its own summary, counted once", async () => {
    const p = await parked(kind);
    await wentOn(p);
    expect(await claim(p.w, p.id)).toBeNull();
    expect(await report(p.w, p.id, "work finished")).toBe(true);
    const row = await p.w.row(p.id);
    expect(row).toMatchObject({ status: "completed", run_count: 1, last_run_summary: "work finished", last_run_failed: false });
    expect(row.parked_run_session_uuid).toBeUndefined();
    expect(await claim(p.w, p.id)).toBeNull();
  });

  test("a repeating trigger goes to its next regular slot after the report", async () => {
    const p = await parked(kind, { task: { schedule_type: "recurring", interval_ms: H } });
    const slot = (await p.w.row(p.id)).cadence_slot_at;
    expect(slot).toBe(T0 - 1000);
    await wentOn(p);
    await report(p.w, p.id, "done");
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", run_count: 1, run_at: slot + H, last_run_summary: "done" });
  });

  test("the run goes past the trigger's runtime cap: the firing ends, and the run's report still records", async () => {
    const p = await parked(kind, { task: { max_runtime_ms: 5 * 60_000 } });
    await wentOn(p, "working", Date.now() - 6 * 60_000);
    expect(await claim(p.w, p.id)).toBeNull();
    expect(await p.w.row(p.id)).toMatchObject({ status: "completed", run_count: 1, last_run_summary: CONTINUED_BY_RECOVERY });
    expect(await p.w.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: p.id, run_session_uuid: "some-other-run", summary: "not this run's" })).toBe(false); // only the run the trigger saw go on
    expect(await report(p.w, p.id, "ran long")).toBe(true);
    expect(await p.w.row(p.id)).toMatchObject({ status: "completed", run_count: 1, last_run_summary: "ran long" });
    expect(await report(p.w, p.id, "twice")).toBe(false);
  });

  test("a run inside the cap keeps the trigger waiting", async () => {
    const p = await parked(kind, { task: { max_runtime_ms: 5 * 60_000 } });
    await wentOn(p, "working", Date.now() - 2 * 60_000);
    expect(await claim(p.w, p.id)).toBeNull();
    expect((await p.w.row(p.id)).status).toBe("scheduled");
  });

  test("run now while it works is a new firing: the parked run is left to whoever drives it, and counted", async () => {
    const p = await parked(kind);
    await wentOn(p);
    expect(await p.w.t.mutation(api.agentTasks.runTaskNow, { api_token: TOKEN, task_id: p.id })).toBe(true);
    const row = await p.w.row(p.id);
    expect(row).toMatchObject({ status: "scheduled", run_count: 1, requested_run_source: "manual" });
    expect(row.parked_run_session_uuid).toBeUndefined();
    expect(row.parked_run_at).toBeUndefined();
    const claimed = await claim(p.w, p.id);
    expect(claimed).not.toBeNull();
    expect(claimed.parked_run_session_uuid).toBeUndefined(); // a fresh run, not the one that works on
    expect(await p.w.row(p.conv)).toMatchObject({ pending_api_error: false });
  });

  test("run now after the run went on and finished starts a new firing too, with its focus", async () => {
    const p = await parked(kind);
    await wentOn(p, "stopped");
    expect(await p.w.t.mutation(api.agentTasks.runTaskNow, { api_token: TOKEN, task_id: p.id, focus: "goal_tree" })).toBe(true);
    const row = await p.w.row(p.id);
    expect(row).toMatchObject({ run_count: 1, requested_run_focus: "goal_tree" });
    expect(row.parked_run_session_uuid).toBeUndefined();
    expect(await claim(p.w, p.id)).not.toBeNull();
  });

  test("run now when the run went on and met its limit again resumes it at once, as on main", async () => {
    const p = await parked(kind);
    await wentOn(p);
    await limitAgain(p);
    await p.w.t.mutation(api.agentTasks.runTaskNow, { api_token: TOKEN, task_id: p.id });
    expect(await p.w.row(p.id)).toMatchObject({ parked_run_session_uuid: THREAD, run_count: 0 });
    expect(await claim(p.w, p.id)).not.toBeNull();
  });

  test("a person who paused the trigger and resumed it meanwhile gets the same look", async () => {
    for (const task of [{}, { schedule_type: "recurring", interval_ms: H }]) {
      const p = await parked(kind, { task });
      await p.w.t.mutation(api.agentTasks.pauseTask, { api_token: TOKEN, task_id: p.id });
      expect(await p.w.row(p.id)).toMatchObject({ status: "paused", parked_run_session_uuid: THREAD });
      await wentOn(p);
      expect(await p.w.t.mutation(api.agentTasks.resumeTask, { api_token: TOKEN, task_id: p.id })).toBe(true);
      expect(await claim(p.w, p.id)).toBeNull(); // it works: nothing starts
      await wentOn(p, "stopped");
      expect(await claim(p.w, p.id)).toBeNull();
      expect(await p.w.row(p.id)).toMatchObject({ run_count: 1, last_run_summary: CONTINUED_BY_RECOVERY });
    }
    const p = await parked(kind, { mode: "off" });
    await p.w.t.mutation(api.agentTasks.pauseTask, { api_token: TOKEN, task_id: p.id });
    await p.w.t.mutation(api.agentTasks.resumeTask, { api_token: TOKEN, task_id: p.id });
    expect(await claim(p.w, p.id)).not.toBeNull(); // nobody took it: the resumed trigger starts it
  });
});

describe.each(kinds)("%s: the run went on and stopped", (kind) => {
  const variants: Array<[string, Record<string, unknown>]> = [
    ["one-off", {}],
    ["repeating", { schedule_type: "recurring", interval_ms: H }],
    ["watch", { schedule_type: "recurring", interval_ms: H, watch: true, precheck: "true" }],
    ["event", { schedule_type: "event", run_at: undefined, pending_events: [{ at: T0, after_claim: true, summary: "late" }] }],
  ];
  for (const [name, task] of variants) {
    test(`${name}: the firing ends as the one run it is, nobody is woken, and a late report records`, async () => {
      const p = await parked(kind, { task });
      const slot = (await p.w.row(p.id)).cadence_slot_at;
      await recover(p.w);
      await wentOn(p, "stopped");
      expect(await claim(p.w, p.id)).toBeNull();
      const row = await p.w.row(p.id);
      expect(row).toMatchObject({ run_count: 1, retry_count: 0, last_run_summary: CONTINUED_BY_RECOVERY, last_run_failed: false, last_run_session_uuid: THREAD, last_run_conversation_id: p.conv });
      expect(row.parked_run_session_uuid).toBeUndefined();
      if (name === "one-off") expect(row.status).toBe("completed");
      else expect(row.status).toBe("scheduled");
      if (name === "repeating" || name === "watch") expect(row).toMatchObject({ run_at: slot + H });
      if (name === "event") expect(row.pending_events).toHaveLength(1); // an event that came after the claim is still owed a run of its own
      const wakes = await p.w.t.run(async (ctx: any) => (await ctx.db.query("pending_messages").collect()).filter((m: any) => String(m.conversation_id) === String(p.owner)));
      expect(wakes).toEqual([]);
      expect(await report(p.w, p.id, "late summary")).toBe(true);
      expect(await p.w.row(p.id)).toMatchObject({ run_count: 1, last_run_summary: "late summary" });
    });
  }

  test("a late report does not end the next slot's firing while that one runs", async () => {
    const p = await parked(kind, { task: { schedule_type: "recurring", interval_ms: H } });
    await wentOn(p, "stopped");
    await claim(p.w, p.id);
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { run_at: T0 - 1 }));
    await claim(p.w, p.id, { daemon_id: "d2" });
    const next = await p.w.row(p.id);
    expect(next).toMatchObject({ status: "running", lease_holder: "d2", run_count: 1 });
    expect(await report(p.w, p.id, "late report")).toBe(false);
    expect(await p.w.row(p.id)).toEqual(next);
  });

  test("the next slot's run is a fresh one", async () => {
    const p = await parked(kind, { task: { schedule_type: "recurring", interval_ms: H } });
    await wentOn(p, "stopped");
    await claim(p.w, p.id);
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { run_at: T0 - 1 }));
    expect((await claim(p.w, p.id)).parked_run_session_uuid).toBeUndefined();
  });

  test("the trigger names the run's conversation on its log and on its page while it waits and after it ends", async () => {
    const p = await parked(kind);
    await wentOn(p);
    await claim(p.w, p.id);
    const row = async (status: string) => (await p.w.t.query(api.agentTasks.listTasks, { api_token: TOKEN, status })).find((t: any) => String(t._id) === String(p.id));
    expect(await row("scheduled")).toMatchObject({ last_run_conversation_id: p.conv });
    await wentOn(p, "stopped");
    await claim(p.w, p.id);
    const done = await row("completed");
    expect(done).toMatchObject({ last_run_conversation_id: p.conv, last_run_summary: CONTINUED_BY_RECOVERY });
    expect(done.last_run_conversation_title).toBeTruthy();
    expect(await p.w.as.query(api.agentTasks.webGet, { id: p.id })).toMatchObject({ last_run_conversation_id: p.conv });
  });
});

describe.each(kinds)("%s: the run ends after recovery queued its continue", (kind) => {
  const fail = (w: any, id: any) => w.t.mutation(api.agentTasks.failTaskRun, { api_token: TOKEN, task_id: id, daemon_id: "d1", error: "Exceeded max runtime", run_session_uuid: THREAD });
  const finish = (w: any, id: any) => w.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: id, daemon_id: "d1", run_session_uuid: THREAD });
  const lapse = async (w: any, id: any) => { await w.t.run((ctx: any) => ctx.db.patch(id, { lease_expires_at: T0 - 1 })); await w.t.mutation(internal.agentTasks.reclaimStaleTasks, {}); };
  const ends: Record<string, (w: any, id: any) => Promise<unknown>> = { "failTaskRun": fail, "completeTaskRun by the daemon": finish, "the lapsed lease": lapse };
  for (const [name, end] of Object.entries(ends)) {
    test(`through ${name}: parks as on main, and the look takes the run and withdraws the continue`, async () => {
      const { w, id } = await running(kind);
      await recover(w);
      expect(await waiting(w)).toHaveLength(1);
      expect((await w.row(id)).status).toBe("running");
      await end(w, id);
      expect(await w.row(id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD, run_count: 0, last_run_failed: true });
      expect(await claim(w, id)).not.toBeNull();
      expect(await waiting(w)).toEqual([]);
      expect(await w.row(id)).toMatchObject({ status: "running", run_count: 0 });
    });

    test(`through ${name}: a continue that landed meanwhile keeps the trigger waiting`, async () => {
      const p = await running(kind);
      await recover(p.w);
      await end(p.w, p.id);
      await wentOn(p);
      expect(await claim(p.w, p.id)).toBeNull();
      expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD, run_count: 0 });
    });
  }

  test("a person's switch queued while the trigger runs holds the claim until it is done", async () => {
    const { w, id, conv } = await running("claude");
    await person(w, conv);
    await fail(w, id);
    expect(await claim(w, id)).toBeNull();
    await patchCommands(w, () => ({ executed_at: Date.now() - 20 * 60_000 }));
    expect(await claim(w, id)).not.toBeNull();
  });
});

describe("a run with a pin or a profile never moves to another login", () => {
  test("a pinned Claude run waits for its reset and the trigger resumes it under its pin", async () => {
    const { w, id, conv } = await parked("claude", { conv: { cc_account: "work", cc_pin_fixed: true, cc_account_auto: false }, task: { cc_account: "work" } });
    await recover(w);
    expect(await w.t.mutation(api.accountSwitch.continueAllBlocked, { api_token: TOKEN })).toMatchObject({ continued: 0 });
    expect(await sends(w)).toEqual([]);
    expect((await commandsOf(w)).filter((c: any) => c.command === "switch_account")).toEqual([]);
    await w.t.run(async (ctx: any) => {
      const device = await ctx.db.query("devices").first();
      expect(await pinModelLimitParks(ctx, w.ids.user, { parks: [{ conv: await ctx.db.get(conv), family: "fable" }], online: [device], primary: device, now: T0 })).toEqual([]);
    });
    expect(await w.row(conv)).toMatchObject({ cc_account: "work", cc_pin_fixed: true });
    expect((await claim(w, id)).parked_run_session_uuid).toBe(THREAD);
  });

  test("a Claude profile run and a Codex profile run are not touched by any recovery, and the trigger starts them", async () => {
    for (const [kind, conv, task] of [
      ["claude", { claude_profile: "p", cc_pin_fixed: true }, { claude_profile: "p" }],
      ["codex", { codex_profile: "work", cc_pin_fixed: false }, { codex_profile: "work" }],
    ] as const) {
      const { w, id } = await parked(kind, { conv, task });
      await recover(w);
      expect(await sends(w)).toEqual([]);
      expect((await commandsOf(w)).filter((c: any) => c.command === "switch_account")).toEqual([]);
      expect(await claim(w, id)).not.toBeNull();
    }
  });

  test("a person's own switch is the person's word: the pin moves, and the trigger waits for what that does", async () => {
    const { w, id, conv } = await parked("claude", { conv: { cc_account: "work", cc_pin_fixed: true, cc_account_auto: false } });
    await person(w, conv);
    expect(await w.row(conv)).toMatchObject({ cc_pin_fixed: false, cc_account: "spare" });
    expect(await claim(w, id)).toBeNull(); // its command is on its way
    await patchCommands(w, () => ({ executed_at: Date.now() - 20 * 60_000 }));
    expect(await claim(w, id)).not.toBeNull(); // and when it did nothing, the trigger takes the run
  });
});

describe("what recovery leaves to a trigger that runs", () => {
  const listed = (w: any) => w.t.run(async (ctx: any) => (await listBlockedConversations(ctx, w.ids.user, false, false, null)).uncapped.map((c: any) => String(c._id)));

  test("the banner the trigger took is held from the claim to the run's first turn, and its second limit is not", async () => {
    const { w, id, conv } = await parked("claude");
    expect(await listed(w)).toContain(String(conv)); // parked, not running: recovery acts as on main
    await claim(w, id);
    expect(await listed(w)).not.toContain(String(conv));
    await w.t.mutation(api.agentTasks.renewLease, { api_token: TOKEN, task_id: id, daemon_id: "d1" });
    expect((await w.row(id)).parked_run_session_uuid).toBeUndefined();
    expect(await listed(w)).not.toContain(String(conv)); // between the first beat and the first turn
    await w.t.run((ctx: any) => ctx.db.patch(conv, { pending_api_error_at: Date.now() + 1000, updated_at: Date.now() + 1000 }));
    expect(await listed(w)).toContain(String(conv)); // a banner after the claim is the run's own second limit
  });

  test("a person's own continue of the resumed run is left out too, as a second driver of the same session", async () => {
    const { w, id } = await parked("claude");
    await claim(w, id);
    expect(await w.t.mutation(api.accountSwitch.continueAllBlocked, { api_token: TOKEN })).toMatchObject({ continued: 0 });
    expect(await sends(w)).toEqual([]);
  });

  test("a trigger that is not running holds nothing, and neither does a conversation that is not its", async () => {
    const { w, id, conv } = await parked("claude");
    await w.t.run(async (ctx: any) => {
      const row = await ctx.db.get(conv);
      expect([...(await heldByTrigger(ctx, [row]))]).toEqual([]);
      await ctx.db.patch(id, { status: "running", firing_claimed_at: Date.now() });
      expect([...(await heldByTrigger(ctx, [row]))]).toEqual([String(conv)]);
      await ctx.db.patch(id, { last_run_conversation_id: undefined, parked_run_session_uuid: undefined });
      expect([...(await heldByTrigger(ctx, [row]))]).toEqual([]);
    });
  });

  test("a Codex run the trigger replaces loses its limit flag at the claim, so recovery revives nothing", async () => {
    const { w, id, conv } = await parked("codex");
    await claim(w, id);
    expect(await w.row(conv)).toMatchObject({ pending_api_error: false });
    expect(await recover(w)).toMatchObject({ acted: "nothing_blocked" });
    expect(await sends(w)).toEqual([]);
  });

  test("a launch that fails leaves the parked id and the flag, so the next claim takes the run again", async () => {
    const { w, id, conv } = await parked("claude", { mode: "off" });
    await claim(w, id);
    await w.t.mutation(api.agentTasks.failTaskRun, { api_token: TOKEN, task_id: id, daemon_id: "d1", error: "tmux is not installed" });
    expect(await w.row(id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD });
    expect(await w.row(conv)).toMatchObject({ pending_api_error: true });
    expect((await claim(w, id, { daemon_id: "d2" })).parked_run_session_uuid).toBe(THREAD);
  });

  test("an edit of the trigger's pin drops the park, and recovery does not revive the run the owner moved away from", async () => {
    const { w, id, conv } = await parked("claude");
    await w.t.mutation(api.agentTasks.updateTask, { api_token: TOKEN, task_id: id, cc_account: "fleet" });
    expect((await w.row(id)).parked_run_session_uuid).toBeUndefined();
    expect((await w.row(id)).parked_run_at).toBeUndefined();
    expect(await w.row(conv)).toMatchObject({ pending_api_error: false });
    await recover(w);
    expect(await sends(w)).toEqual([]);
  });

  test("a run that fails after it started (a session of its own) ends the park and its block time", async () => {
    const { w, id } = await parked("claude", { mode: "off" });
    await claim(w, id);
    await w.t.mutation(api.agentTasks.failTaskRun, { api_token: TOKEN, task_id: id, daemon_id: "d1", error: "died", run_session_uuid: "a-new-run" });
    expect((await w.row(id)).parked_run_session_uuid).toBeUndefined();
    expect((await w.row(id)).parked_run_at).toBeUndefined();
  });

  test("a trigger that parked nothing is untouched by the claim of another", async () => {
    const { w, id } = await parked("claude", { mode: "off" });
    const other = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { short_id: "tr-2", status: "scheduled", run_at: T0 + 10 * H })));
    await claim(w, id);
    expect(await w.row(other)).toMatchObject({ status: "scheduled", run_count: 0 });
  });
});

describe.each(kinds)("%s: only a message newer than the block is evidence that the run went on", (kind) => {
  for (const [name, task] of [["one-off", {}], ["repeating", { schedule_type: "recurring", interval_ms: H }]] as const) {
    test(`${name}: a banner a person dismissed starts the run at the reset, as on main`, async () => {
      const p = await parked(kind, { mode: "off", task });
      expect(await p.w.as.mutation(api.accountSwitch.acknowledgeBlocked, { conversation_ids: [p.conv] })).toMatchObject({ acknowledged: 1 });
      expect(await p.w.row(p.conv)).toMatchObject({ pending_api_error: false });
      expect(await claim(p.w, p.id)).not.toBeNull();
      expect(await p.w.row(p.id)).toMatchObject({ status: "running", run_count: 0 });
    });
  }

  test("a banner that went with no message of the run's after the block is not evidence either", async () => {
    const p = await parked(kind);
    await wentOn(p, "working", T0 - 20 * 60_000); // a message from before the block it parked for
    expect(await claim(p.w, p.id)).not.toBeNull();
  });

  test("a row parked before the block time was kept has no evidence, and its trigger takes the run", async () => {
    const p = await parked(kind);
    await wentOn(p);
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { parked_run_at: undefined }));
    expect(await claim(p.w, p.id)).not.toBeNull();
  });

  test("the block time is written at the park and goes with the firing", async () => {
    const p = await parked(kind, { mode: "off" });
    expect((await p.w.row(p.id)).parked_run_at).toBe(limited.pending_api_error_at);
    await claim(p.w, p.id);
    expect((await p.w.row(p.id)).parked_run_at).toBe(kind === "claude" ? limited.pending_api_error_at : undefined); // a replaced run's goes at the claim
    await p.w.t.mutation(api.agentTasks.renewLease, { api_token: TOKEN, task_id: p.id, daemon_id: "d1" });
    expect((await p.w.row(p.id)).parked_run_at).toBe(kind === "claude" ? limited.pending_api_error_at : undefined); // and a resumed one's stays while it runs
    await p.w.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: p.id, daemon_id: "d1", summary: "ok" });
    expect((await p.w.row(p.id)).parked_run_at).toBeUndefined();
    const ended = await parked(kind);
    await wentOn(ended, "stopped");
    await claim(ended.w, ended.id);
    expect((await ended.w.row(ended.id)).parked_run_at).toBeUndefined();
  });
});

describe.each(kinds)("%s: a run that went on and then stopped at another block", (kind) => {
  const block = (p: Pick<Parked, "w" | "conv">) => p.w.t.run((ctx: any) => ctx.db.patch(p.conv, { pending_api_error: true, pending_api_error_kind: "auth", pending_api_error_at: Date.now() }));

  test("inside the cap the trigger waits, as recovery handles most of these itself", async () => {
    const p = await parked(kind);
    await wentOn(p);
    await block(p);
    expect(await claim(p.w, p.id)).toBeNull();
    expect((await p.w.row(p.id)).status).toBe("scheduled");
  });

  test("once the agent has stopped it is not a finished run: the trigger takes it", async () => {
    const p = await parked(kind);
    await wentOn(p, "stopped");
    await block(p);
    expect(await claim(p.w, p.id)).not.toBeNull();
    expect(await p.w.row(p.id)).toMatchObject({ status: "running", run_count: 0 });
  });

  test("past the cap too", async () => {
    const p = await parked(kind, { task: { max_runtime_ms: 5 * 60_000 } });
    await wentOn(p, "working", Date.now() - 6 * 60_000);
    await block(p);
    expect(await claim(p.w, p.id)).not.toBeNull();
  });
});

describe("a run recovery owns is not held during the trigger's next slot", () => {
  test("it ended, hit a limit again, and then the trigger claimed its next slot", async () => {
    const p = await parked("claude", { task: { schedule_type: "recurring", interval_ms: H } });
    await wentOn(p, "stopped");
    expect(await claim(p.w, p.id)).toBeNull(); // the firing ends as the one run it is
    await limitAgain(p, Date.now() - 1000); // the continued run's own second limit, older than the next claim
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { run_at: T0 - 1 }));
    expect(await claim(p.w, p.id, { daemon_id: "d2" })).not.toBeNull();
    expect((await p.w.row(p.id)).status).toBe("running");
    const listed = await p.w.t.run(async (ctx: any) => (await listBlockedConversations(ctx, p.w.ids.user, false, false, null)).uncapped.map((c: any) => String(c._id)));
    expect(listed).toContain(String(p.conv));
  });
});

describe("the trigger's own resume is not proof that the run went on", () => {
  const frame = async (p: Pick<Parked, "w" | "conv">, status = "stopped", at = Date.now() - 1000) => { await wentOn(p, status as any, at); };
  const lapse = async (p: Pick<Parked, "w" | "id">) => { await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { lease_expires_at: Date.now() - 1 })); await p.w.t.mutation(internal.agentTasks.reclaimStaleTasks, {}); };
  const again = async (p: Pick<Parked, "w" | "id">) => { await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { run_at: Date.now() - 1 })); return claim(p.w, p.id, { daemon_id: "d2" }); };

  for (const [name, task] of [["one-off", {}], ["repeating", { schedule_type: "recurring", interval_ms: H }]] as const) {
    test(`${name}: the frame syncs, the daemon dies before the first beat, and the next claim takes the run`, async () => {
      const p = await parked("claude", { mode: "off", task });
      expect(await claim(p.w, p.id)).not.toBeNull();
      await frame(p);
      await lapse(p);
      expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD });
      expect((await p.w.row(p.id)).parked_run_at).toBeGreaterThan(Date.now() - 5000);
      expect(await again(p)).not.toBeNull();
      expect(await p.w.row(p.id)).toMatchObject({ status: "running", run_count: 0 });
    });
  }

  test("a launch that fails after the frame landed is taken again", async () => {
    const p = await parked("claude", { mode: "off" });
    await claim(p.w, p.id);
    await frame(p);
    await p.w.t.mutation(api.agentTasks.failTaskRun, { api_token: TOKEN, task_id: p.id, daemon_id: "d1", error: "tmux is not installed" });
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD });
    expect(await again(p)).not.toBeNull();
  });

  test("a firing a stopping daemon hands back is taken again", async () => {
    const p = await parked("claude", { mode: "off" });
    const claimed = await claim(p.w, p.id);
    await frame(p);
    await p.w.t.run((ctx: any) => ctx.db.patch(p.conv, { agent_task_id: undefined }));
    expect(await p.w.t.mutation(api.agentTasks.handBackFirings, { api_token: TOKEN, daemon_id: "d1", firings: [{ task_id: p.id, claimed_at: claimed.firing_claimed_at }] })).toBe(1);
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD });
    expect(await again(p)).not.toBeNull();
  });

  test("a run that lives on after only the daemon restarted is not started a second time", async () => {
    const p = await parked("claude", { mode: "off" });
    await claim(p.w, p.id);
    await frame(p, "working");
    await lapse(p);
    await wentOn(p, "working", Date.now() + 2000); // the run goes on: its next user row is after the give-back
    expect(await again(p)).toBeNull();
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD, run_count: 0 });
    await wentOn(p, "stopped", Date.now() + 3000);
    await p.w.t.run(async (ctx: any) => ctx.db.patch((await ctx.db.query("managed_sessions").first())._id, { agent_status_updated_at: Date.now() + 4000 })); // it stopped after that row
    expect(await again(p)).toBeNull();
    expect(await p.w.row(p.id)).toMatchObject({ status: "completed", run_count: 1 });
  });
});

describe.each(kinds)("%s: a message already handed to the agent is not one that has not landed", (kind) => {
  const typed = (p: Pick<Parked, "w" | "conv">, o: { content?: string; ageMs?: number; verifiedAgoMs?: number } = {}) => p.w.t.run(async (ctx: any) => {
    const id = await enqueuePendingMessage(ctx, await ctx.db.get(p.conv), p.w.ids.user, { content: o.content ?? RESUME_TEXT, client_id: "typed-1" });
    await ctx.db.patch(id, { status: "injected", created_at: Date.now() - (o.ageMs ?? 0), ...(o.verifiedAgoMs !== undefined ? { paste_verified_at: Date.now() - o.verifiedAgoMs } : {}) });
    return id;
  });

  test("a fresh injected continue holds the claim and is left alone, and its echo is the run going on", async () => {
    const p = await parked(kind, { mode: "off" });
    const id = await typed(p);
    expect(await claim(p.w, p.id)).toBeNull();
    expect((await p.w.row(id)).status).toBe("injected");
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD });
    await p.w.t.run((ctx: any) => ctx.db.patch(id, { status: "delivered" }));
    await wentOn(p);
    expect(await claim(p.w, p.id)).toBeNull();
    expect((await p.w.row(p.id)).last_run_summary).toContain("still running");
  });

  test("so is a person's own message just pasted into the parked session", async () => {
    const p = await parked(kind, { mode: "off" });
    await typed(p, { content: "please carry on with the second part" });
    expect(await claim(p.w, p.id)).toBeNull();
  });

  test("one that was never echoed is taken once the healer would act on it, and withdrawn", async () => {
    const p = await parked(kind, { mode: "off" });
    const id = await typed(p, { ageMs: 3 * 60_000 });
    expect(await claim(p.w, p.id)).not.toBeNull();
    expect((await p.w.row(id)).status).toBe("cancelled");
    const person = await parked(kind, { mode: "off" });
    const own = await typed(person, { content: "carry on", ageMs: 3 * 60_000 });
    expect(await claim(person.w, person.id)).not.toBeNull();
    expect((await person.w.row(own)).status).toBe("injected"); // a person's own text is the healer's, not ours to cancel
  });

  test("a paste verified moments ago holds the claim however old the row is", async () => {
    const p = await parked(kind, { mode: "off" });
    await typed(p, { ageMs: 60 * 60_000, verifiedAgoMs: 10_000 });
    expect(await claim(p.w, p.id)).toBeNull();
  });
});

describe.each(kinds)("%s: an old stop is not the end of a run that went on", (kind) => {
  const stampStop = (p: Pick<Parked, "w">, at: number) => p.w.t.run(async (ctx: any) => { const m = await ctx.db.query("managed_sessions").first(); await ctx.db.patch(m._id, { agent_status: "stopped", agent_status_updated_at: at }); });

  test("a stop older than the message that went on says nothing: the trigger waits, and a newer one ends the firing", async () => {
    const p = await parked(kind, { mode: "off" });
    await wentOn(p, "working", Date.now() - 1000);
    await stampStop(p, Date.now() - 60_000); // the old process's stop, not yet overwritten by the restarted session's status
    expect(await claim(p.w, p.id)).toBeNull();
    expect((await p.w.row(p.id)).status).toBe("scheduled");
    await stampStop(p, Date.now());
    expect(await claim(p.w, p.id)).toBeNull();
    expect(await p.w.row(p.id)).toMatchObject({ status: "completed", run_count: 1 });
  });
});

test("recovery's command is found among more than 200 newer-or-older ones: the newest are read first", async () => {
  const { w, id, conv } = await parked("claude", { mode: "off" });
  await w.t.run(async (ctx: any) => {
    for (let i = 0; i < 205; i++) await ctx.db.insert("daemon_commands", { user_id: w.ids.user, command: "switch_account", args: JSON.stringify({ conversation_ids: ["other"], cause: "x" }), created_at: Date.now() - 10_000, executed_at: Date.now() - 10_000, target_device_id: "dev" });
    await ctx.db.insert("daemon_commands", { user_id: w.ids.user, command: "switch_account", args: JSON.stringify({ conversation_ids: [String(conv)], cause: "x" }), created_at: Date.now() - 1000, executed_at: Date.now() - 500, target_device_id: "dev" });
  });
  expect(await claim(w, id)).toBeNull();
});

test("... and so are the ones still waiting for their machine", async () => {
  const { w, id, conv } = await parked("claude", { mode: "off" });
  await w.t.run(async (ctx: any) => {
    for (let i = 0; i < 205; i++) await ctx.db.insert("daemon_commands", { user_id: w.ids.user, command: "switch_account", args: JSON.stringify({ conversation_ids: ["other"], cause: "x" }), created_at: Date.now() - 10_000, target_device_id: "dev" });
    await ctx.db.insert("daemon_commands", { user_id: w.ids.user, command: "switch_account", args: JSON.stringify({ conversation_ids: [String(conv)], cause: "x" }), created_at: Date.now() - 1000, target_device_id: "dev" });
  });
  expect(await claim(w, id)).toBeNull();
});
