// A trigger's run parked at a usage limit is resumed by the next claim. The parked session id stays until the run is
// alive, the run resumes under the pin it started with, and a person moving it off that pin does so only when it moves.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { T0, TOKEN, fixedParked, pinWorld, profile, taskOf } from "./pinWorld.testkit";

setDefaultTimeout(60_000);

const PARKED = "11111111-2222-3333-4444-555555555555";
const claim = (w: any, id: any, daemon = "d1") => w.t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: id, daemon_id: daemon, run_pins: true });
const parkedTask = (w: any, extra: Record<string, unknown> = {}) =>
  w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { parked_run_session_uuid: PARKED, cc_account: "work", ...extra })));

describe("the parked session id", () => {
  test("rides out on the claim and stays on the row while the launch has not worked", async () => {
    const w = await pinWorld([]);
    const id = await parkedTask(w);
    expect((await claim(w, id)).parked_run_session_uuid).toBe(PARKED);
    expect((await w.row(id)).parked_run_session_uuid).toBe(PARKED);
    // A second machine cannot claim a firing the first holds.
    expect(await claim(w, id, "d2")).toBeNull();
    // The launch fails (an account signed out): no run, so the failure names no session and the retry resumes the same one.
    await w.t.mutation(api.agentTasks.failTaskRun, { api_token: TOKEN, task_id: id, daemon_id: "d1", error: "Account is signed out" });
    expect((await w.row(id)).parked_run_session_uuid).toBe(PARKED);
    await w.t.run((ctx: any) => ctx.db.patch(id, { run_at: T0 - 1 }));
    expect((await claim(w, id, "d2")).parked_run_session_uuid).toBe(PARKED);
  });

  test("goes when the run is alive, when it ends and when a started run fails", async () => {
    const w = await pinWorld([]);
    const alive = await parkedTask(w);
    await claim(w, alive);
    expect(await w.t.mutation(api.agentTasks.renewLease, { api_token: TOKEN, task_id: alive, daemon_id: "d1" })).toBe(true);
    expect((await w.row(alive)).parked_run_session_uuid).toBeUndefined();
    const done = await parkedTask(w, { short_id: "tr-2" });
    await claim(w, done);
    await w.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: done, daemon_id: "d1", summary: "ok" });
    expect((await w.row(done)).parked_run_session_uuid).toBeUndefined();
    const failed = await parkedTask(w, { short_id: "tr-3" });
    await claim(w, failed);
    await w.t.mutation(api.agentTasks.failTaskRun, { api_token: TOKEN, task_id: failed, daemon_id: "d1", error: "died", run_session_uuid: PARKED });
    expect((await w.row(failed)).parked_run_session_uuid).toBeUndefined();
  });
});

describe("the pin a parked run resumes under", () => {
  const run = { session_id: PARKED, cc_account: "work", cc_pin_fixed: true, cc_account_auto: false };
  const pins = (r: any) => ({ account: r.cc_account, profile: r.claude_profile });

  test("is the one it started with when the trigger was edited meanwhile", async () => {
    const w = await pinWorld([run]);
    const id = await parkedTask(w, { cc_account: "other" });
    expect(pins(await claim(w, id))).toEqual({ account: "work", profile: undefined });
    const removed = await parkedTask(w, { short_id: "tr-2", cc_account: undefined });
    expect(pins(await claim(w, removed))).toEqual({ account: "work", profile: undefined });
  });

  test("is none for a run that began unpinned, and the trigger's when its conversation has not synced", async () => {
    const w = await pinWorld([{ session_id: PARKED }]);
    expect(pins(await claim(w, await parkedTask(w, { cc_account: "added-later" })))).toEqual({ account: undefined, profile: undefined });
    const unsynced = await pinWorld([]);
    expect(pins(await claim(unsynced, await parkedTask(unsynced, { cc_account: "work" })))).toEqual({ account: "work", profile: undefined });
  });
});

describe("a person switching one pinned run", () => {
  const second = { session_id: "run-b", cc_account: "work", cc_pin_fixed: true, cc_account_auto: false, owner_device_id: "dev2", pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: T0 - 60_000 };

  test("releases it when its machine has the account, and not when the machine lacks it", async () => {
    const w = await pinWorld([fixedParked, second]);
    // A second machine that has no "spare" account saved.
    await w.t.run((ctx: any) => ctx.db.insert("devices", { user_id: w.ids.user, device_id: "dev2", label: "Box", platform: "linux", last_seen: Date.now(), cc_accounts: { active_email: "fleet@x.com", active_since: T0 - 24 * 3_600_000, profiles: [profile("fleet", 10)] } }));
    const res: any = await w.as.mutation(api.accountSwitch.requestAccountSwitch, { profile: "spare", conversation_ids: [w.ids.convs[0], w.ids.convs[1]] });
    expect(res.unswitchable).toBe(1);
    expect((await w.row(w.ids.convs[0])).cc_pin_fixed).toBeUndefined();
    expect(await w.row(w.ids.convs[1])).toMatchObject({ cc_account: "work", cc_pin_fixed: true });
  });
});
