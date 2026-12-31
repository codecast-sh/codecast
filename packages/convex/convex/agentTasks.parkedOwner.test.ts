// A trigger's run parked at a usage limit has one driver: the trigger resumes it, or account recovery continues it, never
// both. The side that takes the run writes it down in the same mutation (lib/parkedRunOwner.ts), and the other stands aside.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { CONTINUED_BY_RECOVERY, settleParkedTrigger } from "./lib/parkedRunOwner";
import { pinModelLimitParks } from "./lib/modelLimitPins";
import { H, T0, TOKEN, pinWorld, profile, taskOf } from "./pinWorld.testkit";

setDefaultTimeout(60_000);

const THREAD = "019e0000-aaaa-bbbb-cccc-000000000001";
const modes: Record<string, Record<string, unknown>> = { auto: { cc_auto_switch: true }, ask: { cc_recovery_ask: true }, resume: { cc_auto_continue: true }, off: {} };
// A Codex login with room again: its window rolled after the park, so recovery continues.
const codexLogin = {
  active_email: "a@x.com", active_since: T0 - 24 * H,
  profiles: [{ name: "a", email: "a@x.com", usage: { fetched_at: T0 - 1000, session: { percent: 4, resets_at: T0 - 5 * 60_000 }, weekly: { percent: 30, resets_at: T0 + 72 * H } } }],
};
const limited = { pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: T0 - 10 * 60_000, updated_at: T0 - 9 * 60_000 };
const claim = (w: any, id: any, says: Record<string, unknown> = {}) => w.t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: id, daemon_id: "d1", run_pins: true, profile_pins: true, codex_profile_runs: true, ...says });
const recover = (w: any) => w.t.mutation(internal.accountSwitch.autoSwitchCheck, { user_id: w.ids.user });
const sends = (w: any) => w.t.run(async (ctx: any) => (await ctx.db.query("pending_messages").collect()).filter((m: any) => m.content === "continue"));

type Kind = "codex" | "claude";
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
  const ownerWakes = () => w.t.run(async (ctx: any) => (await ctx.db.query("pending_messages").collect()).filter((m: any) => String(m.conversation_id) === String(owner)));
  return { w, id, conv: w.ids.convs[0], owner, ownerWakes };
}
const report = (w: any, id: any, summary = "all done") => w.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: id, run_session_uuid: THREAD, summary });

