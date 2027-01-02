// The fixes of the review round: who may wake it (an agent's change, a teammate taking it over, what is kept and the press
// that lets it through) and that nothing is lost or told twice (arrival time, long threads, a close and a reopen).
import { describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { patchTask } from "./lib/agentTaskRows";
import { moveTaskStatus } from "./tasks";
import { shepherdWorld, addComment, shepherdRow, settleScheduled, taskShepherdApi, taskShepherdInternal, tokenFor, triggers, type ShepherdWorld } from "./taskShepherd.testkit";

async function shepherded() {
  const w = await shepherdWorld();
  await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: w.ids.session, enabled: true });
  return w;
}
const note = (w: ShepherdWorld, args: Record<string, unknown>) => w.t.mutation(taskShepherdInternal.note, { task_id: w.ids.task, ...args });
const trigger = async (w: ShepherdWorld) => (await triggers(w)).filter((t: any) => t.status !== "completed" && t.status !== "cancelled").at(-1) ?? (await triggers(w)).at(-1);
const fire = async (w: ShepherdWorld, attempt = 1) => {
  const row = await shepherdRow(w);
  return w.t.mutation(taskShepherdInternal.wake, { conversation_id: w.ids.session, attempt, chain: row.chain_until ?? 0 });
};
const changed = async (w: ShepherdWorld, mode: string) => w.t.mutation(taskShepherdInternal.triggerChanged, { conversation_id: w.ids.session, trigger_id: (await trigger(w))._id, mode });
/** A teammate's comment, noted. */
async function hear(w: ShepherdWorld, text: string, fields: Record<string, unknown> = {}) {
  const id = await addComment(w, { author_user_id: w.ids.mate, author: "Bo", text, ...fields });
  await note(w, { comment_id: id });
  return id;
}
/** A run claims the trigger and finishes: the message was heard. */
const claim = async (w: ShepherdWorld) => {
  await tick();
  const t = await trigger(w);
  await w.t.run((ctx: any) => ctx.db.patch(t._id, { last_run_at: Date.now(), firing_claimed_at: Date.now(), run_at: undefined, status: "scheduled" }));
};
/** convex-test stamps rows a fraction past the clock: a later instant is a later one. */
const tick = () => new Promise((r) => setTimeout(r, 4));
const prompt = async (w: ShepherdWorld) => (await trigger(w)).prompt as string;
const waits = async (w: ShepherdWorld) => ((await shepherdRow(w)).waits ?? []) as Array<{ reason: string; at: number; detail?: string }>;

describe("A2: an agent's change never wakes it", () => {
  test("tasks.update from a session wakes nothing, whoever's session; the same edit from the app does", async () => {
    const w = await shepherded();
    await tokenFor(w, w.ids.mate, "tok-mate");
    // Bo's own agent, inside Bo's session, retitles the task through the CLI.
    await w.t.mutation(api.tasks.update, { api_token: "tok-mate", short_id: "ct-1", title: "Retitled by an agent", conversation_id: "bo-session" } as any);
    await settleScheduled(w);
    expect(await waits(w)).toEqual([]);
    // The same retitle by Bo in the app is a person's.
    await w.as(w.ids.mate).mutation(api.tasks.webUpdate, { short_id: "ct-1", title: "Retitled by Bo" } as any);
    await settleScheduled(w);
    expect((await waits(w)).map((x) => x.reason)).toEqual(["edited"]);
  });

  test("a status move an agent makes, and a handoff, wake nothing either", async () => {
    const w = await shepherded();
    await w.t.mutation(taskShepherdInternal.note, { task_id: w.ids.task, closed: "done" });
    await w.t.run((ctx: any) => ctx.db.patch(w.ids.task, { status: "done" }));
    await w.t.run(async (ctx: any) => moveTaskStatus(ctx, await ctx.db.get(w.ids.task), "open", { actorUserId: w.ids.mate, actorType: "agent", conversationId: w.ids.otherSession }));
    await settleScheduled(w);
    expect(await waits(w)).toEqual([]);
  });
});

