import { describe, expect, test } from "bun:test";
import {
  PLAN_CHOICE, holdsAnswers, isPlanNote, planAnswerPayload, planCanRequestChanges, planNotesKey, planOfInput,
  planOutcome, planPlace, planTitle, planWaiting,
} from "../planReview";
import { formatPlanFeedback } from "../quoteFormat";

describe("the plan answer payload", () => {
  // The exact strings the card sent before the rules moved here: the daemon reads them.
  test("start presses its key and says so, with no text", () => {
    expect(planAnswerPayload("clear")).toBe('{"__cc_poll":true,"keys":["1"],"display":"Start (clear context)"}');
    expect(planAnswerPayload("keep")).toBe('{"__cc_poll":true,"keys":["3"],"display":"Start (keep context)"}');
  });

  test("request changes presses 4 with the notes framed as the rejection", () => {
    expect(planAnswerPayload("changes", "> a line\n\nwrong")).toBe(
      JSON.stringify({ __cc_poll: true, keys: ["4"], text: formatPlanFeedback("> a line\n\nwrong"), display: "Requested changes" }),
    );
    expect(JSON.parse(planAnswerPayload("changes")).text).toContain("Plan changes requested.");
  });
});

describe("a plan's notes", () => {
  test("sit under the message's own key plus #plan, and only those are the plan's", () => {
    expect(planNotesKey("m1")).toBe("m1#plan");
    expect(isPlanNote({ messageId: "m1#plan" })).toBe(true);
    expect(isPlanNote({ messageId: "m1" })).toBe(false);
    expect(isPlanNote({ messageId: "" })).toBe(false);
  });
});

test("holdsAnswers: a row with a plan or a question is pressed inside, any other is one element", () => {
  expect(holdsAnswers([{ name: "Bash" }, { name: "ExitPlanMode" }])).toBe(true);
  expect(holdsAnswers([{ name: "AskUserQuestion" }])).toBe(true);
  expect(holdsAnswers([{ name: "EnterPlanMode" }, { name: "Bash" }])).toBe(false);
  expect(holdsAnswers(undefined)).toBe(false);
});

describe("planWaiting", () => {
  const live = { exit: true, resulted: false, canAnswer: true, sent: false };
  test("an exit with no result that the viewer may answer is waiting", () => {
    expect(planWaiting(live)).toBe(true);
  });
  test("each missing condition closes it", () => {
    expect(planWaiting({ ...live, exit: false })).toBe(false);
    expect(planWaiting({ ...live, resulted: true })).toBe(false);
    expect(planWaiting({ ...live, canAnswer: false })).toBe(false);
    expect(planWaiting({ ...live, sent: true })).toBe(false);
  });
  test("a plan the session moved past is not waiting; the web, which does not say, keeps it so", () => {
    expect(planWaiting({ ...live, current: false })).toBe(false);
    expect(planWaiting({ ...live, current: true })).toBe(true);
  });
});

describe("planCanRequestChanges", () => {
  test("a plan that can be quoted needs a note first; one that cannot is always open", () => {
    expect(planCanRequestChanges(true, 0)).toBe(false);
    expect(planCanRequestChanges(true, 2)).toBe(true);
    expect(planCanRequestChanges(false, 0)).toBe(true);
  });
});

describe("planOfInput and planTitle", () => {
  test("read the plan and its first heading, else its first line", () => {
    expect(planOfInput('{"plan":"# Ship it\\n\\nbody"}')).toBe("# Ship it\n\nbody");
    expect(planOfInput("{")).toBe("");
    expect(planOfInput('{"plan":3}')).toBe("");
    expect(planTitle("intro\n\n## Retry webhooks\n\nx")).toBe("Retry webhooks");
    expect(planTitle("\n  first line\nsecond")).toBe("first line");
    expect(planTitle("")).toBeUndefined();
  });
});

describe("planPlace", () => {
  const asst = (id?: string) => ({ role: "assistant", tool_calls: id ? [{ id }] : null });
  const user = { role: "user" };
  test("the last thing the agent wrote is current, whatever the person or the system wrote after it", () => {
    expect(planPlace([asst("a"), asst("plan")], "plan")).toBe("current");
    expect(planPlace([asst("plan"), user, { role: "system" }], "plan")).toBe("current");
  });
  test("a plan is passed once the agent writes again: another plan, a question, or only words", () => {
    expect(planPlace([asst("plan"), asst("plan-2")], "plan")).toBe("passed");
    expect(planPlace([asst("plan"), user, asst("question")], "plan")).toBe("passed");
    expect(planPlace([asst("plan"), asst()], "plan")).toBe("passed");
  });
  test("a plan these rows do not hold is unknown", () => {
    expect(planPlace([asst("a"), asst("b")], "plan")).toBe("unknown");
    expect(planPlace(undefined, "plan")).toBe("unknown");
  });
});

describe("planOutcome", () => {
  test("is nothing without a result, the first line of one, and 'rejected' for an empty error", () => {
    expect(planOutcome(undefined)).toBeNull();
    expect(planOutcome({ content: "User has approved your plan.\nmore" })).toBe("User has approved your plan.");
    expect(planOutcome({ content: "", is_error: true })).toBe("rejected");
    expect(PLAN_CHOICE.changes).toBe("Requested changes");
  });
});