describe.each(["codex", "claude"] as const)("%s run without a pin: recovery takes the parked run first", (kind) => {
  test("the continue settles the park as the one run it is, and the trigger starts nothing", async () => {
    const { w, id, ownerWakes } = await parked(kind);
    expect(await w.row(id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD, run_count: 0 });
    expect(await recover(w)).toMatchObject({ acted: expect.stringMatching(/continue/) });
    expect(await sends(w)).toHaveLength(1);
    const row = await w.row(id);
    expect(row).toMatchObject({ status: "completed", run_count: 1, retry_count: 0, last_run_summary: CONTINUED_BY_RECOVERY, last_run_failed: false, continued_run_session_uuid: THREAD, last_run_session_uuid: THREAD });
    expect(row.parked_run_session_uuid).toBeUndefined();
    expect(await claim(w, id)).toBeNull();
    expect(await ownerWakes()).toEqual([]); // the settle wakes nobody
  });

  test("a repeating trigger goes to its next regular slot, due once, and its next run is a fresh one", async () => {
    const { w, id } = await parked(kind, { task: { schedule_type: "recurring", interval_ms: H } });
    const slot = (await w.row(id)).cadence_slot_at;
    expect(slot).toBe(T0 - 1000);
    await recover(w);
    const row = await w.row(id);
    expect(row).toMatchObject({ status: "scheduled", run_count: 1, run_at: slot + H, last_run_summary: CONTINUED_BY_RECOVERY });
    expect(row.cadence_slot_at).toBeUndefined();
    expect(await w.t.query(api.agentTasks.getDueTasks, { api_token: TOKEN })).toEqual([]);
    await w.t.run((ctx: any) => ctx.db.patch(id, { run_at: T0 - 1 }));
    const next = await claim(w, id);
    expect(next.parked_run_session_uuid).toBeUndefined(); // nothing of the continued run is resumed by the next slot
  });

  test("a watch trigger and an event trigger count the settle as the one run it is", async () => {
    const watch = await parked(kind, { task: { schedule_type: "recurring", interval_ms: H, watch: true, precheck: "true" } });
    await recover(watch.w);
    expect(await watch.w.row(watch.id)).toMatchObject({ status: "scheduled", run_count: 1, last_run_summary: CONTINUED_BY_RECOVERY });
    expect(await report(watch.w, watch.id, "watched")).toBe(true);
    expect(await watch.w.row(watch.id)).toMatchObject({ run_count: 1, last_run_summary: "watched" });

    const event = await parked(kind, { task: { schedule_type: "event", run_at: undefined, pending_events: [{ at: T0, after_claim: true, summary: "late" }] } });
    await recover(event.w);
    const row = await event.w.row(event.id);
    expect(row).toMatchObject({ status: "scheduled", run_count: 1, last_run_summary: CONTINUED_BY_RECOVERY });
    expect(row.pending_events).toHaveLength(1); // an event that came after the claim is still owed a run of its own
  });

  test("the run's own report records its summary and counts no second run", async () => {
    const { w, id } = await parked(kind, { task: { schedule_type: "recurring", interval_ms: H } });
    await recover(w);
    const before = await w.row(id);
    expect(await report(w, id, "work finished")).toBe(true);
    const after = await w.row(id);
    expect(after).toMatchObject({ status: "scheduled", run_count: 1, run_at: before.run_at, last_run_summary: "work finished" });
    expect(after.continued_run_session_uuid).toBeUndefined();
    expect(await report(w, id, "again")).toBe(true); // an ordinary report from now on, as before this change
    expect((await w.row(id)).run_count).toBe(2);
  });

  test("the report of a one-off run is recorded on its completed trigger, and wakes the session that armed it once", async () => {
    const { w, id, ownerWakes } = await parked(kind);
    await recover(w);
    expect(await ownerWakes()).toEqual([]);
    expect(await report(w, id, "one-off done")).toBe(true);
    expect(await w.row(id)).toMatchObject({ status: "completed", run_count: 1, last_run_summary: "one-off done" });
    expect(await ownerWakes()).toHaveLength(1);
    expect(await report(w, id, "twice")).toBe(false);
    expect(await ownerWakes()).toHaveLength(1);
  });

  test("the report does not end the next slot's firing when it comes while that one runs", async () => {
    const { w, id } = await parked(kind, { task: { schedule_type: "recurring", interval_ms: H } });
    await recover(w);
    await w.t.run((ctx: any) => ctx.db.patch(id, { run_at: T0 - 1 }));
    await claim(w, id, { daemon_id: "d2" });
    const running = await w.row(id);
    expect(running.status).toBe("running");
    await report(w, id, "late report");
    expect(await w.row(id)).toMatchObject({ status: "running", lease_holder: running.lease_holder, run_count: 1, last_run_summary: "late report" });
  });

  test("a later limit in the continued run is recovery's alone: the old daemon's reports change nothing", async () => {
    const { w, id } = await parked(kind);
    await recover(w);
    const settled = await w.row(id);
    expect(await w.t.mutation(api.agentTasks.failTaskRun, { api_token: TOKEN, task_id: id, daemon_id: "d1", error: "limit again", run_session_uuid: THREAD })).toBe(false);
    expect(await w.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: id, daemon_id: "d1", run_session_uuid: THREAD })).toBe(false);
    expect(await w.row(id)).toEqual(settled);
  });

  test("a sweep of lapsed leases finds nothing to retry or park", async () => {
    const { w, id } = await parked(kind, { task: { schedule_type: "recurring", interval_ms: H } });
    await recover(w);
    const settled = await w.row(id);
    await w.t.mutation(internal.agentTasks.reclaimStaleTasks, {});
    expect(await w.row(id)).toEqual(settled);
  });
});

