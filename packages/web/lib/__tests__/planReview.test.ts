import { describe, expect, test } from "bun:test";
import {
  PLAN_CHOICE, holdsAnswers, isPlanNote, planAnswerOf, planAnswerPayload, planAnswerRow, planCanRequestChanges, planHasText,
  planAnswerWent, planNotesFate, planNotesKey, planOfInput, planOutcome, planResultCarries, planSendState, planTitle, planWaiting,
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

  test("names the plan's call, so a late answer presses nothing", () => {
    expect(planAnswerPayload("keep", "", "toolu_1")).toBe('{"__cc_poll":true,"keys":["3"],"display":"Start (keep context)","tool_use_id":"toolu_1"}');
    expect(JSON.parse(planAnswerPayload("changes", "n", "toolu_1"))).toEqual({ __cc_poll: true, keys: ["4"], text: formatPlanFeedback("n"), display: "Requested changes", tool_use_id: "toolu_1" });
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
  const live = { exit: true, resulted: false, canAnswer: true, sent: false, current: true };
  test("an exit with no result that the viewer may answer is waiting", () => {
    expect(planWaiting(live)).toBe(true);
  });
  test("each missing condition closes it", () => {
    expect(planWaiting({ ...live, exit: false })).toBe(false);
    expect(planWaiting({ ...live, resulted: true })).toBe(false);
    expect(planWaiting({ ...live, canAnswer: false })).toBe(false);
    expect(planWaiting({ ...live, sent: true })).toBe(false);
  });
  test("a plan the session moved past is not waiting", () => {
    expect(planWaiting({ ...live, current: false })).toBe(false);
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

describe("planOutcome", () => {
  test("is nothing without a result, the first line of one, and 'rejected' for an empty error", () => {
    expect(planOutcome(undefined)).toBeNull();
    expect(planOutcome({ content: "User has approved your plan.\nmore" })).toBe("User has approved your plan.");
    expect(planOutcome({ content: "", is_error: true })).toBe("rejected");
    expect(PLAN_CHOICE.changes).toBe("Requested changes");
  });
});

describe("a plan with nothing to read", () => {
  test("is an empty, blank or cut-off input, and takes no start", () => {
    expect(planHasText(planOfInput("{"))).toBe(false);
    expect(planHasText(planOfInput("{}"))).toBe(false);
    expect(planHasText(planOfInput('{"plan":" \n "}'))).toBe(false);
    expect(planHasText(planOfInput('{"plan":"# Do it"}'))).toBe(true);
  });
});

describe("planAnswerOf", () => {
  test("names the answer a card's own payload makes, and nothing else", () => {
    for (const a of ["clear", "keep", "changes"] as const) expect(planAnswerOf(planAnswerPayload(a, "n"))).toBe(a);
    expect(planAnswerOf(undefined)).toBeNull();
    expect(planAnswerOf("Start (clear context)")).toBeNull();
    expect(planAnswerOf('{"__cc_poll":true,"keys":["2"],"display":"Start (clear context)"}')).toBeNull();
    expect(planAnswerOf('{"__cc_poll":true,"keys":["1"],"display":"Other"}')).toBeNull();
    expect(planAnswerOf("{not json __cc_poll")).toBeNull();
  });
});

describe("planAnswerRow", () => {
  const plan = { _id: "m1", role: "assistant", timestamp: 100_000, tool_calls: [{ id: "call" }] };
  const sent = (answer: "clear" | "keep" | "changes", timestamp: number, over = {}) => ({ _id: `c${timestamp}`, role: "user", content: planAnswerPayload(answer), timestamp, ...over });
  test("is the newest queued answer written after the plan", () => {
    const rows = [sent("changes", 150_000), sent("keep", 200_000)];
    expect(planAnswerRow([plan], rows, "call")).toBe(rows[1]);
  });
  test("one that names its call is matched by that, whatever the clocks say and whichever rows are loaded", () => {
    const named = (id: string, timestamp: number) => ({ ...sent("keep", timestamp), content: planAnswerPayload("keep", "", id) });
    const mine = named("call", 90_000);
    expect(planAnswerRow([plan], [mine, named("newer", 200_000)], "call")).toBe(mine);
    expect(planAnswerRow([plan], [named("older", 200_000)], "call")).toBeUndefined();
    expect(planAnswerRow(undefined, [mine], "call")).toBe(mine);
  });
  test("ignores one written before the plan (an earlier round), other messages, and a plan these rows do not hold", () => {
    expect(planAnswerRow([plan], [sent("changes", 90_000)], "call")).toBeUndefined();
    expect(planAnswerRow([plan], [{ _id: "x", role: "user", content: "hello", timestamp: 200_000 }], "call")).toBeUndefined();
    expect(planAnswerRow([plan], [sent("keep", 200_000)], "other")).toBeUndefined();
    expect(planAnswerRow(undefined, [sent("keep", 200_000)], "call")).toBeUndefined();
    expect(planAnswerRow([plan], undefined, "call")).toBeUndefined();
  });
});

describe("planSendState and planNotesFate", () => {
  test("a queued answer is on its way, refused, or delivered; one that left the queue is delivered only if it went", () => {
    expect(planSendState(undefined, false)).toBe("none");
    expect(planSendState({}, false)).toBe("flight");
    expect(planSendState({ _isFailed: true }, true)).toBe("failed");
    expect(planSendState({ _isSettled: true }, false)).toBe("delivered");
    expect(planSendState(undefined, true)).toBe("delivered");
  });

  test("an answer went when its row was settled or the transcript echoes it, and not because the queue let go of it", () => {
    const sent = { answer: "changes" as const, clientId: "c1" };
    expect(planAnswerWent(undefined, [{ client_id: "c1" }])).toBe(false);
    expect(planAnswerWent(sent, undefined)).toBe(false);
    expect(planAnswerWent(sent, [{ client_id: "c2" }, {}])).toBe(false);
    expect(planAnswerWent(sent, [{ client_id: "c1" }])).toBe(true);
    expect(planAnswerWent({ ...sent, settled: true }, [])).toBe(true);
  });

  test("a note is dropped only by a Request changes that went out, and moves when its plan can take no more", () => {
    const fate = (stale: boolean, sent: "clear" | "keep" | "changes" | null, state: "none" | "flight" | "failed" | "delivered") => planNotesFate({ exit: true, stale, sent, state });
    expect(fate(false, null, "none")).toBe("keep");
    expect(fate(true, null, "none")).toBe("move");
    expect(fate(false, "changes", "flight")).toBe("keep");
    expect(fate(true, "changes", "flight")).toBe("keep");
    expect(fate(false, "changes", "failed")).toBe("keep");
    expect(fate(true, "changes", "failed")).toBe("move");
    expect(fate(true, "changes", "delivered")).toBe("drop");
    expect(fate(false, "clear", "delivered")).toBe("move");
    expect(planNotesFate({ exit: false, stale: true, sent: null, state: "none" })).toBe("keep");
  });

  test("notes the plan's own result holds went out, whatever the queue and the card remember", () => {
    const notes = "> a line\n\ntoo vague";
    const said = { content: `The user rejected it. The user said:\n${formatPlanFeedback(notes).replace(/\n/g, "  \n")}` };
    expect(planResultCarries(said, notes)).toBe(true);
    expect(planResultCarries(said, "> a line\n\nadd tests")).toBe(false);
    expect(planResultCarries({ content: "User has approved your plan." }, notes)).toBe(false);
    expect(planResultCarries(said, " ")).toBe(false);
    expect(planResultCarries(undefined, notes)).toBe(false);
    expect(planNotesFate({ exit: true, stale: true, sent: null, state: "none", carried: true })).toBe("drop");
  });
});
