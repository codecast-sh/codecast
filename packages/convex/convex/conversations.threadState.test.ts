import { describe, expect, test } from "bun:test";
import { setThreadState, getThreadState } from "./conversations";
import { enqueuePendingMessage } from "./pendingMessages";
import { makeFakeDb } from "./testDb";

// The pinned thread state (`cast state`). Two things must hold or the feature
// lies to the reader: a write stamps the message_count it was written at (that
// gap is the whole staleness signal), and an empty write CLEARS rather than
// pinning an empty line.

const RUNNER = "users_runner" as any;
const OWNER = "users_owner" as any;
const STRANGER = "users_stranger" as any;

const CONV = "conversations_1";

function tablesWith(extra: Record<string, unknown> = {}) {
  return {
    conversations: [{
      _id: CONV,
      user_id: RUNNER,
      owner_user_id: OWNER,
      short_id: "abc1234",
      session_id: "s1",
      title: "Auth fix",
      message_count: 42,
      ...extra,
    }],
    managed_sessions: [],
    session_owners: [],
  } as Record<string, any[]>;
}

function ctxAs(db: any, userId: string) {
  return { db, scheduler: { runAfter: async () => {} }, auth: { getUserIdentity: async () => ({ subject: `${userId}|session` }) } } as any;
}

