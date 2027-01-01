// A trigger's Codex run under a profile that stopped at a usage limit goes on in its own thread. Its claim says so only to a
// daemon that takes the thread up, and carries the reason instead when the thread cannot be taken up, which the daemon
// fails the firing with: a run that did half its work is never started over on a new thread.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { pinsForViewer } from "./lib/agentTaskPins";
import { RESUME_TEXT } from "./pendingMessageWrites";
import { resumeClientId, resumedFiringOf } from "@codecast/shared/contracts/triggerAgent";
import { T0, TOKEN } from "./pinWorld.testkit";
import { applyReactivate, cancelTasksBoundToConversation, reactivateTasksCanceledOnKill, cancelTasksOriginatingFrom } from "./lib/agentTaskRows";
import { internal } from "./_generated/api";
import { enqueuePendingMessage } from "./pendingMessages";
import { THREAD, claim, limited, parked, recover, report, resetClock, sends, wentOn } from "./agentTasks.parkedOwner.testkit";

setDefaultTimeout(60_000);
afterEach(resetClock);

const resumes = { codex_parked_resume: true, device_id: "dev" };
const profileRun = (o: { conv?: Record<string, unknown>; task?: Record<string, unknown> } = {}) => parked("codex", { mode: "off", conv: { codex_profile: "work", ...o.conv }, task: { codex_profile: "work", ...o.task } });
const fail = (w: any, id: any, error: string, run_session_uuid?: string) => w.t.mutation(api.agentTasks.failTaskRun, { api_token: TOKEN, task_id: id, daemon_id: "d1", error, run_session_uuid });
const beat = (w: any, id: any) => w.t.mutation(api.agentTasks.renewLease, { api_token: TOKEN, task_id: id, daemon_id: "d1" });

describe("the claim of a Codex profile run parked at a usage limit", () => {
  test("names its thread and conversation to a daemon that takes it up, and leaves its limit banner alone", async () => {
    const { w, id, conv } = await profileRun();
    const claimed = await claim(w, id, resumes);
    expect(claimed).toMatchObject({ parked_run_session_uuid: THREAD, parked_run_conversation_id: String(conv) });
    expect(claimed.parked_run_refusal).toBeUndefined();
    expect(await w.row(id)).toMatchObject({ status: "running", parked_run_session_uuid: THREAD });
    expect(await w.row(id)).toHaveProperty("parked_run_at");
    expect(await w.row(conv)).toMatchObject({ pending_api_error: true }); // the run is continued, not replaced
  });

  test("starts over for a daemon that does not say it does, as before: the id is dropped and the replaced run released", async () => {
    const { w, id, conv } = await profileRun();
    const claimed = await claim(w, id, { device_id: "dev" });
    expect(claimed.parked_run_session_uuid).toBeUndefined();
    expect(claimed.parked_run_conversation_id).toBeUndefined();
    expect((await w.row(id)).parked_run_session_uuid).toBeUndefined();
    expect(await w.row(conv)).toMatchObject({ pending_api_error: false });
  });

  test("a Codex run with no profile is not handed its thread, whatever the daemon says", async () => {
    const { w, id } = await parked("codex", { mode: "off" });
    const claimed = await claim(w, id, resumes);
    expect(claimed.parked_run_session_uuid).toBeUndefined();
    expect(claimed.parked_run_conversation_id).toBeUndefined();
  });

  test.each([
    ["another profile (a person moved the stopped run)", { conv: { codex_profile: "other" } }, { }, "another Codex profile"],
    ["no profile at all", { conv: { codex_profile: undefined } }, {}, "another Codex profile"],
    ["another machine (the trigger is bound elsewhere now)", { conv: { owner_device_id: "elsewhere" } }, {}, "another machine"],
    ["a session the server does not have", {}, {}, "not on the server"],
  ] as const)("carries the reason and not a new run when the thread is on %s", async (_name, o, _x, reason) => {
    const { w, id, conv } = await profileRun(o as any);
    if (_name.startsWith("a session")) await w.t.run((ctx: any) => ctx.db.patch(conv, { session_id: "not-the-thread" }));
    const claimed = await claim(w, id, resumes);
    expect(claimed.parked_run_refusal).toContain(reason);
    expect(claimed.parked_run_refusal).toContain("nothing was started in its place");
    expect(claimed.parked_run_refusal).not.toMatch(/\b(work|other)\b/);
    expect(claimed.parked_run_session_uuid).toBe(THREAD); // the daemon fails the firing, and the retry finds the thread again
    expect(await w.row(id)).toMatchObject({ status: "running", parked_run_session_uuid: THREAD });
    expect(await w.row(conv)).toMatchObject({ pending_api_error: true }); // the thread is left as it stands
  });

  test("a person who is not the owner reads the true failure, and no profile's name in it", async () => {
    const { w, id } = await profileRun({ conv: { codex_profile: "other" } });
    const claimed = await claim(w, id, resumes);
    await fail(w, id, claimed.parked_run_refusal);
    const row = await w.row(id);
    expect(row.last_run_summary).toContain("nothing was started in its place");
    const seen = pinsForViewer(row, false).last_run_summary ?? "";
    expect(seen).toContain("nothing was started in its place"); // a refusal names no pin, so it is not hidden as one
    expect(JSON.stringify(pinsForViewer(row, false))).not.toMatch(/\b(work|other)\b/);
  });
});

