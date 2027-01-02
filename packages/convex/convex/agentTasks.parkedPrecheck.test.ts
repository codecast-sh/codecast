// A precheck decides whether a trigger starts something new. A run that waits at a usage limit passed it already and may have
// used up the change that woke it, so its firing goes on whatever the precheck says by then: no skip drops the run or ends its
// firing, and the saved precheck state stays where it was, so a change that came in meanwhile wakes the next firing.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { triggerFiringGated } from "@codecast/shared/contracts";
import { api, internal } from "./_generated/api";
import { refuseUnrunGate } from "./agentTasks";
import { H, TOKEN } from "./pinWorld.testkit";
import { THREAD, claim, kinds, limitAgain, parked, report, resetClock, wentOn } from "./agentTasks.parkedOwner.testkit";

setDefaultTimeout(60_000);
afterEach(resetClock);

const NEXT = "019e0000-aaaa-bbbb-cccc-000000000002";
const gated = { schedule_type: "recurring", interval_ms: H, precheck: "./anything-new.sh" };
const resumes = { codex_parked_resume: true, device_id: "dev" };
const kindsOfRun = [
  ["claude", "claude", {}, {}],
  ["codex", "codex", {}, {}],
  ["codex under a profile", "codex", { codex_profile: "work" }, resumes],
  ["codex under a profile, on a daemon that cannot take its thread up", "codex", { codex_profile: "work" }, { device_id: "dev" }],
] as const;
const make = (kind: any, pins: Record<string, unknown>, task: Record<string, unknown> = {}) => parked(kind, { mode: "off", conv: pins, task: { ...gated, ...pins, ...task } });
const makeDue = (p: any) => p.w.t.run((ctx: any) => ctx.db.patch(p.id, { run_at: Date.now() - 1 }));
const skip = (p: any, more: Record<string, unknown> = {}) => p.w.t.mutation(api.agentTasks.skipTaskRun, {
  api_token: TOKEN, task_id: p.id, daemon_id: "d1", command: gated.precheck, exit_code: 1, timed_out: false, duration_ms: 1, reason: "nothing to do", ...more,
});
const fail = (p: any, run_session_uuid?: string) => p.w.t.mutation(api.agentTasks.failTaskRun, { api_token: TOKEN, task_id: p.id, daemon_id: "d1", error: "it broke", run_session_uuid });
const beat = (p: any) => p.w.t.mutation(api.agentTasks.renewLease, { api_token: TOKEN, task_id: p.id, daemon_id: "d1" });
/** The run goes again: its limit banner is gone. */
const overLimit = (p: any) => p.w.t.run((ctx: any) => ctx.db.patch(p.conv, { pending_api_error: false, pending_api_error_kind: undefined, pending_api_error_at: undefined }));
const skipsOf = (p: any) => p.w.t.run((ctx: any) => ctx.db.query("agent_task_precheck_skips").collect());
/** What a daemon does with a due firing while the precheck finds nothing to do. Every version decides on the claimed row over
 *  the polled one; one from before 2026-12-31 takes from the polled row what the claim leaves out. */
const fires = async (p: any, { device_id, ...more }: Record<string, unknown> = {}) => {
  const says = { ...more, ...(device_id ? { device_id } : {}) };
  await makeDue(p);
  const [polled] = await p.w.t.query(api.agentTasks.getDueTasks, { api_token: TOKEN, ...more });
  const claimed = await claim(p.w, p.id, says);
  if (!claimed) return null;
  const sent = Object.fromEntries(Object.entries(claimed).filter(([, v]) => v !== undefined));
  const seen = { ...polled, ...sent } as any;
  if (!triggerFiringGated(seen) && !triggerFiringGated(polled)) return claimed;
  await skip(p);
  return "skipped" as const;
};

describe.each(kindsOfRun)("%s: a run that waits at its limit", (_name, kind, pins, says) => {
  test.each(["exit", "changes", "state"])("is taken up with a %s precheck that has nothing to do, by a daemon of any age", async (precheck_mode) => {
    const p = await make(kind, pins, { precheck_mode: precheck_mode === "exit" ? undefined : precheck_mode, precheck_state: "seen 3", precheck_message: "3 is new" });
    const claimed = await fires(p, says);
    expect(claimed).toMatchObject({ precheck: "", precheck_message: "3 is new", retry_count: 0 });
    expect(await p.w.row(p.id)).toMatchObject({ status: "running", precheck: gated.precheck, precheck_state: "seen 3", precheck_message: "3 is new" });
    expect(await skipsOf(p)).toEqual([]);
  });

  test("a claim whose answer got lost says the same the second time", async () => {
    const p = await make(kind, pins);
    await makeDue(p);
    await claim(p.w, p.id, says);
    expect(await claim(p.w, p.id, says)).toMatchObject({ precheck: "" });
  });

  test("a firing whose machine was lost after the claim goes on without asking the precheck", async () => {
    const p = await make(kind, pins);
    await fires(p, says);
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { lease_expires_at: Date.now() - 1 }));
    await overLimit(p);
    await p.w.t.mutation(internal.agentTasks.reclaimStaleTasks, {});
    expect(await fires(p, says)).toMatchObject({ precheck: "" });
  });

  // A row parked before parked_run_at existed names its run by the id alone, which a claim that replaces the run drops.
  test.each([["one-off", { schedule_type: "once" }], ["repeating", {}]])("%s, parked before the block had a mark: poll, claim, a repeated claim and a lost machine all go on", async (_n, schedule) => {
    const p = await make(kind, pins, schedule);
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { parked_run_at: undefined }));
    expect(await fires(p, says)).toMatchObject({ precheck: "" });
    expect(await claim(p.w, p.id, says)).toMatchObject({ precheck: "" });
    await beat(p);
    await overLimit(p);
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { lease_expires_at: Date.now() - 1 }));
    await p.w.t.mutation(internal.agentTasks.reclaimStaleTasks, {});
    expect(await fires(p, says)).toMatchObject({ precheck: "" });
    expect(await skip(p)).toBe(true); // one that arrives all the same does not complete it
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", run_count: 0 });
    expect(await skipsOf(p)).toEqual([]);
  });

  test("the firing after it is the precheck's again", async () => {
    const p = await make(kind, pins);
    const { parked_run_session_uuid = NEXT } = await fires(p, says) as any; // the run that waited, or the one in its place
    await overLimit(p);
    expect(await p.w.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: p.id, daemon_id: "d1", run_session_uuid: parked_run_session_uuid, summary: "done" })).toBe(true);
    expect(await fires(p, says)).toBe("skipped");
    expect(await skipsOf(p)).toHaveLength(1);
  });
});

