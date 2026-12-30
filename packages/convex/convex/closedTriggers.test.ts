// A session is closed, then a message brings it back: what happens to its
// triggers and what it is told. Driven through the real close (killSession),
// the real send and the real `cast trigger` functions.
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
    close: () => t.run((ctx: any) => killConversation(ctx, ids.me, { conversation_id: ids.conv, mark_completed: true })),
    send: (content: string, fields: Record<string, unknown> = {}) =>
      t.run(async (ctx: any) => { await enqueuePendingMessage(ctx, await ctx.db.get(ids.conv), ids.me, { content, ...fields }); }),
    /** What the session reads, in the order it reads it. */
    queue: async () => ((await t.run((ctx: any) => ctx.db.query("pending_messages").collect())) as any[])
      .filter((m) => m.status === "pending").sort(byQueueOrder).map((m) => m.content as string),
  };
}

describe("a message to a closed session", () => {
  test("arms what is still ahead, leaves a passed one-time check stopped, and says both first", async () => {
    const w = await world();
    const daily = await w.trigger("Daily check", { schedule_type: "recurring", interval_ms: DAY, run_at: T0 + 2 * HOUR });
    const ahead = await w.trigger("Check on Jan 5", { run_at: T0 + 8 * DAY });
    const passed = await w.trigger("Check the release", { run_at: T0 + HOUR });
    const event = await w.trigger("On a red check", { schedule_type: "event", event_filter: { event_type: "ci_failed" } });
    const held = await w.trigger("Held by hand", { schedule_type: "recurring", interval_ms: HOUR, run_at: T0 + MIN, status: "paused" });
    const finished = await w.trigger("Ran long ago", { status: "completed", run_at: T0 - DAY, run_count: 1 });
    await w.close();
    expect((await w.row(daily)).status).toBe("completed");

    setSystemTime(new Date(T0 + 46 * HOUR));
    await w.send("Are you there?", { human: true });

    // The daily one keeps its time of day and does not run at once.
    expect(await w.row(daily)).toMatchObject({ status: "scheduled", run_at: T0 + 2 * HOUR + 2 * DAY });
    expect(await w.row(ahead)).toMatchObject({ status: "scheduled", run_at: T0 + 8 * DAY });
    expect((await w.row(event)).status).toBe("scheduled");
    expect((await w.row(event)).run_at).toBeUndefined();
    expect((await w.row(held)).status).toBe("paused");
    expect(await w.row(passed)).toMatchObject({ status: "completed", canceled_on_kill_at: T0 });
    expect((await w.row(finished)).status).toBe("completed");

    const [note, message, ...rest] = await w.queue();
    expect(rest).toEqual([]);
    expect(message).toBe("Are you there?");
    expect(note).toContain("closed at 2026-12-28 02:53 UTC");
    const [armed, stopped] = [note.slice(note.indexOf("Armed again"), note.indexOf("Paused again")), note.slice(note.indexOf("Still stopped"))];
    expect(armed).toContain('tr-1 "Daily check", next 2026-12-30 04:53 UTC');
    expect(armed).toContain('tr-2 "Check on Jan 5"');
    expect(armed).toContain("tr-4");
    expect(stopped).toContain('tr-3 "Check the release", was due 2026-12-28 03:53 UTC');
    expect(stopped).toContain("cast trigger resume tr-3");
    expect(note).not.toContain("Ran long ago");

    // Told once, not with every message.
    await w.send("And now?", { human: true });
    expect((await w.queue()).filter((m) => m.includes("tr-3")).length).toBe(1);
  });

  test("the command in the note arms the passed one", async () => {
    const w = await world();
    const passed = await w.trigger("Check the release", { run_at: T0 + HOUR });
    await w.close();
    setSystemTime(new Date(T0 + DAY));
    await w.send("hello");
    expect(await w.t.mutation(api.agentTasks.resumeTask, { api_token: TOKEN, task_id: passed })).toBe(true);
    const row = await w.row(passed);
    expect(row).toMatchObject({ status: "scheduled", run_at: T0 + DAY + MIN });
    expect(row.canceled_on_kill_at).toBeUndefined();
  });

  test("a machine wake arms nothing and says nothing; the next message does", async () => {
    const w = await world();
    const daily = await w.trigger("Daily check", { schedule_type: "recurring", interval_ms: DAY, run_at: T0 + HOUR });
    await w.close();
    setSystemTime(new Date(T0 + 3 * HOUR));
    await w.send("Run outcome", { origin: "scheduler" });
    expect((await w.row(w.conv)).inbox_killed_at).toBeUndefined();
    expect((await w.row(daily)).status).toBe("completed");
    expect(await w.queue()).toEqual(["Run outcome"]);

    await w.send("A real message");
    expect((await w.row(daily)).status).toBe("scheduled");
    const queue = await w.queue();
    expect(queue.some((m) => m.includes("closed at 2026-12-28 02:53 UTC") && m.includes("tr-1"))).toBe(true);
    expect((await w.row(w.conv)).triggers_stopped_at).toBeUndefined();
  });

  test("a delivery that was under way at the close does not undo it", async () => {
    const w = await world();
    const daily = await w.trigger("Daily check", { schedule_type: "recurring", interval_ms: DAY, run_at: T0 + HOUR });
    await w.close();
    await w.t.run(async (ctx: any) => {
      await ctx.db.patch(w.conv, { owner_device_id: "mac" });
      const id = await ctx.db.insert("pending_messages", { conversation_id: w.conv, from_user_id: w.me, owner_user_id: w.me, content: "sent before", status: "pending", created_at: T0 - 1, retry_count: 0 });
      expect((await updatePendingMessageStatusForDaemon(ctx, id, w.me, "mac", { status: "delivered", delivered_at: T0 })).updated).toBe(true);
    });
    expect((await w.row(w.conv)).inbox_killed_at).toBeUndefined();
    expect((await w.row(daily)).status).toBe("completed");
    await w.send("A new message");
    expect((await w.row(daily)).status).toBe("scheduled");
  });

  test("a close that stopped nothing says nothing", async () => {
    const w = await world();
    await w.close();
    await w.send("hello");
    expect(await w.queue()).toEqual(["hello"]);
  });

  test("a second close names only what it stopped itself", async () => {
    const w = await world();
    await w.trigger("First", { run_at: T0 + HOUR });
    await w.close();
    setSystemTime(new Date(T0 + 2 * HOUR));
    await w.send("one");
    await w.trigger("Second", { run_at: T0 + 3 * HOUR });
    await w.close();
    setSystemTime(new Date(T0 + 4 * HOUR));
    await w.send("two");
    const note = (await w.queue()).at(-2)!;
    expect(note).toContain("Second");
    expect(note).not.toContain("First");
  });
});

