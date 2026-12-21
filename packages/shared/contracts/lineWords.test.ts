import { describe, expect, test } from "bun:test";
import { deadEndWords, failReasonWords, lineCommentWords, machineDeathOf } from "./lineWords";
import { groundedWords, needsWords } from "./goalsBrief";

describe("the line's notes in plain words (learning-loop.md LL6)", () => {
  test("a station that finished with no route after it", () => {
    expect(failReasonWords("no outgoing edge from prove (outcome success, review_verdict none)", (id) => id === "prove" ? "Prove" : id))
      .toBe("Prove finished, and the flow had no next step for it. The problem is open again.");
    expect(failReasonWords("hand jx79c63 killed after 30m at dissolve"))
      .toBe("Dissolve ran out of time after 30 minutes and was stopped. The problem is open again.");
    expect(lineCommentWords("Workflow failed (hand jx79c63 killed after 30m at dissolve); task returned to open."))
      .toBe("Dissolve ran out of time after 30 minutes and was stopped. The problem is open again.");
    expect(lineCommentWords("The run stopped: hand jx79c63 killed after 30m at dissolve. The problem is open again."))
      .toBe("Dissolve ran out of time after 30 minutes and was stopped. The problem is open again.");
    // The kill note's parenthesis says why: no work for its quiet window, or its station's limit.
    expect(failReasonWords("hand jx79c63 killed after 47m at dissolve (it showed no work for 30m)"))
      .toBe("Dissolve showed no work for 30 minutes and was stopped. The problem is open again.");
    expect(lineCommentWords("The run stopped: hand jx79c63 killed after 47m at dissolve (it showed no work for 30m). The problem is open again."))
      .toBe("Dissolve showed no work for 30 minutes and was stopped. The problem is open again.");
    // A held station (subjectHold.ts) closes the same note with what it held: its words say so, by the station's name.
    expect(failReasonWords("hand jx79c63 killed after 31m at fix_findings (it showed no work for 30m); held unchanged: the change stayed as it was", (id) => id === "fix_findings" ? "Fix findings" : id))
      .toBe("Fix findings waited 31 minutes on a change its session left as it was and did not dispute, and was stopped. The problem is open again.");
    expect(failReasonWords("hand jx79c63 killed after 240m at dissolve (it ran 240m, its station's limit)"))
      .toBe("Dissolve ran out of time after 240 minutes and was stopped. The problem is open again.");
    expect(lineCommentWords("The run stopped: the runner lost its machine. The problem is open again."))
      .toBe("The run stopped: the runner lost its machine. The problem is open again.");
    expect(deadEndWords("Investigate", "failure")).toBe("Investigate failed, and the flow had no next step for it. The problem is open again.");
  });

  test("an old comment reads in today's words and keeps the body under its summary", () => {
    expect(lineCommentWords("Workflow failed (no outgoing edge from prove (outcome success, review_verdict none)); task returned to open.\n\nProve session: jx7"))
      .toBe("Prove finished, and the flow had no next step for it. The problem is open again.\n\nProve session: jx7");
    expect(lineCommentWords("Grounded: goal Agent Quality, code, risk plan, ready."))
      .toBe("Grounded: serves Agent Quality. Needs a code change; the plan should be approved first. Ready to build.");
    expect(lineCommentWords("A person's note.\n\nWith a second paragraph.")).toBe("A person's note.\n\nWith a second paragraph.");
  });

  test("what a problem needs, and the ground note", () => {
    expect(needsWords("code", "plan")).toBe("A code change; the plan should be approved first");
    expect(needsWords("prompt", "low")).toBe("A prompt change");
    expect(groundedWords({ goal_ref: "none", category: "data", risk: "review", readiness: "needs_context" }))
      .toBe("Grounded: serves no goal in the brief. Needs a data fix; the change should be reviewed before it ships. Needs more context first.");
  });
});