describe.each(kinds)("%s: a skip that arrives all the same (a claim answered before this rule)", (kind) => {
  test.each([["one-off", { schedule_type: "once" }], ["repeating", {}]])("%s: hands the firing back with its run, and no change is lost", async (_name, schedule) => {
    const p = await make(kind, {}, { ...schedule, precheck_mode: "state", precheck_state: "seen 3" });
    await makeDue(p);
    await claim(p.w, p.id);
    const before = await p.w.row(p.id);
    expect(await skip(p, { precheck_mode: "state", precheck_state: "seen 4" })).toBe(true);
    const row = await p.w.row(p.id);
    expect(row).toMatchObject({ status: "scheduled", precheck_state: "seen 3", run_count: before.run_count, parked_run_at: before.parked_run_at });
    expect(row.parked_run_session_uuid).toBe(before.parked_run_session_uuid);
    expect(row.lease_holder).toBeUndefined();
    expect(row.run_at).toBeGreaterThan(Date.now());
    expect(row.run_at).toBeLessThan(Date.now() + 10 * 60_000);
    expect(await skipsOf(p)).toEqual([]);
    expect(await fires(p)).toMatchObject({ status: "running", precheck: "" });
  });
});

// A publishing trigger, every 30 minutes, whose precheck is "is there something unpublished". Its run met the limit, went out
// with the change, and the precheck had nothing to do from then on. A skip dropped the run, the next firing started a second
// one, recovery continued both, and the first one's report replaced the second's.
test("a skip during the wait starts no second run, and the one run reports once", async () => {
  const p = await parked("claude", { mode: "resume", task: gated });
  expect(await fires(p)).toMatchObject({ parked_run_session_uuid: THREAD }); // the precheck would have said no here
  expect(await fail(p, THREAD)).toBe(true); // the limit still stands
  expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD, run_count: 0 });
  await wentOn(p, "working"); // recovery continued it
  expect(await fires(p)).toBeNull(); // the trigger stands aside
  expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD });
  await limitAgain(p);
  expect(await fires(p)).toMatchObject({ parked_run_session_uuid: THREAD }); // and takes it up when it stops at a limit again
  expect(await report(p.w, p.id, "published")).toBe(true);
  const ended = await p.w.row(p.id);
  expect(ended).toMatchObject({ status: "scheduled", run_count: 1, last_run_summary: "published", last_run_session_uuid: THREAD });
  expect(ended.parked_run_session_uuid).toBeUndefined();
});

describe.each(kinds)("%s: a run the trigger does let go is on its list, and its late report stays out of the newer run's", (kind) => {
  const ways: Record<string, (p: any) => Promise<unknown>> = {
    "its resume failed and named the run": (p) => fail(p, THREAD),
    "its launches failed until the retries were spent": async (p) => { await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { max_retries: 1 })); await fail(p); },
    "its lease ran out with the retries spent": async (p) => {
      await overLimit(p);
      // The sweep fails a firing whose run exists; one that never launched goes back unspent.
      await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { max_retries: 0, lease_expires_at: Date.now() - 1, firing_claimed_at: 1 }));
      await p.w.t.mutation(internal.agentTasks.reclaimStaleTasks, {});
    },
    "the server refused a gate no machine can run": (p) => p.w.t.run(async (ctx: any) => refuseUnrunGate(ctx, await ctx.db.get(p.id), "no machine")),
  };
  test.each(Object.keys(ways))("%s", async (way) => {
    const p = await make(kind, {});
    await makeDue(p);
    await claim(p.w, p.id);
    if (way.startsWith("its resume")) { await beat(p); await overLimit(p); }
    // A Codex run with no profile is replaced at the claim, which lists it there; start from the waiting run again.
    if (kind === "codex") await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { parked_run_session_uuid: THREAD, let_go_runs: undefined }));
    await ways[way](p);
    const left = await p.w.row(p.id);
    expect(left.parked_run_session_uuid).toBeUndefined();
    expect(left.parked_run_at).toBeUndefined();
    expect(left.let_go_runs).toMatchObject([{ uuid: THREAD, replaced: true }]);

    await makeDue(p);
    expect(await claim(p.w, p.id)).not.toBeNull();
    expect(await report(p.w, p.id, "the old run's")).toBe(false); // while the newer one goes
    await p.w.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: p.id, daemon_id: "d1", summary: "the new run's", run_session_uuid: NEXT });
    const before = await p.w.row(p.id);
    expect(before).toMatchObject({ last_run_summary: "the new run's" });
    expect(await report(p.w, p.id, "the old run's")).toBe(false); // and once it has reported
    expect(await p.w.row(p.id)).toEqual(before);
  });
});
