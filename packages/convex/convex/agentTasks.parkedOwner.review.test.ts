// The maintainer's review of a trigger parked at a usage limit: a run that went on and ended with no report is not a finished
// run, a machine's clock is compared with the machine's, the two late continues, and a row that says one thing while it waits.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { RESUME_TEXT } from "./pendingMessageWrites";
import { H, T0, TOKEN } from "./pinWorld.testkit";
import { RUN_WENT_ON_WITHOUT_REPORT, parkedRunLook } from "./lib/roleRouteUp";
import { listBlockedConversations } from "./lib/recoveryParks";
import { resetClock, THREAD, claim, limitAgain, limited, parked, wentOn, kinds } from "./agentTasks.parkedOwner.testkit";

setDefaultTimeout(60_000);
afterEach(resetClock);

const creatorHears = (p: any) => p.w.t.run(async (ctx: any) => (await ctx.db.query("pending_messages").collect()).filter((m: any) => String(m.conversation_id) === String(p.owner)));
const bell = (p: any) => p.w.t.run(async (ctx: any) => (await ctx.db.query("notifications").collect()).filter((n: any) => n.entity_id === String(p.id)));

describe.each(kinds)("%s: a run that went on and ended without a report is not a finished one", (kind) => {
  test("a person's question the agent answered with 'not started': the firing ends as an exit without a report, and its creator is told", async () => {
    const p = await parked(kind, { mode: "off", task: { max_runtime_ms: 5 * 60_000 } });
    await wentOn(p, "idle", Date.now() - 6 * 60_000); // "what did you find so far? don't do anything yet", and the answer
    expect(await claim(p.w, p.id)).toBeNull();
    const row = await p.w.row(p.id);
    expect(row).toMatchObject({ status: "completed", last_run_summary: RUN_WENT_ON_WITHOUT_REPORT, last_run_failed: false });
    expect(RUN_WENT_ON_WITHOUT_REPORT).toContain("without a report");
    const told = await creatorHears(p);
    expect(told).toHaveLength(1);
    expect(told[0].content).toContain("ended without reporting");
  });

  test("a run that dies a minute later ends the same way", async () => {
    const p = await parked(kind, { mode: "off" });
    await wentOn(p, "stopped", Date.now() - 4 * 60_000);
    expect(await claim(p.w, p.id)).toBeNull();
    expect(await p.w.row(p.id)).toMatchObject({ status: "completed", last_run_summary: RUN_WENT_ON_WITHOUT_REPORT });
    expect((await creatorHears(p))[0].content).toContain("ended without reporting");
  });

  test("a trigger with no creator tells the person instead", async () => {
    const p = await parked(kind, { mode: "off", task: { created_by_conversation_id: undefined, wake_creator: undefined } });
    await wentOn(p, "stopped", Date.now() - 4 * 60_000);
    expect(await claim(p.w, p.id)).toBeNull();
    expect(await creatorHears(p)).toEqual([]);
    const notes = await bell(p);
    expect(notes).toHaveLength(1);
    expect(notes[0].message).toContain("ended without reporting");
  });

  test("a run that reported has ended the firing itself before the look, and nobody is told twice", async () => {
    const p = await parked(kind, { mode: "off" });
    await wentOn(p, "working");
    expect(await p.w.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: p.id, run_session_uuid: THREAD, summary: "all done" })).toBe(true);
    expect(await claim(p.w, p.id)).toBeNull();
    expect(await p.w.row(p.id)).toMatchObject({ status: "completed", last_run_summary: "all done" });
  });
});

