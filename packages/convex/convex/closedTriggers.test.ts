// A session is closed, then a message brings it back: what it is told about its
// triggers, and the two ways to reach one still stopped (`cast trigger ls
// --stopped` and `resume`). What is armed when is triggerWake.test.ts.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { killConversation } from "./conversations";
import { applyPatches } from "./dispatch";
import { enqueuePendingMessage, updatePendingMessageStatusForDaemon } from "./pendingMessages";
import { byQueueOrder } from "./lib/sessionQueue";

setDefaultTimeout(120_000);

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const T0 = Date.parse("2026-12-28T02:53:00Z");
const TOKEN = "closed-triggers-token";

beforeEach(() => { setSystemTime(new Date(T0)); });
afterEach(() => { setSystemTime(); });

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const me = await ctx.db.insert("users", { name: "Ada", emailVerificationTime: 1 });
    await ctx.db.insert("api_tokens", { user_id: me, token_hash: await hashToken(TOKEN), name: "cli", created_at: T0, last_used_at: T0 });
    const conv = await ctx.db.insert("conversations", { user_id: me, agent_type: "claude_code", session_id: "s1", short_id: "jx7test", title: "Watch", status: "active", message_count: 5, started_at: T0, updated_at: T0 });
    return { me, conv };
  });
  let n = 0;
  const trigger = (title: string, fields: Record<string, unknown>) =>
    t.run((ctx: any) => ctx.db.insert("agent_tasks", {
      user_id: ids.me, short_id: `tr-${++n}`, title, prompt: title, status: "scheduled", schedule_type: "once",
      originating_conversation_id: ids.conv, run_count: 0, retry_count: 0, max_retries: 3, mode: "apply", agent_type: "claude_code", created_at: T0, updated_at: T0, ...fields,
    }));
  const row = (id: any) => t.run((ctx: any) => ctx.db.get(id)) as Promise<any>;
  return {
    t, ...ids, trigger, row,
    /** `person`: closed by its person, so only a person's words bring its triggers back. */
    close: (person = false) => t.run((ctx: any) => killConversation(ctx, ids.me, { conversation_id: ids.conv, mark_completed: true }, person ? { by: { user_id: ids.me } } : undefined)),
    send: (content: string, fields: Record<string, unknown> = {}) =>
      t.run(async (ctx: any) => { await enqueuePendingMessage(ctx, await ctx.db.get(ids.conv), ids.me, { content, ...fields }); }),
    /** What the session reads, in the order it reads it. */
    queue: async () => ((await t.run((ctx: any) => ctx.db.query("pending_messages").collect())) as any[])
      .filter((m) => m.status === "pending").sort(byQueueOrder).map((m) => m.content as string),
  };
}

