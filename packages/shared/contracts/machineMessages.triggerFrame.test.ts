import { describe, expect, test } from "bun:test";
import { formatScheduledTask, isTriggerFrameOf, parseScheduledTask, reportedWorkIds, type ScheduledTaskFrame } from "./machineMessages";

describe("the trigger run frame", () => {
  test("a role's run carries its card and the waiting session, and reads back whole", () => {
    const frame: ScheduledTaskFrame = {
      title: "A session under you needs input", task_id: "t1", trigger: "tr-9", event: "session_needs_input",
      role: { handle: "calling", name: "Calling lead", reports_to: "Cam", scope: ["Callers & Call Management", "camerons ideas"], charter: "Keeps the caller team effective.", goals: ["Cost per intro under $250"] },
      waiting: { short_id: "jx7hand", title: "Fix the parser", why: "blocked", since: 5, state: "Which price band?" },
      body: "A session that reports to you is waiting.",
    };
    const text = formatScheduledTask(frame);
    expect(text).toContain("Looks after: Callers & Call Management, camerons ideas");
    expect(parseScheduledTask(text)).toEqual(frame);
  });

  test("a decision that climbed past its silent lead names that lead, and reads back whole", () => {
    const frame: ScheduledTaskFrame = {
      title: "A session under you needs input", task_id: "t1", trigger: "tr-9", event: "session_needs_input",
      role: null,
      waiting: { short_id: "jx7hand", title: "Fix the parser", why: "decision", since: 5, decision: "sd-4", silent_lead: "agent-quality", state: "Ship the fix?" },
      body: "A session that reports to you is waiting.",
    };
    expect(formatScheduledTask(frame)).toContain('silent-lead="agent-quality"');
    expect(parseScheduledTask(formatScheduledTask(frame))).toEqual(frame);
  });

  test("a role with no scope is told it runs its routine; a run with no role has no card", () => {
    const text = formatScheduledTask({ title: "Check X's area", role: { handle: "x", name: "X", reports_to: "Ada", scope: [], goals: [] }, body: "Check." });
    expect(text).toContain("Looks after no area of its own");
    expect(parseScheduledTask(text)?.role).toEqual({ handle: "x", name: "X", reports_to: "Ada", scope: [], goals: [] });
    expect(parseScheduledTask(formatScheduledTask({ title: "T", body: "B" }))?.role).toBeNull();
  });

  test("a worker report carries each settled worker and reads back whole", () => {
    const frame: ScheduledTaskFrame = {
      title: "2 workers settled",
      waiting: null,
      workers: [
        { short_id: "jx75tw6", title: "Call action timing", why: "done", since: 7, state: "Change is on branch call-action-timing" },
        { short_id: "jx7abcd", title: "Audit \"the\" lane", why: "blocked", since: 7, state: "Which lane owns retries?" },
      ],
      role: null,
      body: "Read the result with cast read <id> and act on it.",
    };
    expect(parseScheduledTask(formatScheduledTask(frame))).toEqual(frame);
  });

  test("a wake names the workers it reports on, and a run with none names no work", () => {
    const worker = { title: "Call action timing", why: "done", since: 7, state: "Done" };
    const wake = formatScheduledTask({ title: "2 workers settled", workers: [{ ...worker, short_id: "jx75tw6" }, { ...worker, short_id: "jx7b2kd" }], body: "Read them." });
    expect(reportedWorkIds(wake)).toEqual(["jx75tw6", "jx7b2kd"]);
    expect(reportedWorkIds(formatScheduledTask({ title: "T", body: "B" }))).toEqual([]);
    expect(reportedWorkIds("a person typed this")).toEqual([]);
  });
});

describe("isTriggerFrameOf", () => {
  const plain = (id: string) => `[Codecast Task: Sweep [weekly]]\nTask ID: ${id}\nMode: apply\n\nLook.`;
  const wrapped = (id: string, claim = "") => `<scheduled-task ${claim}title="Sweep" task-id="${id}">\nLook.\n</scheduled-task>`;

  test("this task's frame is recognised in both forms, with a claim attribute, leading noise or a reminder around it", () => {
    expect(isTriggerFrameOf(plain("t1"), "t1")).toBe(true);
    expect(isTriggerFrameOf(wrapped("t1"), "t1")).toBe(true);
    expect(isTriggerFrameOf(wrapped("t1", 'claim-v1="abc" '), "t1")).toBe(true);
    expect(isTriggerFrameOf(`\u0001${plain("t1")}\n<system-reminder>x</system-reminder>`, "t1")).toBe(true);
  });

  test("a title with a bracket or a line break in it does not hide the frame, and does not move it off the start", () => {
    const titled = (title: string, id: string) => `[Codecast Task: ${title}]\nTask ID: ${id}\nMode: apply\n\nLook.`;
    expect(isTriggerFrameOf(titled("Sweep [weekly]\nsecond line", "t1"), "t1")).toBe(true);
    expect(isTriggerFrameOf(titled("Sweep [weekly]\nsecond line", "t2"), "t1")).toBe(false);
    expect(isTriggerFrameOf(`note\n${titled("Sweep\nline", "t1")}`, "t1")).toBe(false);
  });

  test("another task's frame, a frame quoted further down and a message that only names the task are not", () => {
    expect(isTriggerFrameOf(plain("t2"), "t1")).toBe(false);
    expect(isTriggerFrameOf(wrapped("t2"), "t1")).toBe(false);
    expect(isTriggerFrameOf(plain("t11"), "t1")).toBe(false);
    expect(isTriggerFrameOf(`look at this:\n${plain("t1")}`, "t1")).toBe(false);
    expect(isTriggerFrameOf(`<scheduled-task title="x" task-id="t2">\ntask-id="t1"\n</scheduled-task>`, "t1")).toBe(false);
    expect(isTriggerFrameOf("continue", "t1")).toBe(false);
    expect(isTriggerFrameOf(undefined, "t1")).toBe(false);
  });
});