describe("claude: a machine's clock that is off drops no run", () => {
  const kind = "claude" as const; // the run whose parked id the claim keeps: a Codex run with no profile starts anew at the claim
  const SKEWS = [["20 minutes ahead", 20 * 60_000], ["20 minutes behind", -20 * 60_000]] as const;
  // How the firing's daemon is lost after the frame landed.
  const losses: Record<string, (p: any, claimed: any) => Promise<unknown>> = {
    "a lost lease": async (p) => { await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { lease_expires_at: Date.now() - 1 })); await p.w.t.mutation(internal.agentTasks.reclaimStaleTasks, {}); },
    "a hand-back": async (p, claimed) => {
      await p.w.t.run((ctx: any) => ctx.db.patch(p.conv, { agent_task_id: undefined }));
      expect(await p.w.t.mutation(api.agentTasks.handBackFirings, { api_token: TOKEN, daemon_id: "d1", firings: [{ task_id: p.id, claimed_at: claimed.firing_claimed_at }] })).toBe(1);
    },
    "a failed launch": (p) => p.w.t.mutation(api.agentTasks.failTaskRun, { api_token: TOKEN, task_id: p.id, daemon_id: "d1", error: "tmux is not installed" }),
  };
  for (const [clock, skew] of SKEWS) {
    for (const [loss, lose] of Object.entries(losses)) {
      for (const [status, form] of [["stopped", "own"], ["working", "own"], ["stopped", "ownPlain"], ["working", "ownPlain"]] as const) {
        test(`${clock}, ${loss}, ${form === "own" ? "a <scheduled-task> frame" : "the plain frame"}, the agent ${status === "working" ? "works" : "stopped"}: the run is ${status === "working" ? "waited for" : "taken again"}, never ended`, async () => {
          const p = await parked(kind, { mode: "off", conv: { pending_api_error_at: T0 - 40 * 60_000 } });
          const claimed = await claim(p.w, p.id);
          await wentOn(p, status, Date.now() + skew, form); // the trigger's own frame, stamped by the machine's clock
          await lose(p, claimed);
          await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { run_at: Date.now() - 1 }));
          const again = await claim(p.w, p.id, { daemon_id: "d2" });
          const row = await p.w.row(p.id);
          expect(row.status).not.toBe("completed");
          expect(row.run_count).toBe(0);
          if (status === "stopped") expect(again).not.toBeNull();
          else { expect(again).toBeNull(); expect(row).toMatchObject({ status: "scheduled", parked_run_session_uuid: THREAD }); }
        });
      }
    }
  }

  test("nothing moves the block's time for the whole park", async () => {
    const p = await parked(kind, { mode: "off" });
    const block = (await p.w.row(p.id)).parked_run_at;
    const claimed = await claim(p.w, p.id);
    await wentOn(p, "stopped", Date.now() + 20 * 60_000, "own");
    await losses["a hand-back"](p, claimed);
    expect((await p.w.row(p.id)).parked_run_at).toBe(block);
  });

  test("a continue that is another's is told from the trigger's own frame and from a tool result, whatever their times", async () => {
    const own = await parked(kind, { mode: "off", task: { max_runtime_ms: 5 * 60_000 } });
    await wentOn(own, "idle", Date.now() - 2 * 60_000, "tool");
    await wentOn(own, "idle", Date.now() - 1 * 60_000, "own");
    expect(await claim(own.w, own.id)).not.toBeNull(); // only its own frame and tool results after the block: taken, not ended
    const other = await parked(kind, { mode: "off", task: { max_runtime_ms: 5 * 60_000 } });
    await wentOn(other, "idle", Date.now() - 9 * 60_000, "other");
    await wentOn(other, "idle", Date.now() - 6 * 60_000, "own");
    expect(await claim(other.w, other.id)).toBeNull();
    expect((await other.w.row(other.id)).status).toBe("completed"); // a person's continue stands in it
  });

  test("a frame that another task wrote is not this trigger's own", async () => {
    const p = await parked(kind, { mode: "off", task: { max_runtime_ms: 5 * 60_000 } });
    await p.w.t.run((ctx: any) => ctx.db.insert("messages", { conversation_id: p.conv, role: "user", timestamp: Date.now() - 8 * 60_000, nav_prompt: true, content: `<scheduled-task title="n" task-id="another-task">\nr\n</scheduled-task>` }));
    await wentOn(p, "idle", Date.now() - 7 * 60_000, "tool");
    expect(await claim(p.w, p.id)).toBeNull();
    expect((await p.w.row(p.id)).status).toBe("completed");
  });
});

describe("claude: the machine's clock against the machine's, in the other places the two meet", () => {
  test("recovery leaves the run its trigger resumed alone when the machine's clock is ahead of the server's: the block is the one parked for", async () => {
    const p = await parked("claude", { mode: "off", conv: { pending_api_error_at: Date.now() + 15 * 60_000 } });
    await claim(p.w, p.id);
    await p.w.t.mutation(api.agentTasks.renewLease, { api_token: TOKEN, task_id: p.id, daemon_id: "d1" });
    const listed = () => p.w.t.run(async (ctx: any) => (await listBlockedConversations(ctx, p.w.ids.user, false, false, null)).uncapped.map((c: any) => String(c._id)));
    expect(await listed()).not.toContain(String(p.conv));
    await limitAgain(p, Date.now() + 30 * 60_000); // the resumed run's own second limit, newer than the block it parked for
    expect(await listed()).toContain(String(p.conv));
  });

  test("Run now on a firing given back after its own frame landed resumes the run: that frame is not another's continue", async () => {
    const p = await parked("claude", { mode: "off" });
    await claim(p.w, p.id);
    await wentOn(p, "stopped", Date.now() + 20 * 60_000, "own");
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { lease_expires_at: Date.now() - 1 }));
    await p.w.t.mutation(internal.agentTasks.reclaimStaleTasks, {});
    expect(await p.w.t.mutation(api.agentTasks.runTaskNow, { api_token: TOKEN, task_id: p.id })).toBe(true);
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", run_count: 0, parked_run_session_uuid: THREAD });
  });
});

