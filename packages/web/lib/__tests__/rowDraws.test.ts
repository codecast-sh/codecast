import { expect, test } from "bun:test";
import { drawnTeammateParts, drawnWorkflowEvent, systemRowDraws, userRowDraws } from "../rowDraws";

const row = (content: string, over = {}) => ({ _id: "m", role: "user", timestamp: 1, content, ...over }) as any;

test("a system line draws when it has words or a card of its own", () => {
  expect(systemRowDraws("", "informational")).toBe(false);
  expect(systemRowDraws("<b> </b>\u001b[0m", "informational")).toBe(false);
  expect(systemRowDraws("Status changed", "informational")).toBe(true);
  expect(systemRowDraws("", "compact_boundary")).toBe(true);
  expect(systemRowDraws("<command-name>/clear</command-name>", "local_command")).toBe(true);
  expect(systemRowDraws("<x></x>", "stop_hook_summary")).toBe(true);
  expect(systemRowDraws("", "commit")).toBe(false);
});

test("a run at hand stands for its steps, never for its start, its gate or another run", () => {
  const event = (wf: string) => JSON.stringify({ __wf: wf });
  for (const wf of ["node_start", "node_done", "node_failed"]) {
    expect(drawnWorkflowEvent(event(wf), false)).not.toBeNull();
    expect(drawnWorkflowEvent(event(wf), true)).toBeNull();
  }
  for (const wf of ["started", "gate", "workflow_run"]) expect(drawnWorkflowEvent(event(wf), true)).not.toBeNull();
  for (const content of [event("something_new"), "null", "not json"]) expect(drawnWorkflowEvent(content, false)).toBeNull();
});

test("a hosted conversation hides a plain interrupt and keeps a stop", () => {
  expect(userRowDraws(row("x"), { kind: "interrupt", tone: "sky" }, "codecast")).toBe(false);
  expect(userRowDraws(row("x"), { kind: "interrupt", tone: "amber" }, "codecast")).toBe(true);
  expect(userRowDraws(row("x"), { kind: "interrupt", tone: "sky" }, "claude")).toBe(true);
});

test("a user row with nothing readable in it draws nothing", () => {
  expect(userRowDraws(row("<task-notification>cut off"), { kind: "task_notification" }, "claude")).toBe(false);
  expect(userRowDraws(row(" "), { kind: "normal" }, "claude")).toBe(false);
  expect(userRowDraws(row("", { images: [{ media_type: "image/png" }] }), { kind: "normal" }, "claude")).toBe(true);
  expect(drawnTeammateParts("Another Claude session sent a message:")).toEqual([]);
});
