// A trigger's run parked at a usage limit is resumed by the next claim. The parked session id stays until the run is
// alive, the run resumes under the pin it started with, and a person moving it off that pin does so only when it moves.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { T0, TOKEN, atLimit, fixedParked, pinWorld, profile, taskOf } from "./pinWorld.testkit";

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

  // An agent this codecast does not know runs as claude (triggerClientOf answers null), so its parked run is still the trigger's.
  test("stays on the claim of a trigger whose stored agent names no client", async () => {
    const w = await pinWorld([]);
    const id = await parkedTask(w, { agent_type: "gpt-5" });
    expect((await claim(w, id)).parked_run_session_uuid).toBe(PARKED);
    const other = await parkedTask(w, { short_id: "tr-2", agent_type: "gemini" });
    expect((await claim(w, other)).parked_run_session_uuid).toBeUndefined();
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

describe("the parked session when the last retry is spent", () => {
  test("goes with it, so the trigger the next slot starts is not tied to a run that never came alive", async () => {
    const w = await pinWorld([]);
    const spent = await parkedTask(w, { retry_count: 2, cc_account: undefined });
    await claim(w, spent);
    await w.t.mutation(api.agentTasks.failTaskRun, { api_token: TOKEN, task_id: spent, daemon_id: "d1", error: "Account is signed out" });
    expect(await w.row(spent)).toMatchObject({ retry_count: 3, last_run_failed: true });
    expect((await w.row(spent)).parked_run_session_uuid).toBeUndefined();
  });
});

describe("the parked run the owner has not changed", () => {
  const run = { session_id: PARKED, cc_account: "work", cc_pin_fixed: true, cc_account_auto: false, ...atLimit };
  const pins = (r: any) => ({ account: r.cc_account, profile: r.claude_profile });

  test("resumes on the pin it started with, which is the trigger's", async () => {
    const w = await pinWorld([run]);
    const claimed = await claim(w, await parkedTask(w, { cc_account: "work" }));
    expect(claimed.parked_run_session_uuid).toBe(PARKED);
    expect(pins(claimed)).toEqual({ account: "work", profile: undefined });
  });

  test("resumes a run that began unpinned while the trigger is unpinned, and the trigger's when its conversation has not synced", async () => {
    const w = await pinWorld([{ session_id: PARKED, ...atLimit }]);
    expect((await claim(w, await parkedTask(w, { cc_account: undefined }))).parked_run_session_uuid).toBe(PARKED);
    const unsynced = await pinWorld([]);
    const claimed = await claim(unsynced, await parkedTask(unsynced, { cc_account: "work" }));
    expect(claimed.parked_run_session_uuid).toBe(PARKED);
    expect(pins(claimed)).toEqual({ account: "work", profile: undefined });
  });

  test("resumes a run a person moved off the pin by hand, on the account they chose and not the trigger's", async () => {
    const w = await pinWorld([{ session_id: PARKED, cc_account: "spare", cc_account_auto: false, ...atLimit }]);
    const claimed = await claim(w, await parkedTask(w, { cc_account: "work" }));
    expect(claimed.parked_run_session_uuid).toBe(PARKED);
    expect(pins(claimed)).toEqual({ account: "spare", profile: undefined });
  });
});

// The owner's change wins (PR review 6461094345): a parked session is dropped, and the run starts fresh on what the
// trigger says now, rather than resuming under a pin the trigger no longer holds or never running at all.
describe("the parked run the owner has changed", () => {
  const run = { session_id: PARKED, cc_account: "work", cc_pin_fixed: true, cc_account_auto: false, ...atLimit };

  test("is dropped when the pin moved to another account, and the run starts on the new one", async () => {
    const w = await pinWorld([run]);
    const id = await parkedTask(w, { cc_account: "spare" });
    const claimed = await claim(w, id);
    expect(claimed).toMatchObject({ cc_account: "spare", status: "running" });
    expect(claimed.parked_run_session_uuid).toBeUndefined();
    expect((await w.row(id)).parked_run_session_uuid).toBeUndefined();
  });

  test("is dropped when the trigger now runs another client and holds no pin, so the claim is not refused three times in a row", async () => {
    const w = await pinWorld([run]);
    const id = await parkedTask(w, { agent_type: "codex", cc_account: undefined });
    const claimed = await claim(w, id);
    expect(claimed.agent_type).toBe("codex");
    expect(claimed.cc_account).toBeUndefined();
    expect(claimed.parked_run_session_uuid).toBeUndefined();
  });

  test("is dropped when the trigger now runs another client, though the run was unpinned and so is the trigger", async () => {
    const w = await pinWorld([{ session_id: PARKED, ...atLimit }]);
    const claimed = await claim(w, await parkedTask(w, { agent_type: "codex", cc_account: undefined }));
    expect(claimed.agent_type).toBe("codex");
    expect(claimed.parked_run_session_uuid).toBeUndefined();
  });

  test("is dropped when the pin was taken off, and an older daemon is then not handed a pinned run", async () => {
    const w = await pinWorld([run]);
    const id = await parkedTask(w, { cc_account: undefined });
    const claimed = await w.t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: id, daemon_id: "d1" });
    expect(claimed).not.toBeNull();
    expect(claimed.cc_account).toBeUndefined();
    expect(claimed.parked_run_session_uuid).toBeUndefined();
  });

  test("is dropped when the trigger was pinned after the run began unpinned", async () => {
    const w = await pinWorld([{ session_id: PARKED, ...atLimit }]);
    const claimed = await claim(w, await parkedTask(w, { cc_account: "added-later" }));
    expect(claimed).toMatchObject({ cc_account: "added-later" });
    expect(claimed.parked_run_session_uuid).toBeUndefined();
  });

  test("a retry of the claim whose answer was lost returns the same run", async () => {
    const w = await pinWorld([run]);
    const id = await parkedTask(w, { cc_account: "work" });
    const first = await claim(w, id);
    const retry = await claim(w, id);
    expect(retry).toMatchObject({ parked_run_session_uuid: PARKED, cc_account: first.cc_account });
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
    expect((await w.row(w.ids.convs[0])).cc_pin_fixed).toBe(false); // moved by a person: not undefined, which means never pinned
    expect(await w.row(w.ids.convs[1])).toMatchObject({ cc_account: "work", cc_pin_fixed: true });
  });
});