describe.each(kinds)("%s: the late continues", (kind) => {
  const room = JSON.stringify({ switched: "spare", killed: 0, held: 0, continued: 0, queued: 1, finished: 0, already: 0, admission: "room" });
  const pressOf = (p: any, clientId: string, at?: number) => p.w.t.run((ctx: any) => ctx.db.insert("daemon_commands", {
    user_id: p.w.ids.user, command: "switch_account", args: JSON.stringify({ conversation_ids: [String(p.conv)], continue_blocked: true, client_ids: { [String(p.conv)]: clientId }, cause: "x" }),
    created_at: at ?? Date.now() - 11 * 60_000, executed_at: Date.now() - 10 * 60_000, result: JSON.stringify({ continues: [String(p.conv)], ...JSON.parse(room) }), target_device_id: "dev",
  }));
  const send = (p: any, clientId: string) => p.w.t.mutation(api.pendingMessages.sendMessageToSession, { conversation_id: p.conv, content: RESUME_TEXT, client_id: clientId, api_token: TOKEN });

  test("a press's own id that came through the switch's queue is refused once the trigger took the run, and a press after the claim goes through", async () => {
    const p = await parked(kind, { mode: "off" });
    await pressOf(p, "acct-revive-before-1");
    await claim(p.w, p.id);
    await pressOf(p, "acct-revive-after-1", Date.now() + 1000);
    expect(await send(p, "acct-revive-before-1")).toBeNull();
    expect(await send(p, "acct-revive-after-1")).not.toBeNull();
    expect(await send(p, "acct-revive-nobody-asked")).not.toBeNull(); // an id no switch carries is not this one's
  });

  test("a press is not refused when nobody took the run", async () => {
    const p = await parked(kind, { mode: "off" });
    await pressOf(p, "acct-revive-before-2");
    expect(await send(p, "acct-revive-before-2")).not.toBeNull();
  });

  test("the switch's own continue for the thread the claim replaced is refused too, though the claim dropped the parked id", async () => {
    const p = await parked(kind, { mode: "off" });
    const command = await p.w.t.run((ctx: any) => ctx.db.insert("daemon_commands", { user_id: p.w.ids.user, command: "switch_account", args: JSON.stringify({ conversation_ids: [String(p.conv)], continue_blocked: true, cause: "x" }), created_at: Date.now() - 11 * 60_000, executed_at: Date.now() - 10 * 60_000, result: room, target_device_id: "dev" }));
    const claimed = await claim(p.w, p.id);
    if (kind === "codex") expect(claimed.parked_run_session_uuid).toBeUndefined(); // the thread is not resumed: the claim drops it
    expect(await send(p, `acct-switch-${command}-${p.conv}`)).toBeNull();
    expect(await send(p, `acct-revive-${command}-${p.conv}`)).not.toBeNull(); // which ids name a press is the press's own
  });
});

describe.each(kinds)("%s: a row that waits says one thing", (kind) => {
  const STATES = { "a run that works": (p: any) => wentOn(p, "working"), "a message typed into it": async (p: any) => { await p.w.t.run((ctx: any) => ctx.db.insert("pending_messages", { conversation_id: p.conv, from_user_id: p.w.ids.user, owner_user_id: p.w.ids.user, content: "look at this", status: "injected", created_at: Date.now(), claimed_at: Date.now(), client_id: "web-typed-1", delivery_protocol_version: 1 } as any)); } } as const;
  for (const [name, arrange] of Object.entries(STATES)) {
    test(`${name}: each look writes the same summary, and only the next look's time moves`, async () => {
      const p = await parked(kind, { mode: "off" });
      await arrange(p);
      expect(await claim(p.w, p.id)).toBeNull();
      const first = await p.w.row(p.id);
      expect(first.last_run_summary).not.toMatch(/\d{4}-\d{2}-\d{2}T/); // no time in it
      await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { run_at: Date.now() - 1 }));
      const revisions = async () => p.w.t.run(async (ctx: any) => (await ctx.db.query("agent_task_revisions").collect()).length);
      const before = await revisions();
      expect(await claim(p.w, p.id)).toBeNull();
      const second = await p.w.row(p.id);
      expect(second.last_run_summary).toBe(first.last_run_summary);
      expect(second.run_at).toBeGreaterThan(first.run_at - 1);
      const { run_at: _a, touched_at: _b, ...rest1 } = first;
      const { run_at: _c, touched_at: _d, ...rest2 } = second;
      expect(rest2).toEqual(rest1);
      expect(await revisions()).toBe(before);
    });
  }
});