describe("setThreadState", () => {
  test("a write pins the text and stamps when the thread stood there", async () => {
    const tables = tablesWith();
    const db = makeFakeDb(tables);
    const res = await (setThreadState as any)._handler(ctxAs(db, RUNNER), {
      session: "abc1234",
      text: "  Blocked: needs the prod key\n\n\n  Next: deploy  ",
    });

    expect(res.ok).toBe(true);
    expect(res.cleared).toBe(false);
    expect(res.short_id).toBe("abc1234");
    const row = tables.conversations[0] as any;
    // Normalized on the way in, so every reader gets the same text.
    expect(row.thread_state).toBe("Blocked: needs the prod key\n\nNext: deploy");
    expect(row.thread_state_msg_count).toBe(42);
    expect(typeof row.thread_state_at).toBe("number");
  });

  test("a second write replaces the first and reports what it replaced", async () => {
    const tables = tablesWith({ thread_state: "Waiting on CI", thread_state_at: 1, thread_state_msg_count: 3 });
    const db = makeFakeDb(tables);
    const res = await (setThreadState as any)._handler(ctxAs(db, RUNNER), {
      session: "abc1234",
      text: "CI green, deploying",
    });

    expect(res.previous_state).toBe("Waiting on CI");
    expect((tables.conversations[0] as any).thread_state).toBe("CI green, deploying");
    expect((tables.conversations[0] as any).thread_state_msg_count).toBe(42);
  });

  test("the trail the priorities pass reads keeps one row per change: the same words and status again add none", async () => {
    const tables = tablesWith();
    tables.thread_state_events = [];
    const db = makeFakeDb(tables);
    const write = (text: string, status?: string) => (setThreadState as any)._handler(ctxAs(db, RUNNER), { session: "abc1234", text, ...(status ? { status } : {}) });
    await write("Waiting on CI", "dormant");
    await write("Waiting on CI", "dormant");
    expect(tables.thread_state_events).toHaveLength(1);
    await write("Waiting on CI", "blocked");
    await write("CI green", "blocked");
    expect(tables.thread_state_events.map((e: any) => [e.text, e.status])).toEqual([["Waiting on CI", "dormant"], ["Waiting on CI", "blocked"], ["CI green", "blocked"]]);
  });

  test("a station's result is kept whole beside the capped text, and a later write without one drops it", async () => {
    // The line routes on the result; the pin text is display and is capped.
    const tables = tablesWith();
    const db = makeFakeDb(tables);
    const result = JSON.stringify({ outcome: "red", evidence: "e".repeat(2000) });
    await (setThreadState as any)._handler(ctxAs(db, RUNNER), { session: "abc1234", text: "Proven.", status: "done", result });
    expect((tables.conversations[0] as any).thread_state_result).toBe(result);
    const read = await (getThreadState as any)._handler(ctxAs(db, RUNNER), { session: "abc1234" });
    expect(read.result).toBe(result);

    await (setThreadState as any)._handler(ctxAs(db, RUNNER), { session: "abc1234", text: "Working again." });
    expect((tables.conversations[0] as any).thread_state_result).toBeUndefined();
  });

  test("a result that is not json is not stored", async () => {
    const tables = tablesWith();
    const db = makeFakeDb(tables);
    await (setThreadState as any)._handler(ctxAs(db, RUNNER), { session: "abc1234", text: "Proven.", result: "{ cut" });
    expect((tables.conversations[0] as any).thread_state_result).toBeUndefined();
  });

  test("empty text clears the state rather than pinning a blank line", async () => {
    const tables = tablesWith({ thread_state: "Waiting on CI", thread_state_at: 1, thread_state_msg_count: 3 });
    const db = makeFakeDb(tables);
    const res = await (setThreadState as any)._handler(ctxAs(db, RUNNER), { session: "abc1234", text: "   \n " });

    expect(res.cleared).toBe(true);
    expect(res.previous_state).toBe("Waiting on CI");
    const row = tables.conversations[0] as any;
    expect(row.thread_state).toBeUndefined();
    // The provenance goes with it — a stamp without text would read as a state
    // written at message 3 that nobody can see.
    expect(row.thread_state_at).toBeUndefined();
    expect(row.thread_state_msg_count).toBeUndefined();
  });

  test("a write without a status defaults to working — older CLIs stay honest", async () => {
    const tables = tablesWith();
    const db = makeFakeDb(tables);
    const res = await (setThreadState as any)._handler(ctxAs(db, RUNNER), {
      session: "abc1234",
      text: "Waiting on CI",
    });
    expect(res.status).toBe("working");
    expect((tables.conversations[0] as any).thread_state_status).toBe("working");
  });

  test("a declared status is normalized and stored with the text", async () => {
    const tables = tablesWith();
    const db = makeFakeDb(tables);
    const res = await (setThreadState as any)._handler(ctxAs(db, RUNNER), {
      session: "abc1234",
      text: "Shipped the auth fix",
      status: "Complete",
    });
    expect(res.status).toBe("done");
    expect((tables.conversations[0] as any).thread_state_status).toBe("done");
  });

  test("an unrecognized status falls back to working rather than storing junk", async () => {
    const tables = tablesWith();
    const db = makeFakeDb(tables);
    const res = await (setThreadState as any)._handler(ctxAs(db, RUNNER), {
      session: "abc1234",
      text: "Waiting",
      status: "urgent",
    });
    expect(res.status).toBe("working");
  });

  test("clearing drops the status with the text", async () => {
    const tables = tablesWith({
      thread_state: "Waiting on CI",
      thread_state_at: 1,
      thread_state_msg_count: 3,
      thread_state_status: "blocked",
    });
    const db = makeFakeDb(tables);
    await (setThreadState as any)._handler(ctxAs(db, RUNNER), { session: "abc1234", text: "" });
    expect((tables.conversations[0] as any).thread_state_status).toBeUndefined();
  });

  test("clearing a session that had none is a quiet no-op", async () => {
    const tables = tablesWith();
    const db = makeFakeDb(tables);
    const res = await (setThreadState as any)._handler(ctxAs(db, RUNNER), { session: "abc1234" });
    expect(res.cleared).toBe(true);
    expect(res.previous_state).toBeNull();
  });

  test("the second-party owner may write it; a stranger may not", async () => {
    const tables = tablesWith();
    const db = makeFakeDb(tables);
    const res = await (setThreadState as any)._handler(ctxAs(db, OWNER), { session: "abc1234", text: "owner wrote this" });
    expect(res.ok).toBe(true);

    await expect(
      (setThreadState as any)._handler(ctxAs(makeFakeDb(tablesWith()), STRANGER), {
        session: "abc1234",
        text: "stranger",
      }),
    ).rejects.toThrow("No session found");
  });

  test("an overlong state is truncated, not rejected", async () => {
    const tables = tablesWith();
    const db = makeFakeDb(tables);
    await (setThreadState as any)._handler(ctxAs(db, RUNNER), { session: "abc1234", text: "x".repeat(5000) });
    const row = tables.conversations[0] as any;
    expect(row.thread_state.length).toBe(1200);
    expect(row.thread_state.endsWith("…")).toBe(true);
  });
});

