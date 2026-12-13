import { describe, expect, test } from "bun:test";
import { taskSessionAction, type TaskSessionRead } from "../taskSessionAction";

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