// Each way a session ends writes its own stamps (a run's end writes the kill
// marker alone, `cast kill` and a cascade a dismissal too), and each way back
// has its own check of them. Every pair has to bring the triggers back.
describe("every ending, every way back", () => {
  type World = Awaited<ReturnType<typeof world>>;
  const cast = (w: World, action: "kill" | "undismiss") =>
    w.t.mutation(api.conversations.cliSetSessionVisibility, { session: String(w.conv), action, api_token: TOKEN });
  const endings: Record<string, (w: World) => Promise<unknown>> = {
    "cast kill": (w) => cast(w, "kill"),
    "the web's kill": (w) => w.close(),
    "its run ending": (w) => w.t.run((ctx: any) => killConversation(ctx, w.me, { conversation_id: w.conv, mark_completed: true }, { cause: "station_ended", keepWorkspace: true, by: { run_id: "run" } })),
    "its lead's kill": (w) => w.t.run(async (ctx: any) => {
      const lead = await ctx.db.insert("conversations", { user_id: w.me, agent_type: "claude_code", session_id: "lead", title: "Lead", status: "active", message_count: 5, started_at: T0, updated_at: T0 });
      await ctx.db.patch(w.conv, { parent_conversation_id: lead, is_subagent: true });
      await killConversation(ctx, w.me, { conversation_id: lead, mark_completed: true });
    }),
  };
  const waysBack: Record<string, (w: World) => Promise<unknown>> = {
    "a message": (w) => w.send("back to work"),
    "cast restore": (w) => cast(w, "undismiss"),
    // What the store's restoreSession writes.
    "the web's restore": (w) => w.t.run((ctx: any) => applyPatches(ctx, w.me, {
      conversations: { [w.conv]: { inbox_dismissed_at: null, inbox_stashed_at: null, inbox_snoozed_until: null, inbox_killed_at: null } },
    })),
  };
  for (const [ending, end] of Object.entries(endings)) for (const [way, comeBack] of Object.entries(waysBack)) {
    test(`${ending}, then ${way}`, async () => {
      const w = await world();
      const daily = await w.trigger("Daily check", { schedule_type: "recurring", interval_ms: DAY, run_at: T0 + HOUR });
      const ahead = await w.trigger("Check later", { run_at: T0 + 2 * DAY });
      await end(w);
      expect(await w.row(daily)).toMatchObject({ status: "completed", canceled_on_kill_at: T0 });
      setSystemTime(new Date(T0 + 2 * HOUR));
      await comeBack(w);
      expect((await w.row(w.conv)).inbox_killed_at).toBeUndefined();
      const [d, a] = [await w.row(daily), await w.row(ahead)];
      expect([d.status, d.run_at, d.canceled_on_kill_at]).toEqual(["scheduled", T0 + HOUR + DAY, undefined]);
      expect([a.status, a.run_at, a.canceled_on_kill_at]).toEqual(["scheduled", T0 + 2 * DAY, undefined]);
    });
  }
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
