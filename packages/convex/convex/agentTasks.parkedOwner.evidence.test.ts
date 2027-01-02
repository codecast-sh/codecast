// What counts as proof that a parked run went on, and the ways two drivers could still meet (agentTasks.parkedOwner.test.ts has the
// look itself).

import { afterEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { listBlockedConversations } from "./lib/recoveryParks";
import { RESUME_TEXT } from "./pendingMessageWrites";
import { MESSAGE_WAIT_MAX_MS } from "./lib/roleRouteUp";
import { enqueuePendingMessage } from "./pendingMessages";
import { H, T0, TOKEN } from "./pinWorld.testkit";
import { resetClock, THREAD, limited, claim, waiting, parked, running, wentOn, limitAgain, person, kinds, type Parked } from "./agentTasks.parkedOwner.testkit";

setDefaultTimeout(60_000);
afterEach(resetClock);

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
    await wentOn(p, "idle", T0 - 20 * 60_000); // a message from before the block it parked for
    expect(await claim(p.w, p.id)).not.toBeNull();
  });

  test("... but an agent that works is waited for whatever the times on the messages say, before any message is read", async () => {
    const p = await parked(kind);
    await wentOn(p, "working", T0 - 20 * 60_000);
    expect(await claim(p.w, p.id)).toBeNull();
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", run_count: 0 });
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { parked_run_at: undefined })); // a row parked before the mark existed
    expect(await claim(p.w, p.id)).toBeNull();
  });

  test("a row parked before the block time was kept has no evidence, and its trigger takes the run", async () => {
    const p = await parked(kind);
    await wentOn(p, "idle");
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { parked_run_at: undefined }));
    expect(await claim(p.w, p.id)).not.toBeNull();
  });

  test("the block time is written at the park and goes with the firing", async () => {
    const p = await parked(kind, { mode: "off" });
    expect((await p.w.row(p.id)).parked_run_at).toBe(limited.pending_api_error_at);
    await claim(p.w, p.id);
    expect((await p.w.row(p.id)).parked_run_at).toBe(limited.pending_api_error_at); // also for a run the claim replaced: it names the run this firing replaced (triggerOwnsRun)
    await p.w.t.mutation(api.agentTasks.renewLease, { api_token: TOKEN, task_id: p.id, daemon_id: "d1" });
    expect((await p.w.row(p.id)).parked_run_at).toBe(limited.pending_api_error_at); // and a resumed one's stays while it runs
    await p.w.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: p.id, daemon_id: "d1", summary: "ok" });
    expect((await p.w.row(p.id)).parked_run_at).toBeUndefined();
    const ended = await parked(kind);
    await wentOn(ended, "stopped", Date.now() - 4 * 60_000);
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
    await wentOn(p, "stopped", Date.now() - 4 * 60_000);
    await block(p);
    expect(await claim(p.w, p.id)).not.toBeNull();
    expect(await p.w.row(p.id)).toMatchObject({ status: "running", run_count: 0 });
  });

  test("past the cap too", async () => {
    const p = await parked(kind, { task: { max_runtime_ms: 5 * 60_000 } });
    await wentOn(p, "idle", Date.now() - 6 * 60_000);
    await block(p);
    expect(await claim(p.w, p.id)).not.toBeNull();
  });
});

describe("a run recovery owns is not held during the trigger's next slot", () => {
  test("it ended, hit a limit again, and then the trigger claimed its next slot", async () => {
    const p = await parked("claude", { task: { schedule_type: "recurring", interval_ms: H } });
    await wentOn(p, "stopped", Date.now() - 4 * 60_000);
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
  /** The trigger's own resume frame lands in the run's conversation: a user message, the machine's time on it. */
  const frame = async (p: Pick<Parked, "w" | "conv" | "id">, status = "stopped", at = Date.now() - 1000) => { await wentOn(p, status as any, at, "own"); };
  const lapse = async (p: Pick<Parked, "w" | "id">) => { await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { lease_expires_at: Date.now() - 1 })); await p.w.t.mutation(internal.agentTasks.reclaimStaleTasks, {}); };
  const again = async (p: Pick<Parked, "w" | "id">) => { await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { run_at: Date.now() - 1 })); return claim(p.w, p.id, { daemon_id: "d2" }); };

  for (const [name, task] of [["one-off", {}], ["repeating", { schedule_type: "recurring", interval_ms: H }]] as const) {
    test(`${name}: the frame syncs, the daemon dies before the first beat, and the next claim takes the run`, async () => {
      const p = await parked("claude", { mode: "off", task });
      expect(await claim(p.w, p.id)).not.toBeNull();
      await frame(p);
      await lapse(p);
      expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD });
      expect((await p.w.row(p.id)).parked_run_at).toBe(limited.pending_api_error_at); // the block's time, which nothing moves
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
    await wentOn(p, "stopped", Date.now() + 3000, "other", 4 * 60_000); // its next row reached the server four minutes ago, and it stopped after it
    expect(await again(p)).toBeNull();
    expect(await p.w.row(p.id)).toMatchObject({ status: "completed", run_count: 1 });
  });
});

