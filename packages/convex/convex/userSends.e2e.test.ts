import { expect, jest, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { getFunctionName } from "convex/server";
import { dayStartUtc, maybeRecordUserSend, resolveCounterTeam, scheduleUserSend } from "./lib/userSend";
import { makeFakeDb } from "./testDb";
import { record } from "./userSends";

test("transcript sends do not read or write the shared daily counter", async () => {
  const conversation = { _id: "conversations_a", user_id: "users_owner", team_id: "teams_team" } as any;
  const db = makeFakeDb({ conversations: [conversation], user_send_daily: [] });
  const scheduled: Array<{ fn: any; args: any }> = [];
  const ctx = {
    db: { ...db, query() { throw new Error("shared counter read inside transcript transaction"); } },
    scheduler: { async runAfter(_delay: number, fn: any, args: any) { scheduled.push({ fn, args }); } },
  };
  const timestamp = 1_754_000_000_000;
  await Promise.all(Array.from({ length: 20 }, () => scheduleUserSend(ctx, conversation, { role: "user", content: "fix the build" }, timestamp)));
  expect(db._tables.user_send_daily).toHaveLength(0);
  expect(scheduled).toHaveLength(20);
  for (const job of scheduled) {
    expect(getFunctionName(job.fn)).toBe("userSends:record");
    await (record as any)._handler({ db }, job.args);
  }
  expect(db._tables.user_send_daily).toHaveLength(1);
  expect(db._tables.user_send_daily[0]).toMatchObject({ user_id: "users_owner", team_id: "teams_team", day_start: dayStartUtc(timestamp), total: 20 });
  expect(db._tables.user_send_daily[0].hours.reduce((a: number, b: number) => a + b, 0)).toBe(20);
});

test("deferred counting preserves sender and team attribution and excludes machine turns", async () => {
  const conversation = { _id: "conversations_a", user_id: "users_owner" } as any;
  const db = makeFakeDb({ users: [{ _id: "users_owner", active_team_id: "teams_active" }], team_memberships: [{ _id: "team_memberships_1", user_id: "users_owner", team_id: "teams_active" }], conversations: [conversation], user_send_daily: [] });
  const scheduled: any[] = [];
  const ctx = { db, scheduler: { async runAfter(_delay: number, _fn: any, args: any) { scheduled.push(args); } } };
  expect(await scheduleUserSend(ctx, conversation, { role: "assistant", content: "hello" }, 1)).toBe(false);
  expect(await scheduleUserSend(ctx, conversation, { role: "user", content: '<session-message from="jx12345">hello</session-message>' }, 1)).toBe(false);
  expect(await scheduleUserSend(ctx, conversation, { role: "user", content: "Backend B (ct-51438) review fixes: all five of mine fixed." }, 1)).toBe(false);
  expect(await scheduleUserSend(ctx, conversation, { role: "user", content: "hello", from_user_id: "users_sender" as any }, 1)).toBe(true);
  expect(scheduled).toEqual([{ conversation_id: "conversations_a", user_id: "users_sender", words: 1, by_person: false, timestamp: 1 }]);
  await (record as any)._handler({ db }, scheduled[0]);
  expect(db._tables.user_send_daily[0]).toMatchObject({ user_id: "users_sender", team_id: "teams_active", total: 1 });
});

test("historical backfills still increment their counters in the same transaction", async () => {
  const db = makeFakeDb({ user_send_daily: [] });
  const conversation = { user_id: "users_owner", team_id: "teams_team" } as any;
  expect(await maybeRecordUserSend({ db }, conversation, { role: "user", content: "hello" }, 1)).toBe(true);
  expect(db._tables.user_send_daily[0].total).toBe(1);
});

// Sessions a program starts carry its prompts as user turns. The opening
// prompts of a day of headless review runs read as 2.6 million typed words.
test("in a session a program launched, only a message a person queued counts", async () => {
  const launched = [
    { _id: "conversations_spawned", user_id: "users_owner", team_id: "teams_team", spawned_by_conversation_id: "conversations_lead" },
    { _id: "conversations_workflow", user_id: "users_owner", team_id: "teams_team", workflow_run_id: "workflow_runs_a" },
    { _id: "conversations_trigger", user_id: "users_owner", team_id: "teams_team", agent_task_id: "agent_tasks_a" },
    { _id: "conversations_headless", user_id: "users_owner", team_id: "teams_team", cli_flags: "--print" },
    { _id: "conversations_sub", user_id: "users_owner", team_id: "teams_team", parent_conversation_id: "conversations_lead" },
    { _id: "conversations_test_run", user_id: "users_owner", team_id: "teams_team", project_path: "/var/folders/sr/T/codecast-test-cwd-Ou3Jod" },
  ] as any[];
  const db = makeFakeDb({ user_send_daily: [] });
  for (const c of launched) {
    expect(await maybeRecordUserSend({ db }, c, { role: "user", content: "You are reviewing a broker agent's response" }, 1)).toBe(false);
    expect(await maybeRecordUserSend({ db }, c, { role: "user", content: "review the auth half", queued: "program" }, 1)).toBe(false);
  }
  expect(db._tables.user_send_daily).toHaveLength(0);
  expect(await maybeRecordUserSend({ db }, launched[0], { role: "user", content: "also check the tests", queued: "person" }, 1)).toBe(true);
  expect(db._tables.user_send_daily[0]).toMatchObject({ total: 1, words: 4 });
});

test("a message a program queued into a person's own session is not a send", async () => {
  const db = makeFakeDb({ user_send_daily: [] });
  const conversation = { _id: "conversations_a", user_id: "users_owner", team_id: "teams_team" } as any;
  expect(await maybeRecordUserSend({ db }, conversation, { role: "user", content: "pick up where the last run stopped", queued: "program" }, 1)).toBe(false);
  expect(await maybeRecordUserSend({ db }, conversation, { role: "user", content: "pick up where the last run stopped" }, 1)).toBe(true);
});

test("the launch link is read when the send is recorded, after it has landed", async () => {
  const conversation = { _id: "conversations_a", user_id: "users_owner", team_id: "teams_team" } as any;
  const db = makeFakeDb({ conversations: [conversation], user_send_daily: [] });
  const scheduled: Array<{ delay: number; args: any }> = [];
  const ctx = { db, scheduler: { async runAfter(delay: number, _fn: any, args: any) { scheduled.push({ delay, args }); } } };
  expect(await scheduleUserSend(ctx, conversation, { role: "user", content: "build the effort dial" }, 1)).toBe(true);
  expect(scheduled[0].delay).toBeGreaterThanOrEqual(60_000);
  await db.patch("conversations_a", { spawned_by_conversation_id: "conversations_lead" });
  await (record as any)._handler({ db }, scheduled[0].args);
  expect(db._tables.user_send_daily).toHaveLength(0);
});

test("a slash command's body is not typed, a long message after it is", async () => {
  const conversation = { _id: "conversations_a", user_id: "users_owner", team_id: "teams_team" } as any;
  const body = "# Workflow authoring reference\n\n" + "A workflow structures work across many agents. ".repeat(20);
  const db = makeFakeDb({
    conversations: [conversation],
    messages: [
      { _id: "messages_cmd", conversation_id: "conversations_a", role: "user", timestamp: 1000, content: "<command-name>/workflow</command-name><command-args>audit</command-args>" },
      { _id: "messages_body", conversation_id: "conversations_a", role: "user", timestamp: 1000, content: body },
    ],
    user_send_daily: [],
  });
  expect(await maybeRecordUserSend({ db }, conversation, { _id: "messages_body" as any, role: "user", content: body }, 1000)).toBe(false);
  expect(await maybeRecordUserSend({ db }, conversation, { _id: "messages_later" as any, role: "user", content: body }, 60_000)).toBe(true);
});

// A session opened with "/design <ask>" is the person's: its ask is logged and
// counted, the skill body Claude Code writes after it is not.
test("a slash command's ask is logged as the person's send, its body is not", async () => {
  const conversation = { _id: "conversations_a", user_id: "users_owner", team_id: "teams_team" } as any;
  const ask = "/design let's redesign the whole experience of the workouts";
  const body = "Base directory for this skill: /Users/me/.claude/skills/design\n\n# Design\n" + "Align with the user first. ".repeat(20);
  const db = makeFakeDb({
    conversations: [conversation],
    messages: [
      { _id: "messages_cmd", conversation_id: "conversations_a", role: "user", timestamp: 1000, content: ask },
      { _id: "messages_body", conversation_id: "conversations_a", role: "user", timestamp: 1000, content: body },
    ],
    user_send_daily: [],
    user_sends: [],
  });
  expect(await maybeRecordUserSend({ db }, conversation, { _id: "messages_cmd" as any, role: "user", content: ask, queued: "person" }, 1000)).toBe(true);
  expect(await maybeRecordUserSend({ db }, conversation, { _id: "messages_body" as any, role: "user", content: body }, 1000)).toBe(false);
  expect(db._tables.user_sends).toHaveLength(1);
  expect(db._tables.user_sends[0]).toMatchObject({ message_id: "messages_cmd", words: 8, text: ask });
  expect(db._tables.user_send_daily[0]).toMatchObject({ total: 1, words: 8 });
});

// The Prompts page reads the per-send log, one row per counted message.
test("a counted send is logged once with its prompt text; an uncounted one is not", async () => {
  const conversation = { _id: "conversations_a", user_id: "users_owner", team_id: "teams_team" } as any;
  const db = makeFakeDb({
    conversations: [conversation],
    messages: [
      { _id: "messages_typed", conversation_id: "conversations_a", role: "user", timestamp: 1, content: "<system-reminder>x</system-reminder>\nfix the login bug" },
      { _id: "messages_nudge", conversation_id: "conversations_a", role: "user", timestamp: 2, content: "continue" },
    ],
    user_send_daily: [],
    user_sends: [],
  });
  const typed = { _id: "messages_typed" as any, role: "user", content: "<system-reminder>x</system-reminder>\nfix the login bug" };
  expect(await maybeRecordUserSend({ db }, conversation, typed, 1)).toBe(true);
  expect(await maybeRecordUserSend({ db }, conversation, typed, 1)).toBe(true);
  expect(await maybeRecordUserSend({ db }, conversation, { _id: "messages_nudge" as any, role: "user", content: "continue" }, 2)).toBe(false);
  expect(db._tables.user_sends).toHaveLength(1);
  expect(db._tables.user_sends[0]).toMatchObject({ user_id: "users_owner", team_id: "teams_team", message_id: "messages_typed", text: "fix the login bug", clipped: false });
});

// A decision card's answer reaches the session as "Decision: …" queued by
// the person. Writing the answer is typing; picking an option is a tap.
test("decision answers are logged with their question; only a written one counts as typing", async () => {
  const conversation = { _id: "conversations_a", user_id: "users_owner", team_id: "teams_team" } as any;
  const typed = 'Decision: are there no aventon bikes nearby?\n<cast-decision id="session_decisions_typed" question="Book the RadRunner?"/>';
  const picked = 'Decision: Keep it running\n<cast-decision id="session_decisions_picked" question="Pause the eval check?"/>';
  const db = makeFakeDb({
    conversations: [conversation],
    session_decisions: [
      { _id: "session_decisions_typed", status: "answered", answer_text: "are there no aventon bikes nearby?" },
      { _id: "session_decisions_picked", status: "answered", answer_index: 0 },
    ],
    messages: [
      { _id: "messages_typed", conversation_id: "conversations_a", role: "user", timestamp: 1, content: typed },
      { _id: "messages_picked", conversation_id: "conversations_a", role: "user", timestamp: 2, content: picked },
    ],
    user_send_daily: [],
    user_sends: [],
  });
  expect(await maybeRecordUserSend({ db }, conversation, { _id: "messages_typed" as any, role: "user", content: typed, queued: "person" }, 1)).toBe(true);
  expect(await maybeRecordUserSend({ db }, conversation, { _id: "messages_picked" as any, role: "user", content: picked, queued: "person" }, 2)).toBe(false);
  expect(db._tables.user_sends).toHaveLength(2);
  expect(db._tables.user_sends[0]).toMatchObject({ message_id: "messages_typed", text: "are there no aventon bikes nearby?", words: 6, decision: { question: "Book the RadRunner?", picked: false } });
  expect(db._tables.user_sends[1]).toMatchObject({ message_id: "messages_picked", text: "Keep it running", words: 0, decision: { question: "Pause the eval check?", picked: true } });
  // Only the written answer counts as typing.
  expect(db._tables.user_send_daily).toHaveLength(1);
  expect(db._tables.user_send_daily[0]).toMatchObject({ total: 1, words: 6 });
});

test("the team day shows the viewer's own sends and a teammate's only from team-visible sessions", async () => {
  const send = (id: string, user: string, conv: string, text: string) =>
    ({ _id: `user_sends_${id}`, user_id: user, team_id: "teams_t", conversation_id: conv, message_id: `messages_${id}`, timestamp: Date.parse("2026-10-29T15:00:00Z"), words: 1, text, clipped: false });
  const db = makeFakeDb({
    team_memberships: [
      { _id: "m1", team_id: "teams_t", user_id: "users_me", visibility: "full" },
      { _id: "m2", team_id: "teams_t", user_id: "users_mate", visibility: "full" },
    ],
    conversations: [
      { _id: "conversations_mine", user_id: "users_me", team_id: "teams_t", is_private: true, title: "Mine" },
      { _id: "conversations_shared", user_id: "users_mate", team_id: "teams_t", is_private: false, title: "Shared" },
      { _id: "conversations_private", user_id: "users_mate", team_id: "teams_t", is_private: true, title: "Private" },
    ],
    user_sends: [
      send("a", "users_me", "conversations_mine", "my own prompt"),
      send("b", "users_mate", "conversations_shared", "shared prompt"),
      send("c", "users_mate", "conversations_private", "private prompt"),
      send("d", "users_bot", "conversations_shared", "an agent account's send"),
    ],
    users: [{ _id: "users_bot", name: "Senior Bot", is_bot: true }],
  });
  const { teamDay } = await import("./userSends");
  const authCtx = (user: string | null) => ({ db, auth: { getUserIdentity: async () => (user ? { subject: `${user}|session` } : null) } });
  const answer = await (teamDay as any)._handler(authCtx("users_me"), { team_id: "teams_t", date: "2026-10-29", timezone: "UTC" });
  expect(answer.rows.map((r: any) => r.text).sort()).toEqual(["my own prompt", "shared prompt"]);
  expect(answer.rows.find((r: any) => r.text === "shared prompt")).toMatchObject({ _id: "ps:messages_b", session_title: "Shared", date: "2026-10-29" });
  expect(await (teamDay as any)._handler(authCtx("users_stranger"), { team_id: "teams_t", date: "2026-10-29" })).toBeNull();
});

test("a pointer at a team the owner has left attributes the send to no team", async () => {
  const db = makeFakeDb({ users: [{ _id: "users_owner", active_team_id: "teams_left" }], team_memberships: [] });
  expect(await resolveCounterTeam({ db }, { _id: "conversations_1", user_id: "users_owner" } as any)).toBeUndefined();
});

test("a send a person queued is recorded at once; a terminal one waits for launch links", async () => {
  const conversation = { _id: "conversations_a", user_id: "users_owner", team_id: "teams_team" } as any;
  const delays: number[] = [];
  const ctx = { db: makeFakeDb({ conversations: [conversation] }), scheduler: { async runAfter(delay: number) { delays.push(delay); } } };
  await scheduleUserSend(ctx, conversation, { role: "user", content: "from the composer", queued: "person" }, 1);
  await scheduleUserSend(ctx, conversation, { role: "user", content: "typed at the terminal" }, 1);
  expect(delays).toEqual([0, 60_000]);
});

// A /loop wakeup: Claude Code fires the loop's line again as a plain user row,
// tens of ms after a "scheduled_task_fire" system row. The scheduler sent it,
// so it is no send of the person's and opens no turn of theirs.
test("a loop's wakeup is the scheduler's send; the same line typed is the person's", async () => {
  const t = convexTest(schema, allModules);
  const { owner, conv } = await t.run(async (ctx) => {
    const owner = await ctx.db.insert("users", { name: "Owner" } as any);
    const conv = await ctx.db.insert("conversations", { user_id: owner, title: "qa", status: "active", message_count: 0, started_at: 1_000, updated_at: 1_000 } as any);
    return { owner, conv };
  });
  const as = t.withIdentity({ subject: `${owner}|s` });
  const line = "<command-message>loop</command-message>\n<command-name>/loop</command-name>\n<command-args>continue qa</command-args>";
  // A terminal send is recorded a minute later (LAUNCH_LINK_GRACE_MS), so run that minute out.
  const settle = async () => {
    await t.finishAllScheduledFunctions(() => jest.advanceTimersByTime(61_000));
    return t.run(async (ctx) => ({ sends: await ctx.db.query("user_sends").collect(), conv: await ctx.db.get(conv) }));
  };
  jest.useFakeTimers();
  try {
    await as.mutation(api.messages.addMessage, { conversation_id: conv, role: "system", subtype: "scheduled_task_fire", content: "Claude resuming /loop wakeup", timestamp: 500_000 });
    await as.mutation(api.messages.addMessage, { conversation_id: conv, role: "user", content: line, timestamp: 500_030 });
    const fired = await settle();
    expect(fired.sends).toEqual([]);
    expect((fired.conv as any).last_turn_origin).not.toBe("person");

    await as.mutation(api.messages.addMessage, { conversation_id: conv, role: "user", content: line, timestamp: 900_000 });
    const typed = await settle();
    expect(typed.sends).toHaveLength(1);
    expect(typed.sends[0]).toMatchObject({ words: 2, text: "/loop continue qa" });
  } finally {
    jest.useRealTimers();
  }
});