describe("a parked Codex profile run that fails before a turn of its resume", () => {
  test("is retried on the same thread, each time, and never on a new one, until its retries are spent", async () => {
    const { w, id, conv } = await profileRun({ conv: { codex_profile: "other" }, task: { max_retries: 3 } });
    for (let attempt = 1; attempt <= 2; attempt++) {
      const claimed = await claim(w, id, resumes);
      expect(claimed).toMatchObject({ parked_run_session_uuid: THREAD, retry_count: attempt - 1 });
      expect(claimed.parked_run_refusal).toBeDefined();
      expect(await fail(w, id, claimed.parked_run_refusal)).toBe(true); // no thread named: the run has no new one
      expect(await w.row(id)).toMatchObject({ status: "scheduled", retry_count: attempt, parked_run_session_uuid: THREAD });
      await w.t.run((ctx: any) => ctx.db.patch(id, { run_at: Date.now() - 1 }));
    }
    const last = await claim(w, id, resumes);
    await fail(w, id, last.parked_run_refusal);
    const ended = await w.row(id);
    expect(ended).toMatchObject({ status: "failed", last_run_failed: true });
    expect(ended.last_run_summary).toContain("nothing was started in its place");
    expect(ended.parked_run_session_uuid).toBeUndefined();
    expect(await w.row(conv)).toMatchObject({ pending_api_error: true, session_id: THREAD });
  });

  test("a recurring trigger whose retries are spent starts its next slot new, and is not handed the thread again", async () => {
    const { w, id } = await profileRun({ conv: { codex_profile: "other" }, task: { max_retries: 1, schedule_type: "recurring", interval_ms: 3_600_000 } });
    const claimed = await claim(w, id, resumes);
    await fail(w, id, claimed.parked_run_refusal);
    const after = await w.row(id);
    expect(after).toMatchObject({ status: "scheduled", last_run_failed: true });
    expect(after.parked_run_session_uuid).toBeUndefined();
    await w.t.run((ctx: any) => ctx.db.patch(id, { run_at: Date.now() - 1 }));
    const next = await claim(w, id, resumes);
    expect(next.parked_run_session_uuid).toBeUndefined();
    expect(next.parked_run_refusal).toBeUndefined();
  });

  test("keeps its parked thread through the daemon's beats for the whole firing, also once a turn of the resume started", async () => {
    const p = await profileRun();
    await claim(p.w, p.id, resumes);
    expect(await beat(p.w, p.id)).toBe(true);
    expect(await p.w.row(p.id)).toMatchObject({ parked_run_session_uuid: THREAD });
    expect(await fail(p.w, p.id, "The run's first turn did not start")).toBe(true);
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", retry_count: 1, parked_run_session_uuid: THREAD });
    const again = await claim(p.w, p.id, resumes);
    expect(again.parked_run_session_uuid).toBe(THREAD);
    await wentOn(p, "working", Date.now() + 5000); // the frame landed and its turn goes
    expect(await beat(p.w, p.id)).toBe(true);
    expect(await p.w.row(p.id)).toMatchObject({ status: "running", parked_run_session_uuid: THREAD });
  });

  test("its end takes the thread: a report that completes the firing", async () => {
    const p = await profileRun();
    await claim(p.w, p.id, resumes);
    await beat(p.w, p.id);
    await wentOn(p, "stopped", Date.now() + 5000); // the turn ran and cleared the banner
    await p.w.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: p.id, daemon_id: "d1", run_session_uuid: THREAD, summary: "done" });
    const done = await p.w.row(p.id);
    expect(done.status).toBe("completed");
    expect(done.parked_run_session_uuid).toBeUndefined();
  });
  test("a Claude run's beat still takes its parked id at once", async () => {
    const { w, id } = await parked("claude", { mode: "off" });
    await claim(w, id);
    await beat(w, id);
    expect((await w.row(id)).parked_run_session_uuid).toBeUndefined();
  });

  test("names its thread once a turn of the resume was seen, which is the run's own end and not a launch that failed", async () => {
    const p = await profileRun();
    await claim(p.w, p.id, resumes);
    await wentOn(p, "working", Date.now() + 5000);
    await fail(p.w, p.id, "boom", THREAD);
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", last_run_session_uuid: THREAD });
    expect((await p.w.row(p.id)).parked_run_session_uuid).toBeUndefined();
  });

  test("meets the limit again in the resumed thread: parked again with the same thread, and no retry spent", async () => {
    const p = await profileRun();
    await claim(p.w, p.id, resumes);
    await fail(p.w, p.id, "You've hit your usage limit", THREAD); // its conversation still stands at the limit
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", retry_count: 0, parked_run_session_uuid: THREAD });
    expect(await claim(p.w, p.id, resumes)).toMatchObject({ parked_run_session_uuid: THREAD, parked_run_conversation_id: String(p.conv) });
  });

  test("a firing handed back by a stopping daemon keeps the thread for the next claim", async () => {
    const p = await profileRun();
    const claimed = await claim(p.w, p.id, resumes);
    expect(await p.w.t.mutation(api.agentTasks.handBackFirings, { api_token: TOKEN, daemon_id: "d1", firings: [{ task_id: p.id, claimed_at: claimed.firing_claimed_at }] })).toBe(1);
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD });
    expect(await claim(p.w, p.id, resumes)).toMatchObject({ parked_run_session_uuid: THREAD });
  });
});