describe.each(kinds)("%s: a message already handed to the agent is not one that has not landed", (kind) => {
  // `clientId`: recovery's own by default (a person's continue has none of recovery's ids).
  const typed = (p: Pick<Parked, "w" | "conv">, o: { content?: string; ageMs?: number; verifiedAgoMs?: number; claimedAgoMs?: number; status?: string; clientId?: string; human?: boolean } = {}) => p.w.t.run(async (ctx: any) => {
    const id = await enqueuePendingMessage(ctx, await ctx.db.get(p.conv), p.w.ids.user, { content: o.content ?? RESUME_TEXT, client_id: o.clientId ?? `continue-blocked-${p.conv}`, ...(o.human ? { human: true } : {}) });
    await ctx.db.patch(id, { status: o.status ?? "injected", created_at: Date.now() - (o.ageMs ?? 0), ...(o.claimedAgoMs !== undefined ? { claimed_at: Date.now() - o.claimedAgoMs } : {}), ...(o.verifiedAgoMs !== undefined ? { paste_verified_at: Date.now() - o.verifiedAgoMs } : {}) });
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
    expect((await p.w.row(p.id)).last_run_summary).toContain("works again");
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

  test("a young row a daemon took moments ago holds the claim, injected or still pending, and ends by itself", async () => {
    for (const status of ["injected", "pending"]) {
      const p = await parked(kind, { mode: "off" });
      const id = await typed(p, { status, ageMs: 2 * 60_000, claimedAgoMs: 1000 });
      expect(await claim(p.w, p.id)).toBeNull();
      expect((await p.w.row(id)).status).toBe(status); // left alone
      await p.w.t.run((ctx: any) => ctx.db.patch(id, { claimed_at: Date.now() - 6 * 60_000 })); // the claim went stale
      expect(await claim(p.w, p.id)).not.toBeNull();
      expect((await p.w.row(id)).status).toBe("cancelled");
    }
  });

  test("a row that was handed back and not claimed since is not on its way: taken, and only codecast's own continue is cancelled", async () => {
    for (const handedBack of [{ delivery_disposition_reason: "terminal is not scriptable", claimed_at: undefined }, { retry_count: 2, claimed_at: undefined }]) {
      for (const status of ["pending", "injected"]) {
        const p = await parked(kind, { mode: "off" });
        const ageMs = 3 * 60_000; // past the ack grace, and every hand-back clears the claim
        const own = await typed(p, { status, ageMs, claimedAgoMs: 1000 });
        const byHand = await typed(p, { status, ageMs, claimedAgoMs: 1000, clientId: "web-typed-1" });
        await p.w.t.run(async (ctx: any) => { for (const id of [own, byHand]) await ctx.db.patch(id, handedBack); });
        expect(await claim(p.w, p.id)).not.toBeNull();
        expect((await p.w.row(own)).status).toBe("cancelled");
        expect((await p.w.row(byHand)).status).toBe(status); // a person's own is untouched
      }
    }
  });

  const again: [string, { status: string; ageMs?: number }, Record<string, unknown>][] = [
    ["retried", { status: "pending" }, { retry_count: 1 }],
    ["held back before", { status: "pending" }, { delivery_disposition_reason: "terminal is not scriptable" }],
    ["an hour old", { status: "pending", ageMs: 60 * 60_000 }, {}],
    ["pasted again after a retry", { status: "injected", ageMs: 60 * 60_000 }, { retry_count: 1 }],
  ];
  test.each(again)("a row a daemon claimed right before the look holds the claim though it is %s, and is not cancelled", async (_what, row, fields) => {
    const p = await parked(kind, { mode: "off" });
    const id = await typed(p, { ...row, claimedAgoMs: 1000 });
    await p.w.t.run((ctx: any) => ctx.db.patch(id, fields));
    expect(await claim(p.w, p.id)).toBeNull();
    expect((await p.w.row(id)).status).toBe(row.status);
    await p.w.t.run((ctx: any) => ctx.db.patch(id, { status: "pending", claimed_at: undefined })); // handed back
    expect(await claim(p.w, p.id)).not.toBeNull();
    expect((await p.w.row(id)).status).toBe("cancelled");
  });

  test("a row claimed again and again holds the trigger for MESSAGE_WAIT_MAX_MS in a row, and a later park waits anew", async () => {
    const p = await parked(kind, { mode: "off" });
    const id = await typed(p, { status: "pending", claimedAgoMs: 1000 });
    const look = async () => {
      await p.w.t.run(async (ctx: any) => { await ctx.db.patch(id, { retry_count: 3, claimed_at: Date.now() - 1000 }); await ctx.db.patch(p.id, { run_at: Date.now() - 1 }); });
      return claim(p.w, p.id);
    };
    const from = Date.now();
    for (let ms = 0; ms < MESSAGE_WAIT_MAX_MS; ms += 5 * 60_000) { setSystemTime(new Date(from + ms)); expect(await look()).toBeNull(); }
    setSystemTime(new Date(from + MESSAGE_WAIT_MAX_MS));
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { last_run_summary: "Parked at a usage limit; resumes later" })); // what a new park writes
    expect(await look()).toBeNull();
    setSystemTime(new Date(from + 2 * MESSAGE_WAIT_MAX_MS));
    expect(await look()).not.toBeNull();
    expect((await p.w.row(id)).status).toBe("cancelled");
  });

  test("a person's own continue is never cancelled, with or without a recovery id on it", async () => {
    const p = await parked(kind, { mode: "off" });
    const typedByHand = await typed(p, { status: "pending", clientId: "web-typed-1" });
    const human = await typed(p, { status: "pending", human: true });
    expect(await claim(p.w, p.id)).not.toBeNull();
    expect((await p.w.row(typedByHand)).status).toBe("pending");
    expect((await p.w.row(human)).status).toBe("pending");
  });

  test("a paste verified moments ago holds the claim however old the row is", async () => {
    const p = await parked(kind, { mode: "off" });
    await typed(p, { ageMs: 60 * 60_000, verifiedAgoMs: 10_000 });
    expect(await claim(p.w, p.id)).toBeNull();
  });
});