describe("the trigger takes the parked run first", () => {
  test("a Codex run without a pin starts anew, and its old conversation's limit flag goes, so recovery revives nothing", async () => {
    const { w, id, conv } = await parked("codex");
    const claimed = await claim(w, id);
    expect(claimed.parked_run_session_uuid).toBeUndefined();
    expect(await w.row(conv)).toMatchObject({ pending_api_error: false });
    expect(await recover(w)).toMatchObject({ acted: "nothing_blocked" });
    expect(await sends(w)).toEqual([]);
    expect(await w.row(id)).toMatchObject({ status: "running", run_count: 0 });
  });

  test("a Claude run without a pin keeps its session, and recovery leaves the conversation to the trigger that runs it", async () => {
    const { w, id, conv } = await parked("claude");
    expect((await claim(w, id)).parked_run_session_uuid).toBe(THREAD);
    expect(await w.row(conv)).toMatchObject({ pending_api_error: true }); // the flag stays until the run answers
    expect(await recover(w)).toMatchObject({ acted: "nothing_blocked" });
    expect(await sends(w)).toEqual([]);
    // the daemon's first beat clears the parked id: the run is still the trigger's
    await w.t.mutation(api.agentTasks.renewLease, { api_token: TOKEN, task_id: id, daemon_id: "d1" });
    expect(await recover(w)).toMatchObject({ acted: "nothing_blocked" });
    expect(await sends(w)).toEqual([]);
  });

  test("a person's own continue of that run is left out too, as a second driver of the same session", async () => {
    const { w, id } = await parked("claude");
    await claim(w, id);
    const res = await w.t.mutation(api.accountSwitch.continueAllBlocked, { api_token: TOKEN });
    expect(res).toMatchObject({ continued: 0 });
    expect(await sends(w)).toEqual([]);
  });

  test("an edit of the trigger's pin drops the park, and recovery does not revive the run the owner moved away from", async () => {
    const { w, id, conv } = await parked("claude");
    await w.t.mutation(api.agentTasks.updateTask, { api_token: TOKEN, task_id: id, cc_account: "fleet" });
    expect((await w.row(id)).parked_run_session_uuid).toBeUndefined();
    expect(await w.row(conv)).toMatchObject({ pending_api_error: false });
    await recover(w);
    expect(await sends(w)).toEqual([]);
  });

  test("a Claude launch that fails puts the trigger back to scheduled with its parked id, and either side may take it again", async () => {
    const trigger = await parked("claude");
    await claim(trigger.w, trigger.id);
    await trigger.w.t.mutation(api.agentTasks.failTaskRun, { api_token: TOKEN, task_id: trigger.id, daemon_id: "d1", error: "tmux is not installed" });
    expect(await trigger.w.row(trigger.id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD });
    expect((await claim(trigger.w, trigger.id, { daemon_id: "d2" })).parked_run_session_uuid).toBe(THREAD); // the trigger again

    const recovery = await parked("claude");
    await claim(recovery.w, recovery.id);
    await recovery.w.t.mutation(api.agentTasks.failTaskRun, { api_token: TOKEN, task_id: recovery.id, daemon_id: "d1", error: "tmux is not installed" });
    expect(await recover(recovery.w)).toMatchObject({ acted: "continue" }); // or recovery
    expect(await recovery.w.row(recovery.id)).toMatchObject({ status: "completed", run_count: 1, last_run_summary: CONTINUED_BY_RECOVERY });
  });

  test("run now while parked claims as before, and recovery does not drive it as well", async () => {
    for (const kind of ["codex", "claude"] as const) {
      const { w, id } = await parked(kind);
      expect(await w.t.mutation(api.agentTasks.runTaskNow, { api_token: TOKEN, task_id: id })).toBe(true);
      expect(await claim(w, id)).not.toBeNull();
      await recover(w);
      expect(await sends(w)).toEqual([]);
    }
  });
});

describe("every other way recovery acts on a parked run takes it too", () => {
  test("a Codex reset credit spent for it", async () => {
    const credit = { active_email: "a@x.com", active_since: T0 - 24 * H, profiles: [{ name: "a", email: "a@x.com", usage: { fetched_at: T0, reset_credits: { available: 2 } } }] };
    const { w, id } = await parked("codex", { conv: { pending_api_error_at: T0 - 60_000, updated_at: T0 - 30_000 }, device: { codex_accounts: credit, settings: { codex_reset_credit_auto: true } } });
    expect(await recover(w)).toMatchObject({ acted: "redeem_reset_credit" });
    expect(await w.row(id)).toMatchObject({ status: "completed", run_count: 1, last_run_summary: CONTINUED_BY_RECOVERY });
  });

  test("a Claude run moved alone to the account with room on its model", async () => {
    const scoped = (fable: number) => ({ ...profile("x", 10).usage, weekly_scoped: { percent: fable, resets_at: T0 + 72 * H, label: "Fable" } });
    const profiles = [{ ...profile("fleet", 10), usage: scoped(100) }, { ...profile("spare", 10), usage: scoped(22) }];
    const { w, id, conv } = await parked("claude", { profiles });
    await w.t.run(async (ctx: any) => {
      const device = await ctx.db.query("devices").first();
      const row = await ctx.db.get(conv);
      const moved = await pinModelLimitParks(ctx, w.ids.user, { parks: [{ conv: row, family: "fable" }], online: [device], primary: device, now: T0 });
      expect(moved.map((m: any) => m.profile)).toEqual(["spare"]);
    });
    expect(await w.row(id)).toMatchObject({ status: "completed", run_count: 1, last_run_summary: CONTINUED_BY_RECOVERY });
  });
});