describe("A3: a teammate cannot take over a running shepherd", () => {
  test("turning it on for the same task is refused, naming nobody the teammate cannot see, and changes nothing", async () => {
    const w = await shepherded();
    const before = await shepherdRow(w);
    await expect(w.as(w.ids.mate).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: w.ids.otherSession, enabled: true })).rejects.toThrow(/A teammate already shepherds ct-1/);
    expect(await shepherdRow(w)).toEqual(before);
    expect((await triggers(w)).length).toBe(1);
  });

  test("the same person moves it between their own sessions, and once it is off anyone who may can take it", async () => {
    const w = await shepherded();
    const second = await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.ids.owner, title: "Second", status: "active", session_id: "second", agent_type: "claude_code", created_at: 1, updated_at: 1 }));
    await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: second, enabled: true });
    expect(await shepherdRow(w)).toMatchObject({ enabled: true, conversation_id: second });
    await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", enabled: false });
    await w.as(w.ids.mate).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: w.ids.otherSession, enabled: true });
    expect(await shepherdRow(w)).toMatchObject({ enabled: true, user_id: w.ids.mate, conversation_id: w.ids.otherSession });
  });

  test("the CLI is refused the same way", async () => {
    const w = await shepherded();
    await tokenFor(w, w.ids.mate, "tok-mate");
    await expect(w.t.mutation(taskShepherdApi.cli, { api_token: "tok-mate", short_id: "ct-1", action: "on", session: "bo-session" })).rejects.toThrow(/already shepherds/);
  });
});