// A Done pin from the session driving a plan that still has a step it could
// start is a stall filed as finished (jx76z6r on pl-1143): refused, naming the step.
describe("setThreadState refuses Done while the plan it drives has a ready step", () => {
  const mine = { user_id: RUNNER, workspace: `user:${RUNNER}` };
  const step = (shortId: string, over: Record<string, unknown> = {}) => ({
    _id: `task_${shortId}`, short_id: shortId, title: `Step ${shortId}`, status: "open", priority: "medium",
    source: "agent", plan_id: "plan_1", created_at: 1, updated_at: 1, ...mine, ...over,
  });
  const plan = (status: string, task_ids = ["task_ct-1", "task_ct-2"], over: Record<string, unknown> = {}) =>
    ({ _id: "plan_1", short_id: "pl-1", title: "Plan", status, task_ids, current_session_id: CONV, ...mine, ...over });

  async function declare(opts: { plan?: Record<string, unknown>; tasks?: unknown[]; conv?: Record<string, unknown>; status?: string }) {
    const tables = tablesWith({ active_plan_id: "plan_1", workspace: `user:${RUNNER}`, ...opts.conv });
    Object.assign(tables, {
      users: [{ _id: RUNNER, name: "Runner" }],
      plans: opts.plan ? [opts.plan] : [],
      tasks: opts.tasks ?? [step("ct-1", { status: "done" }), step("ct-2")],
      team_memberships: [], task_comments: [], thread_state_events: [],
    });
    const db = makeFakeDb(tables);
    const run = (setThreadState as any)._handler(ctxAs(db, RUNNER), { session: "abc1234", text: "Study 1 shipped", status: opts.status ?? "done" });
    return { run, row: () => tables.conversations[0] as any };
  }

  test("a ready step refuses the pin and names it; nothing is written", async () => {
    const { run, row } = await declare({ plan: plan("active") });
    const err = await run.catch((e: any) => e);
    expect(err.data).toMatchObject({ code: "CONFLICT" });
    expect(err.data.message).toContain(`pl-1 still has ct-2 ready ("Step ct-2")`);
    expect(err.data.message).toContain("cast task start ct-2");
    expect(err.data.message).toContain("cast plan unbind pl-1");
    expect(err.data.message).not.toContain("pause");
    expect(row().thread_state).toBeUndefined();
  });

  test("a draft plan counts: most plans are worked without being promoted", async () => {
    const { run } = await declare({ plan: plan("draft") });
    expect((await run.catch((e: any) => e)).data?.code).toBe("CONFLICT");
  });

  test("a session bound to the plan that doesn't drive it is done when its own work is", async () => {
    // Starting one step or filing a task under a plan sets active_plan_id too (tasks.ts).
    const { run, row } = await declare({ plan: plan("active", undefined, { current_session_id: "conversations_driver" }) });
    expect((await run).status).toBe("done");
    expect(row().thread_state).toBe("Study 1 shipped");
  });

  test("a session holding only one step's task is done when that step is", async () => {
    const { run } = await declare({ plan: plan("active"), conv: { active_plan_id: undefined, active_task_id: "task_ct-1" } });
    expect((await run).status).toBe("done");
  });

  test("a plan nobody drives holds no one to it", async () => {
    const { run } = await declare({ plan: plan("active", undefined, { current_session_id: undefined }) });
    expect((await run).status).toBe("done");
  });

  test("a paused, finished or abandoned plan lets Done through", async () => {
    for (const status of ["paused", "done", "abandoned"]) {
      const { run, row } = await declare({ plan: plan(status) });
      expect((await run).status).toBe("done");
      expect(row().thread_state).toBe("Study 1 shipped");
    }
  });

  test("no step that could start lets Done through: the rest are finished, dropped or blocked", async () => {
    const tasks = [step("ct-1", { status: "done" }), step("ct-2", { status: "dropped" }), step("ct-3", { blocked_by: ["ct-4"] }), step("ct-4", { status: "in_progress" })];
    const { run } = await declare({ plan: plan("active", tasks.map((t) => t._id)), tasks });
    expect((await run).status).toBe("done");
  });

  test("a worker's Done goes through: its lead owns the plan", async () => {
    const { run } = await declare({ plan: plan("active"), conv: { is_subagent: true } });
    expect((await run).status).toBe("done");
  });

  test("only Done is checked: blocked and working pins go through", async () => {
    for (const status of ["blocked", "working", "dormant"]) {
      const { run } = await declare({ plan: plan("active"), status });
      expect((await run).status).toBe(status);
    }
  });
});