describe("a parked Codex profile run whose daemon is lost for good after its frame landed", () => {
  /** The frame (buildTriggerFrame's plain text, isTriggerFrameOf knows it as this trigger's own) is in the thread and the turn goes (or went), the banner is gone. */
  const lost = async (o: { status: "working" | "stopped"; heartbeatAgoMs?: number; task?: Record<string, unknown> }) => {
    const p = await parked("codex", { mode: "off", conv: { codex_profile: "work" }, task: { codex_profile: "work", ...o.task } });
    await claim(p.w, p.id, resumes);
    await beat(p.w, p.id);
    await wentOn(p, o.status, Date.now() - 1000, "ownPlain");
    if (o.heartbeatAgoMs) await p.w.t.run(async (ctx: any) => { for (const m of await ctx.db.query("managed_sessions").collect()) await ctx.db.patch(m._id, { last_heartbeat: Date.now() - o.heartbeatAgoMs! }); });
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { lease_expires_at: Date.now() - 1 }));
    await p.w.t.mutation(internal.agentTasks.reclaimStaleTasks, {});
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { run_at: Date.now() - 1 }));
    return p;
  };

  test("keeps its thread for the next firing, and a live turn gets no second frame: the claim waits", async () => {
    const p = await lost({ status: "working" });
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD });
    expect(await claim(p.w, p.id, { ...resumes, daemon_id: "d2" })).toBeNull();
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD, last_run_failed: false });
    expect(await p.w.row(p.id).then((r: any) => r.last_run_summary)).toContain("works again");
  });

  test("a turn that has ended is taken up again in the same thread", async () => {
    const p = await lost({ status: "stopped" });
    expect(await claim(p.w, p.id, { ...resumes, daemon_id: "d2" })).toMatchObject({ parked_run_session_uuid: THREAD, parked_run_conversation_id: String(p.conv) });
  });

  test("a status its daemon no longer beats for is not a live turn", async () => {
    const p = await lost({ status: "working", heartbeatAgoMs: 60 * 60_000 });
    expect(await claim(p.w, p.id, { ...resumes, daemon_id: "d2" })).toMatchObject({ parked_run_session_uuid: THREAD });
  });
});