describe.each(kinds)("%s: an old stop is not the end of a run that went on", (kind) => {
  const stampStop = (p: Pick<Parked, "w">, at: number, writeAt?: number) => p.w.t.run(async (ctx: any) => { const m = await ctx.db.query("managed_sessions").first(); await ctx.db.patch(m._id, { agent_status: "stopped", agent_status_updated_at: at, agent_status_write_at: writeAt }); });

  const later = (ms: number) => setSystemTime(new Date(Date.now() + ms));

  test("a stop older than the message that went on says nothing, and none ends the firing before the message is LOOK_AGAIN_MS old", async () => {
    const p = await parked(kind, { mode: "off" });
    await wentOn(p, "working", Date.now() - 1000);
    await stampStop(p, Date.now() - 60_000); // the old process's stop, not yet overwritten by the restarted session's status
    expect(await claim(p.w, p.id)).toBeNull();
    expect((await p.w.row(p.id)).status).toBe("scheduled");
    await stampStop(p, Date.now()); // a real stop, but the row reached the server seconds ago: the session may be restarting
    expect(await claim(p.w, p.id)).toBeNull();
    expect((await p.w.row(p.id)).status).toBe("scheduled");
    later(4 * 60_000);
    expect(await claim(p.w, p.id)).toBeNull();
    expect(await p.w.row(p.id)).toMatchObject({ status: "completed", run_count: 1 });
  });

  test("a stop the daemon wrote again keeps its status's time and moves its write time: the newer of the two counts", async () => {
    const p = await parked(kind, { mode: "off" });
    await wentOn(p, "working", Date.now() - 1000);
    later(4 * 60_000);
    await stampStop(p, Date.now() - 5 * 60_000, Date.now());
    expect(await claim(p.w, p.id)).toBeNull();
    expect((await p.w.row(p.id)).status).toBe("completed");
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

describe("a continue a switch owes that waits in the machine's room queue", () => {
  const room = JSON.stringify({ switched: "spare", killed: 0, held: 0, continued: 0, queued: 1, finished: 0, already: 0, admission: "room" });
  const switchOf = (p: Pick<Parked, "w" | "conv">, o: { madeAgoMs?: number; at?: number } = {}) => p.w.t.run((ctx: any) => ctx.db.insert("daemon_commands", {
    user_id: p.w.ids.user, command: "switch_account", args: JSON.stringify({ conversation_ids: [String(p.conv)], continue_blocked: true, cause: "x" }),
    created_at: o.at ?? Date.now() - (o.madeAgoMs ?? 11 * 60_000), executed_at: Date.now() - 10 * 60_000, result: JSON.stringify({ continues: [String(p.conv)], ...JSON.parse(room) }), target_device_id: "dev",
  }));
  // The machine's own send, as the daemon makes it when the queue reaches the session.
  const send = (p: Pick<Parked, "w" | "conv">, clientId: string) => p.w.t.mutation(api.pendingMessages.sendMessageToSession, { conversation_id: p.conv, content: RESUME_TEXT, client_id: clientId, api_token: TOKEN });
  const switchId = (p: Pick<Parked, "conv">, command: any) => `acct-switch-${command}-${p.conv}`;

  test("the trigger takes the run, and the switch's late continue is refused where it arrives, before and after the first beat", async () => {
    const p = await parked("claude", { conv: { cc_account: "fleet", cc_account_auto: true } });
    const command = await switchOf(p);
    expect(await claim(p.w, p.id)).not.toBeNull();
    expect(await send(p, switchId(p, command))).toBeNull();
    await p.w.t.mutation(api.agentTasks.renewLease, { api_token: TOKEN, task_id: p.id, daemon_id: "d1" });
    expect(await send(p, switchId(p, command))).toBeNull();
    expect(await p.w.t.run(async (ctx: any) => (await ctx.db.query("pending_messages").collect()).filter((m: any) => m.content === RESUME_TEXT && m.status === "pending"))).toEqual([]);
  });

  test("a switch made after the claim goes through, as does every other kind of continue", async () => {
    const p = await parked("claude", { conv: { cc_account: "fleet", cc_account_auto: true } });
    const before = await switchOf(p);
    await claim(p.w, p.id);
    const after = await switchOf(p, { at: Date.now() + 1000 }); // the resumed run met a second limit and a switch was made for it
    expect(await send(p, switchId(p, after))).not.toBeNull();
    expect(await send(p, `move-continue-${p.conv}`)).not.toBeNull();
    expect(await send(p, `continue-blocked-${p.conv}`)).not.toBeNull();
    expect(await send(p, switchId(p, before))).toBeNull();
  });

  test("an older slot's conversation of a repeating trigger is not the run the trigger took", async () => {
    const p = await parked("claude", { task: { schedule_type: "recurring", interval_ms: H } });
    const command = await switchOf(p);
    await wentOn(p, "stopped", Date.now() - 4 * 60_000); // recovery continued it, the firing ended as the one run it is
    expect(await claim(p.w, p.id)).toBeNull();
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { run_at: T0 - 1 }));
    expect(await claim(p.w, p.id, { daemon_id: "d2" })).not.toBeNull(); // the next slot
    expect((await p.w.row(p.id)).status).toBe("running");
    expect(await send(p, switchId(p, command))).not.toBeNull();
  });

  test("a session the trigger does not run is open to it, and a switch for another conversation's id is not this one's", async () => {
    const p = await parked("claude", { mode: "off" });
    const command = await switchOf(p);
    expect(await send(p, switchId(p, command))).not.toBeNull(); // nobody took the run yet
    await claim(p.w, p.id);
    expect(await send(p, `acct-switch-${command}-someoneelse`)).not.toBeNull(); // the trigger took this run, but that send names another session's
  });

  test("the server's own backup of the switch's continue is held to the same rule", async () => {
    const p = await parked("claude", { conv: { cc_account: "fleet", cc_account_auto: true } });
    const command = await p.w.t.run((ctx: any) => ctx.db.insert("daemon_commands", { user_id: p.w.ids.user, command: "switch_account", args: JSON.stringify({ conversation_ids: [String(p.conv)], continue_blocked: true, cause: "x" }), created_at: Date.now() - 11 * 60_000, executed_at: Date.now() - 10 * 60_000, target_device_id: "dev" }));
    await claim(p.w, p.id);
    await p.w.t.mutation(internal.accountSwitch.enqueueSwitchContinue, { user_id: p.w.ids.user, command_id: command, conversation_ids: [p.conv], index: 0 });
    expect(await p.w.t.run(async (ctx: any) => (await ctx.db.query("pending_messages").collect()).filter((m: any) => m.content === RESUME_TEXT))).toEqual([]);
  });
});

describe.each(kinds)("%s: the block's mark names the run a firing resumed or replaced until that firing ends", (kind) => {
  const marked = async (task: Record<string, unknown> = {}) => {
    const p = await parked(kind, { mode: "off", task });
    await claim(p.w, p.id);
    if (kind === "claude") await p.w.t.mutation(api.agentTasks.renewLease, { api_token: TOKEN, task_id: p.id, daemon_id: "d1" }); // the resume went alive: the id is gone
    expect((await p.w.row(p.id)).parked_run_at).toBeDefined();
    return p;
  };
  // A run conversation of this firing, so a lapsed lease is judged by a run that began and not by a lost claim.
  const began = (p: Awaited<ReturnType<typeof marked>>) => p.w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: p.w.ids.user, agent_type: "claude_code", session_id: "fresh", status: "active", started_at: Date.now(), updated_at: Date.now(), message_count: 1, agent_task_id: p.id }));

  test("a lost lease and a failed launch leave it: the retry replaces the same run", async () => {
    const p = await marked();
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { lease_expires_at: Date.now() - 1 }));
    await p.w.t.mutation(internal.agentTasks.reclaimStaleTasks, {});
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled" });
    expect((await p.w.row(p.id)).parked_run_at).toBeDefined();
    await claim(p.w, p.id, { daemon_id: "d2" });
    await p.w.t.mutation(api.agentTasks.failTaskRun, { api_token: TOKEN, task_id: p.id, daemon_id: "d2", error: "tmux is not installed" });
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", last_run_failed: true });
    expect((await p.w.row(p.id)).parked_run_at).toBeDefined();
  });

  test("a completion clears it", async () => {
    const p = await marked();
    await p.w.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: p.id, daemon_id: "d1", summary: "done" });
    expect((await p.w.row(p.id)).parked_run_at).toBeUndefined();
  });

  test("a failed run with its retries spent clears it", async () => {
    const p = await marked({ max_retries: 1 });
    await p.w.t.mutation(api.agentTasks.failTaskRun, { api_token: TOKEN, task_id: p.id, daemon_id: "d1", error: "tmux is not installed" });
    expect(await p.w.row(p.id)).toMatchObject({ retry_count: 1 });
    expect((await p.w.row(p.id)).parked_run_at).toBeUndefined();
  });

  test("a lapsed lease of a run that began, with its retries spent, clears it", async () => {
    const p = await marked({ max_retries: 1 });
    await began(p);
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { retry_count: 1, lease_expires_at: Date.now() - 1 }));
    await p.w.t.mutation(internal.agentTasks.reclaimStaleTasks, {});
    expect(await p.w.row(p.id)).toMatchObject({ last_run_summary: "Lease expired, max retries exceeded" });
    expect((await p.w.row(p.id)).parked_run_at).toBeUndefined();
  });

  test("a lapsed lease of a run that began, with retries left, leaves it", async () => {
    const p = await marked();
    await began(p);
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { lease_expires_at: Date.now() - 1 }));
    await p.w.t.mutation(internal.agentTasks.reclaimStaleTasks, {});
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", retry_count: 1 });
    expect((await p.w.row(p.id)).parked_run_at).toBeDefined();
  });

  test("an edit that moves the agent clears it also when only the mark is left", async () => {
    const p = await marked();
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { status: "scheduled", lease_holder: undefined, lease_expires_at: undefined }));
    expect((await p.w.row(p.id)).parked_run_session_uuid).toBeUndefined();
    await p.w.t.mutation(api.agentTasks.updateTask, { api_token: TOKEN, task_id: p.id, agent_type: kind === "claude" ? "codex" : "claude" } as any);
    expect((await p.w.row(p.id)).parked_run_at).toBeUndefined();
  });

  test("a skipped precheck ends no firing that took the run up, so the mark stays", async () => {
    const p = await marked();
    await p.w.t.mutation(api.agentTasks.skipTaskRun, { api_token: TOKEN, task_id: p.id, daemon_id: "d1", command: "true", timed_out: false, duration_ms: 1, reason: "nothing to do" });
    const row = await p.w.row(p.id);
    expect(row.status).toBe("scheduled");
    expect(row.parked_run_at).toBeDefined();
  });
});