describe("a message to a closed session", () => {
  test("it reads what is armed again, what runs late and what is paused, before the message", async () => {
    const w = await world();
    await w.trigger("Daily check", { schedule_type: "recurring", interval_ms: DAY, run_at: T0 + 2 * HOUR });
    await w.trigger("Check on Jan 5", { run_at: T0 + 8 * DAY });
    const passed = await w.trigger("Check the release", { run_at: T0 + HOUR });
    await w.trigger("On a red check", { schedule_type: "event", event_filter: { event_type: "ci_failed" } });
    await w.trigger("Held by hand", { schedule_type: "recurring", interval_ms: HOUR, run_at: T0 + MIN, status: "paused" });
    await w.trigger("Ran long ago", { status: "completed", run_at: T0 - DAY, run_count: 1 });
    await w.close();
    setSystemTime(new Date(T0 + 46 * HOUR));
    await w.send("Are you there?", { human: true });

    expect(await w.row(passed)).toMatchObject({ status: "scheduled", run_at: T0 + 46 * HOUR + MIN });
    const [note, message, ...rest] = await w.queue();
    expect([message, ...rest]).toEqual(["Are you there?"]);
    expect(note).toContain("closed at 2026-12-28 02:53 UTC");
    const part = (from: string, to?: string) => note.slice(note.indexOf(from), to ? note.indexOf(to) : undefined);
    const armed = part("Armed again:", "Armed again although");
    expect(armed).toContain('tr-1 "Daily check", next 2026-12-30 04:53 UTC');
    expect(armed).toContain('tr-2 "Check on Jan 5", next 2027-01-05 02:53 UTC');
    expect(armed).toContain('tr-4 "On a red check", on ');
    expect(armed).not.toContain("tr-3");
    const late = part("Armed again although", "Back, and paused:");
    expect(late).toContain('tr-3 "Check the release", was due 2026-12-28 03:53 UTC');
    expect(late).toContain("cast trigger cancel tr-3");
    expect(part("Back, and paused:")).toContain('tr-5 "Held by hand"');
    expect(note).not.toContain("Ran long ago");
    expect(note).not.toContain("Still stopped");

    // Told once, not with every message.
    await w.send("And now?", { human: true });
    expect((await w.queue()).filter((m) => m.includes("tr-3")).length).toBe(1);
  });

  test("after a person's close, another session's message is told they stay stopped, and the person's words bring them back", async () => {
    const w = await world();
    const daily = await w.trigger("Daily check", { schedule_type: "recurring", interval_ms: DAY, run_at: T0 + HOUR });
    await w.close(true);
    setSystemTime(new Date(T0 + 2 * HOUR));
    await w.send('<session-message from="jx7aaaa">report</session-message>');
    expect((await w.row(daily)).status).toBe("completed");
    const first = await w.queue();
    expect(first).toHaveLength(2);
    expect(first[0]).toContain("Still stopped");
    expect(first[0]).toContain('tr-1 "Daily check", recurring');
    expect(first[0]).not.toContain("Armed again");

    setSystemTime(new Date(T0 + 3 * HOUR));
    await w.send("Carry on", { human: true });
    expect((await w.row(daily)).status).toBe("scheduled");
    // Ahead of the report still waiting, with its note right before it.
    const [armed, words, ...waiting] = await w.queue();
    expect(armed).toContain("Armed again:");
    expect(armed).toContain("A person wrote here at 2026-12-28 05:53 UTC");
    expect(words).toBe("Carry on");
    expect(waiting).toEqual(first);
    expect((await w.row(w.conv)).stop_record).toBeUndefined();
  });

  test("a trigger that stays stopped is named once, when the session opens", async () => {
    const w = await world();
    const mate = await w.t.run((ctx: any) => ctx.db.insert("users", { name: "Bo" }));
    const theirs = await w.trigger("Theirs", { user_id: mate, status: "completed", canceled_on_kill_at: T0, run_at: T0 + DAY });
    await w.trigger("Mine", { schedule_type: "recurring", interval_ms: DAY, run_at: T0 + HOUR });
    await w.close(true);
    setSystemTime(new Date(T0 + 2 * HOUR));
    for (const words of ["one", "two", "three"]) await w.send(words, { human: true });
    const [note, ...rest] = await w.queue();
    expect(note).toContain('"Mine"');
    expect(note.slice(note.indexOf("Still stopped"))).toContain('"Theirs", due 2026-12-29 02:53 UTC');
    expect(rest).toEqual(["one", "two", "three"]);
    expect((await w.row(theirs)).status).toBe("completed");
  });

  test("after Done, a send that does not reopen it arms nothing and says nothing; its owner's words do both", async () => {
    const w = await world();
    const daily = await w.trigger("Daily check", { schedule_type: "recurring", interval_ms: DAY, run_at: T0 + HOUR });
    // What the app's Done press writes.
    await w.t.run((ctx: any) => applyPatches(ctx, w.me, { conversations: { [w.conv]: { inbox_dismissed_at: T0 } } }, { forceKill: true, cause: "web:killSession" }));
    expect(await w.row(w.conv)).toMatchObject({ inbox_done_at: T0, inbox_killed_at: T0 });
    setSystemTime(new Date(T0 + 2 * HOUR));
    await w.send("A program's report");
    expect(await w.queue()).toEqual([]);
    expect(await w.row(daily)).toMatchObject({ status: "completed", canceled_on_kill_at: T0 });

    await w.send("Carry on", { human: true });
    expect((await w.row(w.conv)).inbox_killed_at).toBeUndefined();
    expect(await w.row(daily)).toMatchObject({ status: "scheduled", run_at: T0 + HOUR + DAY });
    const [note, message, ...rest] = await w.queue();
    expect(note).toContain('tr-1 "Daily check"');
    expect([message, ...rest]).toEqual(["Carry on"]);
  });

  test("a close that stopped nothing says nothing", async () => {
    const w = await world();
    await w.close();
    await w.send("hello");
    expect(await w.queue()).toEqual(["hello"]);
  });
});