describe("what is left as it was", () => {
  test("recovery off: only the trigger acts", async () => {
    const { w, id } = await parked("codex", { mode: "off" });
    expect(await recover(w)).toMatchObject({ acted: "off" });
    expect(await w.row(id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD, run_count: 0 });
    expect(await claim(w, id)).not.toBeNull();
  });

  test("a Codex run under a profile is not touched by recovery, and stays parked", async () => {
    const { w, id } = await parked("codex", { conv: { codex_profile: "work", cc_pin_fixed: false }, task: { codex_profile: "work" } });
    expect(await recover(w)).toMatchObject({ acted: "nothing_blocked" });
    expect(await w.row(id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD });
    expect(await sends(w)).toEqual([]);
  });

  test("a pinned Claude run is not touched by recovery, and stays parked", async () => {
    const { w, id } = await parked("claude", { conv: { cc_account: "work", cc_pin_fixed: true, cc_account_auto: false } });
    await recover(w);
    expect(await w.row(id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD, run_count: 0 });
    expect(await sends(w)).toEqual([]);
  });

  test("a person's switch of a pinned run takes it like any other", async () => {
    const { w, id, conv } = await parked("claude", { conv: { cc_account: "work", cc_pin_fixed: true, cc_account_auto: false } });
    await w.as.mutation(api.accountSwitch.requestAccountSwitch, { profile: "spare", conversation_ids: [conv] });
    expect(await w.row(conv)).toMatchObject({ cc_pin_fixed: false, cc_account: "spare" });
    expect(await w.row(id)).toMatchObject({ status: "completed", run_count: 1, last_run_summary: CONTINUED_BY_RECOVERY });
  });

  test("a person's switch that would not move a pinned run leaves its trigger parked", async () => {
    const { w, id, conv } = await parked("claude", { conv: { cc_account: "work", cc_pin_fixed: true, cc_account_auto: false } });
    await w.as.mutation(api.accountSwitch.requestAccountSwitch, { profile: "spare" }); // the whole fleet: a pinned run stays where it is
    expect(await w.row(conv)).toMatchObject({ cc_pin_fixed: true });
    expect(await w.row(id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD });
  });

  test("a recovery that only proposes or only waits settles nothing", async () => {
    // every account is spent, so a Claude run has nothing to continue on
    const spent = [profile("fleet", 100), profile("work", 100), profile("spare", 100)];
    for (const mode of ["ask", "auto", "resume"]) {
      const { w, id } = await parked("claude", { mode, profiles: spent });
      await recover(w);
      expect(await sends(w)).toEqual([]);
      expect(await w.row(id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD, run_count: 0 });
    }
  });

  test("a trigger that parked nothing is untouched by a recovery of other sessions", async () => {
    const { w, id } = await parked("claude");
    const other = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { short_id: "tr-2", status: "scheduled", run_at: T0 + 10 * H })));
    await recover(w);
    expect(await w.row(other)).toMatchObject({ status: "scheduled", run_count: 0 });
    expect((await w.row(id)).status).toBe("completed");
  });

  test("a trigger already running the park is never settled by a recovery that reads a stale list", async () => {
    const { w, id, conv } = await parked("claude");
    await claim(w, id);
    const before = await w.row(id);
    expect(await w.t.run(async (ctx: any) => settleParkedTrigger(ctx, await ctx.db.get(conv), T0))).toBe(false);
    expect(await w.row(id)).toEqual(before);
  });

  test("an older conversation that is not the park's own is not settled", async () => {
    const { w, id } = await parked("claude");
    const stranger = await w.t.run((ctx: any) => ctx.db.insert("conversations", {
      user_id: w.ids.user, agent_type: "claude_code", session_id: "other-run", status: "active", started_at: T0 - H, updated_at: T0 - 30_000, message_count: 3, project_path: "/r", agent_task_id: id,
      owner_device_id: "dev", ...limited,
    }));
    await recover(w);
    expect(await w.row(stranger)).toBeTruthy();
    expect((await w.row(id)).last_run_session_uuid).toBe(THREAD); // the park's own run is the one settled
  });
});
