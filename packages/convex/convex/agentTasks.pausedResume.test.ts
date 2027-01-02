// A pause ends a resumed firing (endedRunResume): its prompt is refused or withdrawn, the daemon fails the firing with a reason that
// names no thread, and nothing ran. Resuming goes on in the same thread. A failure that is a real one is recorded and told as any.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { resumeClientId } from "@codecast/shared/contracts/triggerAgent";
import { TOKEN } from "./pinWorld.testkit";
import { THREAD, claim, parked, resetClock } from "./agentTasks.parkedOwner.testkit";

setDefaultTimeout(60_000);
afterEach(resetClock);

const resumes = { codex_parked_resume: true, device_id: "dev" };
const recurring = { codex_profile: "work", schedule_type: "recurring", interval_ms: 3_600_000 };

/** A Codex profile run parked at its limit, claimed again and alive: its prompt is not queued yet. */
async function resumedFiring() {
  const p = await parked("codex", { mode: "off", conv: { codex_profile: "work" }, task: recurring });
  await claim(p.w, p.id, resumes);
  await p.w.t.mutation(api.agentTasks.renewLease, { api_token: TOKEN, task_id: p.id, daemon_id: "d1" });
  const generation = (await p.w.row(p.id)).firing_generation as number;
  return { ...p, generation };
}
const send = (p: any, generation: number) => p.w.t.mutation(api.pendingMessages.sendMessageToSession, { conversation_id: p.conv, content: "the trigger's prompt", origin: "scheduler", client_id: resumeClientId(String(p.id), THREAD, generation), api_token: TOKEN });
const deliver = (p: any, id: any) => p.w.t.mutation(api.pendingMessages.claimPendingMessageForDelivery, { message_id: id, conversation_id: p.conv, api_token: TOKEN, device_id: "dev", use: "paste" });
const fail = (p: any, error: string, run_session_uuid?: string) => p.w.t.mutation(api.agentTasks.failTaskRun, { api_token: TOKEN, task_id: p.id, daemon_id: "d1", error, run_session_uuid });
const pause = (p: any) => p.w.t.mutation(api.agentTasks.pauseTask, { api_token: TOKEN, task_id: p.id });
const resume = (p: any) => p.w.t.mutation(api.agentTasks.resumeTask, { api_token: TOKEN, task_id: p.id });
const due = (p: any) => p.w.t.run((ctx: any) => ctx.db.patch(p.id, { run_at: Date.now() - 1 }));
/** Everything a run's end could tell somebody: the messages to the session that set the trigger, and the person's notifications. */
const told = (p: any) => p.w.t.run(async (ctx: any) => ({
  owner: (await ctx.db.query("pending_messages").collect()).filter((m: any) => String(m.conversation_id) === String(p.owner)).length,
  bell: (await ctx.db.query("notifications").collect()).length,
}));
const SPEECH = ["The run's prompt could not be queued, so the run did not start", "The run's first turn did not start: its prompt was not delivered to the thread"];

describe("a resumed firing that is paused before its run was told anything", () => {
  test.each(SPEECH)("reports %s: the lease goes, nothing else changes, nobody is told, and resuming goes on in the same thread with a new prompt", async (reason) => {
    const p = await resumedFiring();
    const before = await p.w.row(p.id);
    const toldBefore = await told(p);
    expect(await pause(p)).toBe(true);
    expect(await send(p, p.generation)).toBeNull(); // the firing is over: its prompt goes nowhere
    expect(await fail(p, reason)).toBe(true);
    const row = await p.w.row(p.id);
    expect(row).toMatchObject({ status: "paused", parked_run_session_uuid: THREAD, retry_count: before.retry_count, last_run_summary: before.last_run_summary, last_run_failed: before.last_run_failed, run_count: before.run_count });
    expect(row.parked_run_at).toBe(before.parked_run_at);
    expect(row.lease_holder).toBeUndefined();
    expect(await told(p)).toEqual(toldBefore);
    expect(await fail(p, reason)).toBe(false); // once
    expect(await resume(p)).toBe(true);
    await due(p);
    expect(await claim(p.w, p.id, resumes)).toMatchObject({ parked_run_session_uuid: THREAD });
    expect((await p.w.row(p.id)).firing_generation).toBe(p.generation + 1);
    const prompt = await send(p, p.generation + 1);
    expect(prompt).not.toBeNull();
    expect(await deliver(p, prompt)).not.toBeNull();
    expect(await told(p)).toEqual(toldBefore);
  });

  test("with its prompt already queued when the pause comes: the prompt is withdrawn, the report changes nothing, and the next firing sends its own", async () => {
    const p = await resumedFiring();
    const before = await p.w.row(p.id);
    const toldBefore = await told(p);
    const message = await send(p, p.generation);
    expect(message).not.toBeNull();
    expect(await pause(p)).toBe(true);
    expect(await deliver(p, message)).toBeNull();
    expect((await p.w.row(message)).status).toBe("cancelled");
    expect(await fail(p, SPEECH[1]!)).toBe(true);
    expect(await p.w.row(p.id)).toMatchObject({ status: "paused", parked_run_session_uuid: THREAD, last_run_summary: before.last_run_summary });
    expect(await told(p)).toEqual(toldBefore);
    await resume(p);
    await due(p);
    expect(await claim(p.w, p.id, resumes)).toMatchObject({ parked_run_session_uuid: THREAD });
    const own = await send(p, p.generation + 1);
    expect(own).not.toBe(message);
    expect(await deliver(p, own)).not.toBeNull();
  });

  test("a failure that names its run, or a first launch that failed with no run parked, is recorded and told as any other", async () => {
    const named = await resumedFiring();
    await pause(named);
    await named.w.t.run((ctx: any) => ctx.db.patch(named.conv, { pending_api_error: false, pending_api_error_kind: undefined, pending_api_error_at: undefined }));
    expect(await fail(named, "Exceeded max runtime", THREAD)).toBe(true);
    expect(await named.w.row(named.id)).toMatchObject({ status: "paused", last_run_failed: true, last_run_summary: "Failed: Exceeded max runtime" });
    expect((await told(named)).owner).toBeGreaterThan(0);

    const first = await resumedFiring();
    await first.w.t.run((ctx: any) => ctx.db.patch(first.id, { parked_run_session_uuid: undefined, parked_run_at: undefined }));
    await pause(first);
    expect(await fail(first, "Failed to spawn tmux session")).toBe(true);
    expect(await first.w.row(first.id)).toMatchObject({ status: "paused", last_run_failed: true, last_run_summary: "Failed: Failed to spawn tmux session" });
    expect((await told(first)).owner).toBeGreaterThan(0);
  });
});