test("a look that says what the row already says writes no summary", async () => {
  const p = await parked("claude", { mode: "off" });
  await wentOn(p, "working");
  const patches: Array<Record<string, unknown>> = [];
  const look = () => p.w.t.run(async (ctx: any) => {
    const db = Object.create(ctx.db);
    db.patch = (id: any, patch: any) => { patches.push(patch); return ctx.db.patch(id, patch); };
    return parkedRunLook({ ...ctx, db }, await ctx.db.get(p.id), Date.now(), 600_000);
  });
  expect(await look()).toBe("wait");
  expect(patches[0]).toHaveProperty("last_run_summary");
  patches.length = 0;
  expect(await look()).toBe("wait");
  expect(patches.length).toBeGreaterThan(0);
  for (const patch of patches) { expect(patch).not.toHaveProperty("last_run_summary"); expect(patch).not.toHaveProperty("last_run_failed"); }
  expect(patches.some((patch) => "run_at" in patch)).toBe(true); // only the next look's time moves
});

describe.each(kinds)("%s: Run now beside a run that went on and still works", (kind) => {
  const pressed = async () => {
    const p = await parked(kind, { mode: "off" });
    await wentOn(p, "working", Date.now() - 1000, "other", 1000);
    expect(await p.w.t.mutation(api.agentTasks.runTaskNow, { api_token: TOKEN, task_id: p.id })).toBe(true);
    return p;
  };
  const report = (p: any) => p.w.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: p.id, summary: "the old run's report", run_session_uuid: THREAD });

  test("the row is left as an ended-without-report firing leaves it, and the old run is counted once", async () => {
    const p = await pressed();
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", run_count: 1, last_run_summary: RUN_WENT_ON_WITHOUT_REPORT, last_run_session_uuid: THREAD, last_run_conversation_id: p.conv, last_run_failed: false });
    expect((await p.w.row(p.id)).parked_run_session_uuid).toBeUndefined();
  });

  test("the old run's report does not end the new firing while it runs", async () => {
    const p = await pressed();
    expect(await claim(p.w, p.id)).not.toBeNull();
    expect(await report(p)).toBe(false);
    expect(await p.w.row(p.id)).toMatchObject({ status: "running", run_count: 1 });
  });

  test("a report after the new firing ended is taken as a late one and counts nothing", async () => {
    const p = await pressed();
    await claim(p.w, p.id);
    await p.w.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: p.id, daemon_id: "d1", summary: "the new run's report", run_session_uuid: "fresh" });
    expect(await p.w.row(p.id)).toMatchObject({ status: "completed", run_count: 2, last_run_summary: "the new run's report" });
    expect(await report(p)).toBe(false); // the row no longer names the old run
  });
});

describe.each(kinds)("%s: a run that went on without the trigger is not folded away by the next firing's run", (kind) => {
  const recurring = { schedule_type: "recurring", interval_ms: 86_400_000 };
  const oldRunAfterLink = async (p: any, summary?: string) => {
    expect(await claim(p.w, p.id)).not.toBeNull();
    if (summary) await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { last_run_summary: summary, last_run_failed: false }));
    const fresh = "019e0000-aaaa-bbbb-cccc-00000000ffff";
    await p.w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: p.w.ids.user, agent_type: "claude_code", session_id: fresh, status: "active", started_at: Date.now(), updated_at: Date.now(), message_count: 1 }));
    await p.w.t.mutation(api.agentTasks.linkRunConversation, { api_token: TOKEN, task_id: p.id, run_session_uuid: fresh });
    return p.w.t.run((ctx: any) => ctx.db.get(p.conv));
  };

  test("after Run now, though a look has already set last_run_failed to false", async () => {
    const p = await parked(kind, { mode: "off", task: recurring });
    await wentOn(p, "working", Date.now() - 1000, "other", 1000);
    expect(await claim(p.w, p.id)).toBeNull(); // a wait look: last_run_failed is false now
    await p.w.t.mutation(api.agentTasks.runTaskNow, { api_token: TOKEN, task_id: p.id });
    expect((await oldRunAfterLink(p)).inbox_stashed_at).toBeUndefined();
  });

  test("after the trigger ended the firing without a report", async () => {
    const p = await parked(kind, { mode: "off", task: recurring });
    await wentOn(p, "stopped", Date.now() - 4 * 60_000, "other", 4 * 60_000);
    expect(await claim(p.w, p.id)).toBeNull();
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", last_run_summary: RUN_WENT_ON_WITHOUT_REPORT });
    expect((await oldRunAfterLink(p)).inbox_stashed_at).toBeUndefined();
  });

  test("an ordinary finished run is still folded", async () => {
    const p = await parked(kind, { mode: "off", task: recurring });
    await wentOn(p, "stopped", Date.now() - 4 * 60_000, "other", 4 * 60_000);
    await claim(p.w, p.id);
    expect((await oldRunAfterLink(p, "all done")).inbox_stashed_at).toBeDefined();
  });
});