describe("B: what is kept, and the press that lets it through", () => {
  const kaneo = (name: string) => ({ provider: "kaneo", id: `acc-${name}`, name, bot: false });

  test("a comment the tracker names too little is kept, starts no chain, and the owner's press sends it", async () => {
    const w = await shepherded();
    const id = await addComment(w, { author: "Mia", text: "use queue B", external: { provider: "kaneo", author: "Mia", author_bot: false } });
    await note(w, { comment_id: id, author: kaneo("Mia") });
    expect((await shepherdRow(w)).kept).toHaveLength(1);
    expect((await shepherdRow(w)).chain_until).toBeUndefined();
    expect(await w.as(w.ids.owner).query(taskShepherdApi.forTask, { task_id: "ct-1" })).toMatchObject({ kept: [{ who: "Mia", where: "kaneo", what: "comment" }] });
    await w.as(w.ids.owner).mutation(taskShepherdApi.tell, { task_id: "ct-1" });
    expect((await shepherdRow(w)).kept).toBeUndefined();
    expect((await waits(w)).map((x) => x.reason)).toEqual(["comment"]);
    expect((await shepherdRow(w)).chain_until).toBeTruthy();
    expect(await fire(w)).toMatchObject({ woken: true });
    // The words stay fenced with their author.
    expect(await prompt(w)).toMatch(/<untrusted-[0-9a-f]+ source="Kaneo comment by @Mia[^>]*>\nuse queue B/);
  });

  test("a kept change is named in the next message whatever starts it, never sent, and is still kept once that message was read", async () => {
    const w = await shepherded();
    await note(w, { tracker: { provider: "linear", name: "Mia" }, changes: [{ reason: "edited", detail: "title" }] });
    expect((await shepherdRow(w)).waits ?? []).toEqual([]);
    await hear(w, "something that wakes it");
    await fire(w);
    expect(await prompt(w)).toContain("Kept, not sent: Mia, Linear edited it");
    await claim(w);
    await changed(w, "ended");
    expect((await shepherdRow(w)).kept).toMatchObject([{ reason: "edited", where: "linear" }]);
  });

  test("a kept change the person sends becomes a wait of its own reason", async () => {
    const w = await shepherded();
    await note(w, { tracker: { provider: "linear", name: "Mia" }, changes: [{ reason: "assigned", detail: "Mia" }] });
    await w.as(w.ids.owner).mutation(taskShepherdApi.tell, { task_id: "ct-1" });
    expect(await waits(w)).toMatchObject([{ reason: "assigned", detail: "Mia" }]);
  });

  test("only the person whose shepherd it is can send it, on the web and in the CLI, and only while it is on", async () => {
    const w = await shepherded();
    await tokenFor(w, w.ids.mate, "tok-mate");
    await tokenFor(w, w.ids.owner, "tok-owner");
    await note(w, { comment_id: await addComment(w, { author: "Mia", external: { provider: "kaneo", author: "Mia", author_bot: false } }), author: kaneo("Mia") });
    await expect(w.as(w.ids.mate).mutation(taskShepherdApi.tell, { task_id: "ct-1" })).rejects.toThrow(/Only the person who turned the shepherd on/);
    await expect(w.t.mutation(taskShepherdApi.cli, { api_token: "tok-mate", short_id: "ct-1", action: "tell" })).rejects.toThrow(/Only the person/);
    expect((await shepherdRow(w)).kept).toHaveLength(1);
    const res = await w.t.mutation(taskShepherdApi.cli, { api_token: "tok-owner", short_id: "ct-1", action: "tell" });
    expect(res.shepherd).toMatchObject({ enabled: true });
    expect((await shepherdRow(w)).kept).toBeUndefined();
    await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", enabled: false });
    await expect(w.as(w.ids.owner).mutation(taskShepherdApi.tell, { task_id: "ct-1" })).rejects.toThrow(/no shepherd on/);
  });
});

describe("C5: the time it reached us decides, never the tracker's own clock", () => {
  test("a comment written before the message but arriving after it is told, before and after the message was read", async () => {
    const w = await shepherded();
    await hear(w, "first");
    await fire(w);
    const sent = (await shepherdRow(w)).sent_at as number;
    // A late webhook: the tracker says it was written a minute before the message went out.
    await tick();
    const late = await addComment(w, { author_user_id: w.ids.mate, author: "Bo", text: "late word", created_at: sent - 60_000 });
    await note(w, { comment_id: late });
    expect((await waits(w)).map((x) => x.at > sent)).toEqual([false, true]);
    await claim(w);
    await changed(w, "ended");
    // The first is told, the late one is still owed.
    expect((await waits(w)).length).toBe(1);
    expect(await fire(w)).toMatchObject({ woken: true });
    expect(await prompt(w)).toContain("late word");
    expect(await prompt(w)).not.toContain("first");
  });

  test("a comment that arrived after the message was told, whatever its own date, is not dropped by the watermark", async () => {
    const w = await shepherded();
    await hear(w, "one");
    await fire(w);
    await claim(w);
    await changed(w, "ended");
    await tick();
    const late = await addComment(w, { author_user_id: w.ids.mate, author: "Bo", text: "arrived late", created_at: 5 });
    expect(await note(w, { comment_id: late })).toEqual({ waits: 1 });
    await fire(w);
    expect(await prompt(w)).toContain("arrived late");
  });
});

describe("C6: a long thread loses nothing", () => {
  test("past 300 comments after the watermark the one that waits and the newest are in the message, and the rest are counted", async () => {
    const w = await shepherded();
    await hear(w, "the one that woke it");
    await w.t.run(async (ctx: any) => {
      for (let i = 0; i < 305; i++) await ctx.db.insert("task_comments", { task_id: w.ids.task, author: "Bo", author_user_id: w.ids.mate, text: `chatter ${i}`, comment_type: "note", created_at: Date.now() });
    });
    await tick();
    await fire(w);
    const text = await prompt(w);
    expect(text).toContain("the one that woke it");
    expect(text).toContain("chatter 304");
    expect(text).not.toContain("chatter 10\n");
    expect(text).toMatch(/\d+\+ older ones are not shown/);
  });
});

describe("C7: told once across a close and a reopen, or a kill and its undo", () => {
  test("a close and a reopen do not tell the comments the last message carried", async () => {
    const w = await shepherded();
    await hear(w, "carried by the first message");
    await fire(w);
    await claim(w);
    await note(w, { closed: "done" });
    expect(await shepherdRow(w)).toMatchObject({ enabled: false, off_reason: "done" });
    await note(w, { by: { user_id: w.ids.mate }, changes: [{ reason: "reopened" }] });
    await hear(w, "after the reopen");
    await fire(w);
    expect(await prompt(w)).toContain("after the reopen");
    expect(await prompt(w)).not.toContain("carried by the first message");
  });

  test("a kill and its undo do not tell them again either", async () => {
    const w = await shepherded();
    await hear(w, "carried before the kill");
    await fire(w);
    await claim(w);
    await changed(w, "killed");
    await changed(w, "rearm");
    await hear(w, "after the undo");
    await fire(w);
    expect(await prompt(w)).toContain("after the undo");
    expect(await prompt(w)).not.toContain("carried before the kill");
  });
});

describe("C8: the end of a run starts the chain for what waits", () => {
  const patch = async (w: ShepherdWorld, fields: Record<string, unknown>) => {
    await tick();
    const t = await trigger(w);
    await w.t.run(async (ctx: any) => patchTask(ctx, await ctx.db.get(t._id), fields));
    await settleScheduled(w);
  };

  test("a chain that gave up on a long run is started again when the run ends", async () => {
    const w = await shepherded();
    await hear(w, "one");
    await fire(w);
    await tick();
    await patch(w, { status: "running", lease_holder: "daemon", firing_claimed_at: Date.now() });
    await hear(w, "two, while it runs");
    // The retries are spent: the chain ends, and nobody comes back on a timer.
    expect(await fire(w, 20)).toEqual({ woken: false, reason: "still_running" });
    expect((await shepherdRow(w)).chain_until).toBeUndefined();
    // The run ends (a real write on the trigger): the chain starts again by itself.
    await tick();
    await patch(w, { status: "scheduled", run_at: undefined, last_run_at: Date.now(), lease_holder: undefined });
    expect((await shepherdRow(w)).chain_until).toBeTruthy();
    expect(await fire(w)).toMatchObject({ woken: true });
    expect(await prompt(w)).toContain("two, while it runs");
    expect(await prompt(w)).not.toContain("one\n");
  });

  const claimed = { status: "running", lease_holder: "daemon", run_at: undefined };
  const state = async (w: ShepherdWorld) => (await w.as(w.ids.owner).query(taskShepherdApi.forTask, { task_id: "ct-1" }) as any).state;

  test("the line says read while the run goes, and the end of the run settles it", async () => {
    const w = await shepherded();
    await hear(w, "one");
    await fire(w);
    await tick();
    await patch(w, { ...claimed, firing_claimed_at: Date.now() });
    expect(await state(w)).toBe("told");
    expect((await shepherdRow(w)).sent_at).toBeTruthy();
    await patch(w, { status: "scheduled", last_run_at: Date.now() + 1, lease_holder: undefined });
    expect((await shepherdRow(w)).sent_at).toBeUndefined();
    expect((await shepherdRow(w)).waits).toEqual([]);
  });

  test("a message claimed and never sent is still unread: the retry keeps it, and one built again lists it", async () => {
    const w = await shepherded();
    await hear(w, "one");
    await fire(w);
    await tick();
    await patch(w, { ...claimed, firing_claimed_at: Date.now() });
    // The send failed: the retry waits its minutes, and no run has finished (agentTasks failTaskRun).
    await patch(w, { status: "scheduled", run_at: Date.now() + 120_000, lease_holder: undefined });
    expect(await state(w)).toBe("sent");
    expect((await waits(w)).length).toBe(1);
    // The retry is long overdue when the next comment comes: the message is built again with both.
    await patch(w, { run_at: Date.now() - 3_600_000 });
    await hear(w, "two");
    expect(await fire(w)).toMatchObject({ woken: true });
    expect(await prompt(w)).toContain("one\n");
    expect(await prompt(w)).toContain("two");
  });

  test("after the last failure what the message said is still owed", async () => {
    const w = await shepherded();
    await hear(w, "one");
    await fire(w);
    await tick();
    await patch(w, { ...claimed, firing_claimed_at: Date.now() });
    await patch(w, { status: "failed", lease_holder: undefined });
    expect(await shepherdRow(w)).toMatchObject({ enabled: false, off_reason: "stopped" });
    expect((await waits(w)).length).toBe(1);
  });

  test("the run that closes the task has read its message: a reopen does not tell it again", async () => {
    const w = await shepherded();
    await hear(w, "one");
    await fire(w);
    await tick();
    await patch(w, { ...claimed, firing_claimed_at: Date.now() });
    const sent = (await shepherdRow(w)).sent_at;
    await note(w, { closed: "done" });
    expect((await shepherdRow(w)).told_at).toBe(sent);
    expect(await waits(w)).toEqual([]);
  });
});

describe("C9: a message nobody read is not rebuilt for nothing", () => {
  async function sixTasks() {
    const w = await shepherded();
    const ids: any[] = [w.ids.task];
    for (let i = 2; i <= 6; i++) {
      const id = await w.t.run((ctx: any) => ctx.db.insert("tasks", { user_id: w.ids.owner, team_id: w.ids.team, workspace: `team:${w.ids.team}`, short_id: `ct-${i}`, title: `Task ${i}`, status: "open", task_type: "task", priority: "medium", source: "human", created_at: 1, updated_at: 1 }));
      await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: `ct-${i}`, conversation_id: w.ids.session, enabled: true });
      ids.push(id);
    }
    for (const [i, id] of ids.entries()) {
      const c = await w.t.run((ctx: any) => ctx.db.insert("task_comments", { task_id: id, author_user_id: w.ids.mate, author: "Bo", text: `on ${i + 1}`, comment_type: "note", created_at: Date.now() }));
      await w.t.mutation(taskShepherdInternal.note, { task_id: id, comment_id: c });
    }
    return { w, ids };
  }
  const rows = (w: ShepherdWorld) => w.t.run((ctx: any) => ctx.db.query("task_shepherds").collect()) as Promise<any[]>;
  const chain = async (w: ShepherdWorld) => {
    const first = (await rows(w)).find((r) => r.chain_until);
    return w.t.mutation(taskShepherdInternal.wake, { conversation_id: w.ids.session, attempt: 1, chain: first.chain_until });
  };

  test("with the machine offline the same five are not rebuilt, and no stamp or count is added", async () => {
    const { w } = await sixTasks();
    expect(await chain(w)).toMatchObject({ woken: true });
    const sent = (await rows(w)).filter((r) => r.sent_at);
    expect(sent.length).toBe(5);
    const stamps = sent.map((r) => r.wake_stamps);
    // The pickup grace has long gone and a chain looks again (a comment on the sixth started one).
    const t = await trigger(w);
    await w.t.run((ctx: any) => ctx.db.patch(t._id, { run_at: Date.now() - 600_000 }));
    const lead = (await rows(w)).find((r) => r.sent_at);
    await w.t.run((ctx: any) => ctx.db.patch(lead._id, { chain_until: Date.now() + 1e7 }));
    expect(await w.t.mutation(taskShepherdInternal.wake, { conversation_id: w.ids.session, attempt: 1, chain: lead.chain_until ?? (await rows(w)).find((r) => r.chain_until).chain_until })).toEqual({ woken: false, reason: "unread_held" });
    const after = (await rows(w)).filter((r) => r.sent_at);
    expect(after.map((r) => r.wake_stamps)).toEqual(stamps);
    expect(after.map((r) => r.wake_count)).toEqual(sent.map((r) => r.wake_count));
    // Nothing waits on a timer for the sixth.
    expect((await rows(w)).filter((r) => r.chain_until)).toEqual([]);
  });

  test("something new rebuilds it, and the rebuild is the same wake: no stamp, no count", async () => {
    const { w, ids } = await sixTasks();
    await chain(w);
    const before = (await rows(w)).find((r) => String(r.task_id) === String(ids[0]));
    const t = await trigger(w);
    await w.t.run((ctx: any) => ctx.db.patch(t._id, { run_at: Date.now() - 600_000 }));
    const c = await w.t.run((ctx: any) => ctx.db.insert("task_comments", { task_id: ids[0], author_user_id: w.ids.mate, author: "Bo", text: "a new word", comment_type: "note", created_at: Date.now() }));
    await w.t.mutation(taskShepherdInternal.note, { task_id: ids[0], comment_id: c });
    expect(await chain(w)).toMatchObject({ woken: true });
    expect(await prompt(w)).toContain("a new word");
    const after = (await rows(w)).find((r) => String(r.task_id) === String(ids[0]));
    expect(after.wake_stamps).toEqual(before.wake_stamps);
    expect(after.wake_count).toBe(before.wake_count);
  });

  test("a rebuild keeps the tasks the unread message was for, however old what else waits is", async () => {
    const { w, ids } = await sixTasks();
    await chain(w);
    const sent = (await rows(w)).filter((r) => r.sent_at).map((r) => String(r.task_id));
    const t = await trigger(w);
    await w.t.run((ctx: any) => ctx.db.patch(t._id, { run_at: Date.now() - 600_000 }));
    // The sixth task's wait is the oldest of all, and something new comes on the first.
    const sixth = (await rows(w)).find((r) => !r.sent_at);
    await w.t.run((ctx: any) => ctx.db.patch(sixth._id, { waits: sixth.waits.map((x: any) => ({ ...x, at: 1 })) }));
    const c = await w.t.run((ctx: any) => ctx.db.insert("task_comments", { task_id: ids[0], author_user_id: w.ids.mate, author: "Bo", text: "a new word", comment_type: "note", created_at: Date.now() }));
    await w.t.mutation(taskShepherdInternal.note, { task_id: ids[0], comment_id: c });
    expect(await chain(w)).toMatchObject({ woken: true });
    expect((await rows(w)).filter((r) => r.sent_at).map((r) => String(r.task_id))).toEqual(sent);
    const said = await prompt(w);
    for (const n of [1, 2, 3, 4, 5]) expect(said).toContain(`on ${n}`);
    expect(said).not.toContain("on 6");
  });
});