describe("the owner's edit of a parked Codex profile run", () => {
  const edit = (w: any, id: any, fields: Record<string, unknown>) => w.t.mutation(api.agentTasks.updateTask, { api_token: TOKEN, task_id: id, ...fields });

  test("a new model drops the park and releases the run, which starts new at its next claim", async () => {
    const { w, id, conv } = await profileRun();
    await edit(w, id, { model: "gpt-5.5-codex" });
    expect((await w.row(id)).parked_run_session_uuid).toBeUndefined();
    expect(await w.row(conv)).toMatchObject({ pending_api_error: false });
    const claimed = await claim(w, id, resumes);
    expect(claimed.parked_run_session_uuid).toBeUndefined();
    expect(claimed.parked_run_refusal).toBeUndefined();
  });

  test("a trigger without a model keeps the thread's model: an edit of something else leaves the park", async () => {
    const { w, id } = await profileRun();
    await edit(w, id, { title: "renamed" });
    expect((await w.row(id)).parked_run_session_uuid).toBe(THREAD);
  });

  test("a model edit leaves the park of a run that is not a Codex profile run, as before", async () => {
    const { w, id } = await parked("claude", { mode: "off" });
    await edit(w, id, { model: "claude-opus-5-5" });
    expect((await w.row(id)).parked_run_session_uuid).toBe(THREAD);
  });

  test("another profile drops the park too", async () => {
    const { w, id } = await profileRun();
    await edit(w, id, { codex_profile: "other" });
    expect((await w.row(id)).parked_run_session_uuid).toBeUndefined();
  });
});

describe("account recovery and the parked Codex profile run", () => {
  test("leaves the run to its trigger: no continue is queued beside the resume", async () => {
    const { w, id } = await profileRun({ task: {} });
    await w.t.run((ctx: any) => ctx.db.patch(w.ids.user, {})).catch(() => {});
    await recover(w);
    expect(await sends(w)).toEqual([]);
    expect(await claim(w, id, resumes)).toMatchObject({ parked_run_session_uuid: THREAD });
  });
});