test("the stopped list holds the caller's closed triggers in the span, past 500 finished ones", async () => {
  const w = await world();
  await w.trigger("Never ran", { run_at: T0 + HOUR });
  await w.trigger("Ran twice", { schedule_type: "recurring", interval_ms: DAY, run_at: T0 + HOUR, run_count: 2 });
  await w.close();
  await w.t.run(async (ctx: any) => {
    for (let i = 0; i < 505; i++) await ctx.db.insert("agent_tasks", { user_id: w.me, title: `done-${i}`, prompt: "x", status: "completed", schedule_type: "once", run_count: 1, retry_count: 0, max_retries: 3, mode: "apply", agent_type: "claude_code", created_at: T0, updated_at: T0 });
    const other = await ctx.db.insert("users", { name: "Bo" });
    await ctx.db.insert("agent_tasks", { user_id: other, title: "Not mine", prompt: "x", status: "completed", canceled_on_kill_at: T0, schedule_type: "once", run_count: 0, retry_count: 0, max_retries: 3, mode: "apply", agent_type: "claude_code", created_at: T0, updated_at: T0 });
  });
  setSystemTime(new Date(T0 + 3 * DAY));
  const list = async (stopped: any) => (await w.t.query(api.agentTasks.listTasks, { api_token: TOKEN, stopped })).map((r: any) => r.title).sort();
  expect(await list({ since: T0 - DAY })).toEqual(["Never ran", "Ran twice"]);
  expect(await list({ since: T0 - DAY, never_ran: true })).toEqual(["Never ran"]);
  expect(await list({ since: T0 + DAY })).toEqual([]);
  expect(await list({ since: T0 - DAY, until: T0 - HOUR })).toEqual([]);
});

test("one stopped trigger resumes on its own, and not while its project is paused", async () => {
  const w = await world();
  const project = await w.t.run((ctx: any) => ctx.db.insert("projects", { user_id: w.me, title: "Quiet", status: "active", created_at: T0, updated_at: T0 }));
  const free = await w.trigger("Free", { run_at: T0 + HOUR });
  const under = await w.trigger("Under a project", { run_at: T0 + 2 * DAY, project_id: project });
  const other = await w.trigger("Left alone", { run_at: T0 + HOUR });
  await w.close(true);
  await w.t.run((ctx: any) => ctx.db.patch(project, { status: "paused" }));
  setSystemTime(new Date(T0 + DAY));
  const resume = (task_id: any) => w.t.mutation(api.agentTasks.resumeTask, { api_token: TOKEN, task_id });
  expect(await resume(free)).toBe(true);
  expect(await resume(under)).toBe(false);
  expect(await w.row(free)).toMatchObject({ status: "scheduled", run_at: T0 + DAY + MIN });
  expect((await w.row(free)).canceled_on_kill_at).toBeUndefined();
  for (const id of [under, other]) expect(await w.row(id)).toMatchObject({ status: "completed", canceled_on_kill_at: T0 });
});

test("resuming a one-time trigger whose message had already reached the session does not send it again", async () => {
  const w = await world();
  const task = await w.trigger("Once", { status: "running", run_at: T0, firing_claimed_at: T0 });
  await w.t.run((ctx: any) => ctx.db.insert("pending_messages", {
    conversation_id: w.conv, from_user_id: w.me, owner_user_id: w.me, origin: "scheduler", status: "delivered", delivered_at: T0, created_at: T0, retry_count: 0,
    content: `<scheduled-task title="Once" task-id="${task}">look</scheduled-task>`,
  }));
  await w.close(true);
  expect(await w.row(task)).toMatchObject({ status: "completed", canceled_on_kill_from: "running" });
  expect(await w.t.mutation(api.agentTasks.resumeTask, { api_token: TOKEN, task_id: task })).toBe(false);
  expect((await w.row(task)).status).toBe("completed");
});