describe("getThreadState", () => {
  test("returns the state with both counts, so a reader can judge staleness", async () => {
    const tables = tablesWith({ thread_state: "Waiting on CI", thread_state_at: 5, thread_state_msg_count: 3, thread_state_status: "blocked" });
    const db = makeFakeDb(tables);
    const res = await (getThreadState as any)._handler(ctxAs(db, RUNNER), { session: "abc1234" });

    expect(res.state).toBe("Waiting on CI");
    expect(res.status).toBe("blocked");
    expect(res.msg_count_at_write).toBe(3);
    expect(res.message_count).toBe(42);
    expect(res.title).toBe("Auth fix");
  });

  test("a session with no state reads as null, not an error", async () => {
    const db = makeFakeDb(tablesWith());
    const res = await (getThreadState as any)._handler(ctxAs(db, RUNNER), { session: "abc1234" });
    expect(res.state).toBeNull();
    expect(res.at).toBeNull();
  });

  test("a teammate reads a team-visible session's state; a session nobody shared stays closed to them", async () => {
    const TEAM = "teams_1" as any;
    const MATE = "users_mate" as any;
    const tables = tablesWith({ team_id: TEAM, is_private: false, thread_state: "Rotating the prod key", thread_state_status: "blocked" });
    tables.team_memberships = [
      { _id: "tm1", user_id: RUNNER, team_id: TEAM, role: "admin", joined_at: 1 },
      { _id: "tm2", user_id: MATE, team_id: TEAM, role: "member", joined_at: 1 },
    ];
    tables.teams = [{ _id: TEAM, name: "Acme" }];
    const res = await (getThreadState as any)._handler(ctxAs(makeFakeDb(tables), MATE), { session: "abc1234" });
    expect(res.state).toBe("Rotating the prod key");
    expect(res.status).toBe("blocked");
    const closed = { ...tables, conversations: [{ ...tables.conversations[0], is_private: true }] };
    await expect((getThreadState as any)._handler(ctxAs(makeFakeDb(closed), MATE), { session: "abc1234" })).rejects.toThrow(/can see in your team/);
  });

  test("a stranger cannot read it", async () => {
    const db = makeFakeDb(tablesWith({ thread_state: "secret" }));
    await expect(
      (getThreadState as any)._handler(ctxAs(db, STRANGER), { session: "abc1234" }),
    ).rejects.toThrow("No session found");
  });

  test("a person's answer takes the pin down but leaves a station's report, dated, for its run", async () => {
    // ct-74240 and ct-61100: a presenter pinned its report, the founder's
    // answer landed before the run read it and took the pin down whole, and
    // the run waited 90 minutes for a report the presenter knew it had given.
    const tables = { ...tablesWith(), pending_messages: [] };
    const db = makeFakeDb(tables);
    const result = JSON.stringify({ recommend: "revise", settled: false });
    await (setThreadState as any)._handler(ctxAs(db, RUNNER), { session: "abc1234", text: "Posted sd-2049.", status: "done", result });
    const pinnedAt = (tables.conversations[0] as any).thread_state_at;
    await enqueuePendingMessage({ db } as any, tables.conversations[0] as any, RUNNER, { content: "Decision: Ship it", human: true });

    const read = await (getThreadState as any)._handler(ctxAs(db, RUNNER), { session: "abc1234" });
    expect(read.state).toBeNull();
    expect(read.status).toBeNull();
    expect(read.result).toBe(result);
    expect(read.at).toBe(pinnedAt);
  });

  test("clearing takes the report down with the pin", async () => {
    const tables = tablesWith();
    const db = makeFakeDb(tables);
    await (setThreadState as any)._handler(ctxAs(db, RUNNER), { session: "abc1234", text: "Proven.", status: "done", result: "{\"outcome\":\"red\"}" });
    await (setThreadState as any)._handler(ctxAs(db, RUNNER), { session: "abc1234", text: "" });
    const read = await (getThreadState as any)._handler(ctxAs(db, RUNNER), { session: "abc1234" });
    expect(read.result).toBeNull();
    expect(read.at).toBeNull();
  });

  test("a probe asking if_exists gets null for a session it cannot see or that has not synced", async () => {
    const db = makeFakeDb(tablesWith({ thread_state: "secret" }));
    expect(await (getThreadState as any)._handler(ctxAs(db, STRANGER), { session: "abc1234", if_exists: true })).toBeNull();
    expect(await (getThreadState as any)._handler(ctxAs(db, RUNNER), { session: "01a14341-cbef-7c30-87b7-e2ccf1f21016", if_exists: true })).toBeNull();
  });
});