describe("a stop ends the firing of a Codex profile run, and takes its park", () => {
  const recurring = { codex_profile: "work", schedule_type: "recurring", interval_ms: 3_600_000 };
  /** Claimed, alive (the beat leaves the thread on the row), and its turn stopped. */
  const midRun = async () => {
    const p = await parked("codex", { mode: "off", conv: { codex_profile: "work" }, task: recurring });
    await claim(p.w, p.id, resumes);
    await beat(p.w, p.id);
    expect((await p.w.row(p.id)).parked_run_session_uuid).toBe(THREAD);
    await wentOn(p, "stopped", Date.now() + 5000, "ownPlain");
    return p;
  };
  const due = (p: any) => p.w.t.run((ctx: any) => ctx.db.patch(p.id, { run_at: Date.now() - 1 }));
  const parkOf = async (p: any) => { const r = await p.w.row(p.id); return [r.parked_run_session_uuid, r.parked_run_at]; };

  test("a cancel in the middle of the run, then reactivate: the next firing starts new and is sent no frame into the stopped thread", async () => {
    const p = await midRun();
    await p.w.t.mutation(api.agentTasks.cancelTask, { api_token: TOKEN, task_id: p.id });
    expect(await parkOf(p)).toEqual([undefined, undefined]);
    await p.w.t.run(async (ctx: any) => applyReactivate(ctx, await ctx.db.get(p.id)));
    await due(p);
    const claimed = await claim(p.w, p.id, resumes);
    expect(claimed).not.toBeNull();
    expect(claimed.parked_run_session_uuid).toBeUndefined();
    expect(claimed.parked_run_refusal).toBeUndefined();
  });

  test("the same with Run now in place of reactivate", async () => {
    const p = await midRun();
    await p.w.t.mutation(api.agentTasks.cancelTask, { api_token: TOKEN, task_id: p.id });
    expect(await p.w.t.mutation(api.agentTasks.runTaskNow, { api_token: TOKEN, task_id: p.id })).toBe(true);
    const claimed = await claim(p.w, p.id, resumes);
    expect(claimed).not.toBeNull();
    expect(claimed.parked_run_session_uuid).toBeUndefined();
  });

  test("the stopped run is one the trigger let go: its late report and an older switch's continue reach neither it nor the new run", async () => {
    const p = await midRun();
    const command = await p.w.t.run((ctx: any) => ctx.db.insert("daemon_commands", { user_id: p.w.ids.user, command: "switch_account", args: JSON.stringify({ conversation_ids: [String(p.conv)], continue_blocked: true }), created_at: Date.now() - 11 * 60_000, executed_at: Date.now() - 11 * 60_000 }));
    const lateContinue = () => p.w.t.mutation(api.pendingMessages.sendMessageToSession, { conversation_id: p.conv, content: RESUME_TEXT, client_id: `acct-switch-${command}-${p.conv}`, api_token: TOKEN });
    await p.w.t.mutation(api.agentTasks.cancelTask, { api_token: TOKEN, task_id: p.id });
    expect((await p.w.row(p.id)).let_go_runs).toMatchObject([{ uuid: THREAD, replaced: true }]);
    expect(await lateContinue()).toBeNull();
    await p.w.t.run(async (ctx: any) => applyReactivate(ctx, await ctx.db.get(p.id)));
    await due(p);
    expect(await claim(p.w, p.id, resumes)).not.toBeNull();
    const before = await p.w.row(p.id);
    expect(await report(p.w, p.id, "the stopped run's")).toBe(false);
    expect(await p.w.row(p.id)).toEqual(before);
    expect(await lateContinue()).toBeNull();
  });

  const startAgain = [["reactivate", (p: any) => p.w.t.run(async (ctx: any) => applyReactivate(ctx, await ctx.db.get(p.id)))], ["Run now", (p: any) => p.w.t.mutation(api.agentTasks.runTaskNow, { api_token: TOKEN, task_id: p.id })]] as const;
  test.each(startAgain)("a cancel while the run waits at its limit keeps the park, and %s takes up the same thread", async (_name, start) => {
    const p = await parked("codex", { mode: "off", conv: { codex_profile: "work" }, task: recurring });
    const park = await parkOf(p);
    await p.w.t.mutation(api.agentTasks.cancelTask, { api_token: TOKEN, task_id: p.id });
    expect(await parkOf(p)).toEqual(park);
    expect((await p.w.row(p.id)).let_go_runs).toBeUndefined();
    await start(p);
    await due(p);
    expect(await claim(p.w, p.id, resumes)).toMatchObject({ parked_run_session_uuid: THREAD });
  });

  describe.each(["claude", "codex", "profile"])("%s: a trigger stopped while its run waits at the limit, and started again", (kind) => {
    const waits = (mode: string) => kind === "profile" ? parked("codex", { mode, conv: { codex_profile: "work" }, task: recurring }) : parked(kind as any, { mode, task: { ...recurring, codex_profile: undefined } });
    const continueOf = (p: any, fields: Record<string, unknown> = {}) => p.w.t.run(async (ctx: any) => {
      const id = await enqueuePendingMessage(ctx, await ctx.db.get(p.conv), p.w.ids.user, { content: RESUME_TEXT, client_id: `continue-blocked-${p.conv}` });
      await ctx.db.patch(id, fields);
      return id;
    });
    const open = async (p: any) => (await sends(p.w)).filter((m: any) => m.status === "pending" || m.status === "injected");

    test.each(startAgain)("%s: recovery's continue never runs beside the new firing, queued before the stop or after it", async (_name, start) => {
      for (const queued of ["before", "after"]) {
        const p = await waits("resume");
        if (queued === "before") await continueOf(p);
        await p.w.t.mutation(api.agentTasks.cancelTask, { api_token: TOKEN, task_id: p.id });
        if (queued === "after") await recover(p.w);
        await start(p);
        await due(p);
        expect(await claim(p.w, p.id, resumes)).not.toBeNull();
        await recover(p.w);
        expect(await open(p)).toEqual([]);
      }
    });

    test.each(startAgain)("%s: waits for a continue a machine picked up right before the stop", async (_name, start) => {
      const p = await waits("off");
      const id = await continueOf(p, { claimed_at: Date.now() - 1000, retry_count: 1 });
      await p.w.t.mutation(api.agentTasks.cancelTask, { api_token: TOKEN, task_id: p.id });
      await start(p);
      await due(p);
      expect(await claim(p.w, p.id, resumes)).toBeNull();
      expect((await p.w.row(id)).status).toBe("pending");
    });
  });

  describe("the prompt a firing queued for its parked thread", () => {
    const idOf = (p: any, generation: number) => resumeClientId(String(p.id), THREAD, generation);
    const send = (p: any, generation: number) => p.w.t.mutation(api.pendingMessages.sendMessageToSession, { conversation_id: p.conv, content: "the trigger's prompt", origin: "scheduler", client_id: idOf(p, generation), api_token: TOKEN });
    const deliver = (p: any, id: any, use: "scan" | "paste" = "paste") => p.w.t.mutation(api.pendingMessages.claimPendingMessageForDelivery, { message_id: id, conversation_id: p.conv, api_token: TOKEN, device_id: "dev", use });
    /** Claimed and alive, its prompt queued and not delivered yet. */
    const queued = async () => {
      const p = await parked("codex", { mode: "off", conv: { codex_profile: "work" }, task: recurring });
      await claim(p.w, p.id, resumes);
      await beat(p.w, p.id);
      const generation = (await p.w.row(p.id)).firing_generation as number;
      const message = await send(p, generation);
      expect(message).not.toBeNull();
      return { ...p, generation, message };
    };
    const statusOf = async (p: any, id: any) => (await p.w.row(id)).status;
    const cancel = (p: any) => p.w.t.mutation(api.agentTasks.cancelTask, { api_token: TOKEN, task_id: p.id });

    test("its id names the trigger and the firing, and no other id does", () => {
      expect(resumedFiringOf(resumeClientId("task1", THREAD, 7))).toEqual({ taskId: "task1", generation: 7 });
      for (const other of [undefined, null, "", "run-prompt:task1:thread", "web-typed-1", `continue-blocked-${THREAD}`]) expect(resumedFiringOf(other)).toBeNull();
    });

    test("is delivered while its firing runs, and a repeat finds the same message", async () => {
      const p = await queued();
      expect(await send(p, p.generation)).toBe(p.message);
      expect(await deliver(p, p.message, "scan")).not.toBeNull();
      expect(await deliver(p, p.message)).not.toBeNull();
      expect(await statusOf(p, p.message)).toBe("pending");
    });

    test.each(startAgain)("a cancel before its delivery withdraws it: %s starts a new run, and neither the message nor a late send reaches the old thread", async (_name, start) => {
      const p = await queued();
      await cancel(p);
      expect(await statusOf(p, p.message)).toBe("cancelled");
      expect(await deliver(p, p.message)).toBeNull();
      expect(await send(p, p.generation)).toBeNull(); // the daemon asks again, or a restarted one does
      await start(p);
      await due(p);
      const next = await claim(p.w, p.id, resumes);
      expect(next.parked_run_session_uuid).toBeUndefined();
      expect((await p.w.row(p.id)).firing_generation).toBe(p.generation + 1);
      expect(await send(p, p.generation)).toBeNull();
      expect((await p.w.t.run((ctx: any) => ctx.db.query("pending_messages").collect())).filter((m: any) => String(m.conversation_id) === String(p.conv) && m.status !== "cancelled")).toEqual([]);
    });

    // Ways a firing ends that do not look for the message: it is refused where it is delivered.
    test.each([
      ["a pause", (p: any) => p.w.t.mutation(api.agentTasks.pauseTask, { api_token: TOKEN, task_id: p.id })],
      ["a kill of the session the trigger is bound to", async (p: any) => { await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { originating_conversation_id: p.owner })); await p.w.t.run((ctx: any) => cancelTasksBoundToConversation(ctx, p.w.ids.user, p.owner)); }],
      ["a failure that could not take it back", (p: any) => fail(p.w, p.id, "The run's first turn did not start")],
      ["a deleted trigger", (p: any) => p.w.t.run((ctx: any) => ctx.db.delete(p.id))],
    ] as const)("%s before its delivery: the claim for delivery cancels it", async (_name, end) => {
      const p = await queued();
      await end(p);
      expect(await deliver(p, p.message, "scan")).toBeNull();
      expect(await statusOf(p, p.message)).toBe("cancelled");
      expect(await send(p, p.generation)).toBeNull();
    });

    test("a retry of the firing sends its own prompt into the thread, and the earlier one never lands beside it", async () => {
      const p = await queued();
      await fail(p.w, p.id, "The run's first turn did not start");
      await due(p);
      expect(await claim(p.w, p.id, resumes)).toMatchObject({ parked_run_session_uuid: THREAD });
      const own = await send(p, p.generation + 1);
      expect(own).not.toBe(p.message);
      expect(await deliver(p, p.message)).toBeNull();
      expect(await deliver(p, own)).not.toBeNull();
    });
  });

  test("a cancel in the middle of a run that met its limit again leaves recovery nothing to continue beside the next firing", async () => {
    const p = await parked("claude", { mode: "resume", task: { ...recurring, codex_profile: undefined } });
    await claim(p.w, p.id);
    await beat(p.w, p.id);
    await p.w.t.run((ctx: any) => ctx.db.patch(p.conv, { ...limited, pending_api_error_at: Date.now() - 60_000 }));
    await p.w.t.mutation(api.agentTasks.cancelTask, { api_token: TOKEN, task_id: p.id });
    await recover(p.w);
    expect(await sends(p.w)).toEqual([]);
    expect(await p.w.row(p.conv)).toMatchObject({ pending_api_error: false });
  });

  test("a failure reported after the stop does not bring the park or the firing back", async () => {
    const p = await midRun();
    await p.w.t.run((ctx: any) => ctx.db.patch(p.conv, { pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: Date.now() }));
    await p.w.t.mutation(api.agentTasks.cancelTask, { api_token: TOKEN, task_id: p.id });
    expect(await fail(p.w, p.id, "You've hit your usage limit", THREAD)).toBe(false);
    expect(await p.w.row(p.id)).toMatchObject({ status: "completed" });
    expect(await parkOf(p)).toEqual([undefined, undefined]);
  });

  describe("the kill of the session a trigger is bound to, and its undo", () => {
    const bound = (p: any) => p.w.t.run((ctx: any) => ctx.db.patch(p.id, { originating_conversation_id: p.owner }));
    const kill = (p: any) => p.w.t.run((ctx: any) => cancelTasksBoundToConversation(ctx, p.w.ids.user, p.owner));
    const undo = (p: any) => p.w.t.run((ctx: any) => reactivateTasksCanceledOnKill(ctx, p.w.ids.user, p.owner));

    test("a run in the middle of its firing loses the park at the kill, and the undo starts it new", async () => {
      const p = await midRun();
      await bound(p);
      expect(await kill(p)).toBe(1);
      expect(await p.w.row(p.id)).toMatchObject({ status: "completed", canceled_on_kill_from: "running" });
      expect(await parkOf(p)).toEqual([undefined, undefined]);
      expect(await undo(p)).toBe(1);
      await due(p);
      expect((await claim(p.w, p.id, resumes)).parked_run_session_uuid).toBeUndefined();
    });

    test("a run that waits at its limit keeps the park through the kill, because the undo reverses exactly that kill", async () => {
      const p = await parked("codex", { mode: "off", conv: { codex_profile: "work" }, task: recurring });
      await bound(p);
      expect(await kill(p)).toBe(1);
      expect(await p.w.row(p.id)).toMatchObject({ status: "completed", canceled_on_kill_from: "scheduled", parked_run_session_uuid: THREAD });
      expect((await p.w.row(p.id)).let_go_runs).toBeUndefined();
      expect(await undo(p)).toBe(1);
      await due(p);
      expect(await claim(p.w, p.id, resumes)).toMatchObject({ parked_run_session_uuid: THREAD });
    });

    test("a retired seat's routines are cancelled with the park taken", async () => {
      const p = await parked("codex", { mode: "off", conv: { codex_profile: "work" }, task: recurring });
      await bound(p);
      await p.w.t.run((ctx: any) => cancelTasksOriginatingFrom(ctx, p.owner));
      expect(await p.w.row(p.id)).toMatchObject({ status: "cancelled" });
      expect(await parkOf(p)).toEqual([undefined, undefined]);
    });
  });

  test("a pause in the middle of the run is no end: the thread stays, and the next firing looks at it before it sends anything", async () => {
    const p = await midRun();
    await p.w.t.mutation(api.agentTasks.pauseTask, { api_token: TOKEN, task_id: p.id });
    expect(await p.w.row(p.id)).toMatchObject({ status: "paused", parked_run_session_uuid: THREAD });
    await p.w.t.mutation(api.agentTasks.resumeTask, { api_token: TOKEN, task_id: p.id });
    await due(p);
    expect(await claim(p.w, p.id, resumes)).toMatchObject({ parked_run_session_uuid: THREAD, parked_run_conversation_id: String(p.conv) });
  });
});