describe("a run its machine killed, told from one its work stopped (ct-106765)", () => {
  // The runner's words on Union's line, Dec 12 to 14.
  test("an auth error, a hang, a start that failed, a runner that never started, a checkout gone", () => {
    expect(machineDeathOf("hand jx77sye at build stopped on an auth error before doing the work")).toEqual({ kind: "signed_out", station: "build" });
    expect(machineDeathOf("hand jx78x7q killed after 31m at build (it showed no work for 30m)")).toEqual({ kind: "no_work", station: "build" });
    expect(machineDeathOf("hand jx7aaaa at prove never ran a turn: its session holds no messages and no result")).toEqual({ kind: "no_start", station: "prove" });
    expect(machineDeathOf("hand jx7aaaa at triage could not start: tmux: no server running")).toEqual({ kind: "no_start", station: "triage" });
    expect(machineDeathOf('Critique: design principles: spawn failed: Documents read from or written to the "devices" table changed while this mutation was being run and on every subsequent retry. Another call to this mutation changed the document with ID "vs7dyp9p18tgtpehjmbewbj6jn8gt447". See https://docs.convex.dev/error#1')).toEqual({ kind: "no_start", station: null });
    expect(machineDeathOf("spawn failed")).toEqual({ kind: "no_start", station: null });
    // ct-111637: Implement's spawn shed by the backend's load, retried by the runner and still refused.
    expect(machineDeathOf("Implement: spawn failed: Too many concurrent requests in a short period of time. Spread out your requests out over time or throttle them to avoid errors.")).toEqual({ kind: "no_start", station: null });
    // Every refusal the runner resends as a shed (convexErrors LOAD_SHED) is one the server resumes after.
    expect(machineDeathOf("Implement: spawn failed: Selected isolate was not clean")).toEqual({ kind: "no_start", station: null });
    expect(machineDeathOf('Implement: spawn failed: {"code":"TooManyConcurrentRequests","message":"Your backend is limited to 64 concurrent mutations."}')).toEqual({ kind: "no_start", station: null });
    expect(machineDeathOf("No runner started it: a machine took the run 10 minutes ago and nothing claimed it. Rerun it.")).toEqual({ kind: "no_runner", station: null });
    expect(machineDeathOf("cannot resume on this machine: its checkout /Users/ec2-user/.intern-data/worktrees/cs-mxm1bq7p-kkfl is gone")).toEqual({ kind: "checkout_gone", station: null });
  });

  test("a fan-out is the machine's only when every branch that failed is", () => {
    const signedOut = "Critique: correctness: hand jx78d4p at c_correctness stopped on an auth error before doing the work\nCritique: needs an engineer: hand jx7fh07 at c_intent stopped on an auth error before doing the work";
    expect(machineDeathOf(signedOut)).toEqual({ kind: "signed_out", station: "c_correctness" });
    expect(machineDeathOf("Critique: correctness: hand jx78d4p at c_correctness stopped on an auth error before doing the work\nCritique: reach: failed")).toBeNull();
  });

  test("a time limit, a decision, a cancel, a verdict and a person's stop are the run's own", () => {
    for (const reason of [
      "hand jx71sgd killed after 1440m at build (it ran 1440m, its station's limit)",
      "hand jx7aaaa at build stopped on an safety error before doing the work",
      "hand jx7aaaa at build stopped on an context error before doing the work",
      "spawn failed: @line has started its 40 hands today",
      "Cancelled by user",
      "the runner was stopped (SIGINT) at build",
      "max_visits=12 exceeded on intent_seen",
      "Stopped: Land sent the change back 3 times, the most one run allows, and the last round still found something",
      "no outgoing edge from land__unshipped (outcome failure)",
      "the flow is not valid: land__review's prompt is @change/review.md and no file is there beside the flow",
      "",
      undefined,
    ]) expect(machineDeathOf(reason)).toBeNull();
  });
});