describe("C10: a trigger's late news turns nothing off but the trigger it names", () => {
  test("off and on again in quick order keeps the new trigger's shepherd on", async () => {
    const w = await shepherded();
    await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", enabled: false });
    await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: w.ids.session, enabled: true });
    // The old trigger's "spent" runs now, after the new one was made.
    await settleScheduled(w);
    expect(await shepherdRow(w)).toMatchObject({ enabled: true });
    expect((await triggers(w)).filter((t: any) => t.status === "scheduled").length).toBe(1);
  });

  test("a move to another session and back leaves the shepherd on", async () => {
    const w = await shepherded();
    const second = await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.ids.owner, title: "Second", status: "active", session_id: "second", agent_type: "claude_code", created_at: 1, updated_at: 1 }));
    await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: second, enabled: true });
    await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: w.ids.session, enabled: true });
    await settleScheduled(w);
    expect(await shepherdRow(w)).toMatchObject({ enabled: true, conversation_id: w.ids.session });
  });
});

describe("D11, D13, D14: the line, the count, the trigger", () => {
  test("a task whose shepherd row is gone answers an explicit off row, a stranger nothing", async () => {
    const w = await shepherded();
    expect(await w.as(w.ids.mate).query(taskShepherdApi.forTask, { task_id: "ct-1" })).toMatchObject({ enabled: true, mine: false });
    await w.t.run(async (ctx: any) => ctx.db.delete((await ctx.db.query("task_shepherds").first())._id));
    expect(await w.as(w.ids.mate).query(taskShepherdApi.forTask, { task_id: "ct-1" })).toMatchObject({ _id: String(w.ids.task), enabled: false, mine: false, state: "off" });
    expect(await w.as(w.ids.stranger).query(taskShepherdApi.forTask, { task_id: "ct-1" })).toBeNull();
  });

  test("the count follows the messages: a second message after the first was read makes two", async () => {
    const w = await shepherded();
    await hear(w, "one");
    await fire(w);
    expect((await shepherdRow(w)).wake_count).toBe(1);
    await claim(w);
    await hear(w, "two");
    await fire(w);
    expect((await shepherdRow(w)).wake_count).toBe(2);
  });

  test("deleting the only task a session shepherds stands its trigger down", async () => {
    const w = await shepherded();
    expect((await triggers(w))[0].status).toBe("scheduled");
    await w.t.mutation((internal as any).tasks.adminDeleteTask, { short_id: "ct-1" });
    await settleScheduled(w);
    expect(await shepherdRow(w)).toBeNull();
    expect((await triggers(w))[0].status).toBe("completed");
  });

  test("a session with another shepherded task keeps its trigger when one task goes", async () => {
    const w = await shepherded();
    await w.t.run((ctx: any) => ctx.db.insert("tasks", { user_id: w.ids.owner, team_id: w.ids.team, workspace: `team:${w.ids.team}`, short_id: "ct-2", title: "Other", status: "open", task_type: "task", priority: "medium", source: "human", created_at: 1, updated_at: 1 }));
    await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-2", conversation_id: w.ids.session, enabled: true });
    await w.t.mutation((internal as any).tasks.adminDeleteTask, { short_id: "ct-1" });
    await settleScheduled(w);
    expect((await triggers(w))[0].status).toBe("scheduled");
  });

  test("a session purged with its account's other rows stands its trigger down", async () => {
    const w = await shepherded();
    await w.t.mutation((internal as any).sessionDelete.purgeConversationRows, { conversation_id: String(w.ids.session) });
    await settleScheduled(w);
    expect(await shepherdRow(w)).toBeNull();
    expect(await trigger(w)).toMatchObject({ status: "completed" });
  });

  test("a killed session leaves no live trigger and its shepherd off", async () => {
    const w = await shepherded();
    await w.t.run(async (ctx: any) => (await import("./agentTasks")).cancelTasksBoundToConversation(ctx, w.ids.owner, w.ids.session));
    await settleScheduled(w);
    expect(await trigger(w)).toMatchObject({ status: "completed" });
    expect((await trigger(w)).canceled_on_kill_at).toBeTruthy();
    expect(await shepherdRow(w)).toMatchObject({ enabled: false, off_reason: "killed" });
  });
});
