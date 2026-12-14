import { describe, expect, test } from "bun:test";
import { filerWorksTask, orderTaskSessions, sessionHoldsTask, taskSessionAction, type TaskSessionRead } from "../taskSessionAction";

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

describe("the session that filed a task", () => {
  const followUp = { _id: "t1", status: "open", created_from_conversation: "filer" };
  const read = (over: Partial<TaskSessionRead>) => session({ _id: "filer", live: true, ...over });
  const actionFor = (task: any, reads: Record<string, TaskSessionRead>, ids: string[], originRow?: any) => {
    const filerId = filerWorksTask(task, originRow) ? null : "filer";
    const { sessions } = orderTaskSessions(ids, reads, null, filerId);
    return { sessions, action: taskSessionAction(task, sessions.find((s) => !s.filer)) };
  };

  test("a live filer does not hold a follow-up it only filed: Start shows, and the filer stays as the chip", () => {
    const { sessions, action } = actionFor(followUp, { filer: read({}) }, ["filer"], { active_task: null });
    expect(action).toBe("start");
    expect(sessions[0]).toMatchObject({ _id: "filer", filer: true });
  });
  test("a finished filer of yours is never resumed on a follow-up it only filed", () => {
    expect(actionFor(followUp, { filer: read({ live: false }) }, ["filer"], { active_task: null }).action).toBe("start");
  });
  test("a filer still building a task it moved to review holds it, though bound elsewhere (ct-110166)", () => {
    const task = { ...followUp, status: "in_review" };
    const reads = { filer: read({ updated: 5 }), review: session({ _id: "review", live: false, updated: 9 }) };
    const { sessions, action } = actionFor(task, reads, ["filer", "review"], { active_task: { _id: "other" } });
    expect(action).toBeNull();
    expect(sessions[0]._id).toBe("filer");
  });
  test("an in-progress task's filer holds it too", () => {
    expect(actionFor({ ...followUp, status: "in_progress" }, { filer: read({}) }, ["filer"], { active_task: null }).action).toBeNull();
  });
  test("a filer bound to its open task holds it", () => {
    expect(actionFor(followUp, { filer: read({}) }, ["filer"], { active_task: { _id: "t1" } }).action).toBeNull();
    expect(actionFor({ ...followUp, linked_conversations: [{ _id: "filer", is_owner: true }] }, { filer: read({}) }, ["filer"], undefined).action).toBeNull();
  });
  test("a session working the follow-up leads the chip, ahead of the filer", () => {
    const reads = { filer: read({ updated: 9 }), worker: session({ _id: "worker", live: false, updated: 1 }) };
    const { sessions, action } = actionFor(followUp, reads, ["filer", "worker"], { active_task: null });
    expect(sessions.map((s) => s._id)).toEqual(["worker", "filer"]);
    expect(action).toBe("resume");
  });
});
