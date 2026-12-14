import { describe, expect, test } from "bun:test";
import { orderTaskSessions, sessionHoldsTask, taskSessionAction, workingSessionIds, type TaskSessionRead } from "../taskSessionAction";

const open = { status: "open" };
const session = (over: Partial<TaskSessionRead>): TaskSessionRead => ({ _id: "c1", live: false, updated: 1, own: true, messages: 12, ...over });

describe("taskSessionAction", () => {
  test("a task nobody has worked starts a session", () => {
    expect(taskSessionAction(open, null)).toBe("start");
  });
  test("a live session holds the task: no press", () => {
    expect(taskSessionAction(open, session({ live: true }))).toBeNull();
  });
  test("the viewer's finished session resumes", () => {
    expect(taskSessionAction(open, session({}))).toBe("resume");
  });
  test("a teammate's finished session cannot be resumed, so a new one starts", () => {
    expect(taskSessionAction(open, session({ own: false }))).toBe("start");
  });
  test("a session that never ran has nothing to resume", () => {
    expect(taskSessionAction(open, session({ messages: 0 }))).toBe("start");
  });
  test("done, dropped and line-problem tasks take neither", () => {
    expect(taskSessionAction({ status: "done" }, null)).toBeNull();
    expect(taskSessionAction({ status: "dropped" }, null)).toBeNull();
    expect(taskSessionAction({ status: "open", cause: { kind: "x" } }, null)).toBeNull();
  });
});

describe("orderTaskSessions", () => {
  test("a session the viewer cannot see neither shows nor holds the task, so Start shows", () => {
    // The store's stale copy of a teammate's private session said "active";
    // the probe reports it hidden, and it must not count as live.
    const { sessions, settled } = orderTaskSessions(["c1"], { c1: session({ live: false, own: false, hidden: true }) }, null);
    expect(settled).toBe(true);
    expect(sessions).toEqual([]);
    expect(taskSessionAction(open, sessions[0])).toBe("start");
  });
  test("waits until every session is read", () => {
    expect(orderTaskSessions(["c1", "c2"], { c1: session({}) }, null).settled).toBe(false);
  });
  test("live first, then most recent", () => {
    const { sessions } = orderTaskSessions(["a", "b", "c"], {
      a: session({ _id: "a", updated: 3 }),
      b: session({ _id: "b", updated: 1, live: true }),
      c: session({ _id: "c", updated: 5 }),
    }, null);
    expect(sessions.map((s) => s._id)).toEqual(["b", "c", "a"]);
  });
  test("the session just started leads, live, before its row arrives", () => {
    const { sessions, settled } = orderTaskSessions(["new", "a"], { a: session({ _id: "a", updated: 9 }) }, "new");
    expect(settled).toBe(true);
    expect(sessions[0]).toMatchObject({ _id: "new", live: true });
    expect(taskSessionAction(open, sessions[0])).toBeNull();
  });
});

describe("sessionHoldsTask", () => {
  const now = Date.UTC(2026, 11, 13);
  const day = 24 * 60 * 60 * 1000;
  test("an active session, even asleep for days, holds the task", () => {
    expect(sessionHoldsTask("active", now - 5 * day, now)).toBe(true);
  });
  test("an 'active' session untouched for months never closed: it holds nothing (ct-44280)", () => {
    expect(sessionHoldsTask("active", now - 115 * day, now)).toBe(false);
  });
  test("a running session whose row has no timestamp yet (the store's seed) holds the task", () => {
    expect(sessionHoldsTask("active", 0, now)).toBe(true);
    expect(sessionHoldsTask("active", undefined, now)).toBe(true);
  });
  test("a finished session holds nothing", () => {
    expect(sessionHoldsTask("completed", now, now)).toBe(false);
  });
});

describe("workingSessionIds", () => {
  const task = { _id: "t1", conversation_ids: ["filer", "worker"], created_from_conversation: "filer" };
  test("the session that filed a follow-up does not work it, so it neither holds nor resumes it", () => {
    expect(workingSessionIds(task, { active_task: null })).toEqual(["worker"]);
    expect(workingSessionIds({ ...task, conversation_ids: ["filer"] }, { active_task: { _id: "other" } })).toEqual([]);
  });
  test("a live filer not bound to the task leaves Start on its follow-up", () => {
    const ids = workingSessionIds({ ...task, conversation_ids: ["filer"] }, { active_task: null });
    const { sessions } = orderTaskSessions(ids, { filer: session({ _id: "filer", live: true }) }, null);
    expect(taskSessionAction(open, sessions[0])).toBe("start");
  });
  test("the filer counts once it took the task on", () => {
    expect(workingSessionIds(task, { active_task: { _id: "t1" } })).toEqual(["filer", "worker"]);
    expect(workingSessionIds({ ...task, linked_conversations: [{ _id: "filer", is_owner: true }] }, undefined)).toEqual(["filer", "worker"]);
  });
});
