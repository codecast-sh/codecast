import { test, expect, describe } from "bun:test";
import { threadStateRows } from "@codecast/shared/contracts";
import { compactAge, declaredOfPlacement, declaredOfWorkState, sessionNeedWord, threadStateAskItems, threadStateView, waitedFor } from "./threadState";

const NOW = 1_700_000_000_000;

test("waitedFor says how long in one unit, and just now under a minute", () => {
  expect(waitedFor(0, (5 * 60 + 1) * 60_000)).toBe("for 5h");
  expect(waitedFor(0, 25 * 60_000)).toBe("for 25m");
  expect(waitedFor(0, 10_000)).toBe("just now");
});

describe("compactAge", () => {
  test("reads compactly across the scale", () => {
    expect(compactAge(10_000)).toBe("just now");
    expect(compactAge(4 * 60_000)).toBe("4m");
    expect(compactAge(3 * 3_600_000)).toBe("3h");
    expect(compactAge(50 * 3_600_000)).toBe("2d");
  });
});

describe("threadStateView", () => {
  test("no state yields null", () => {
    expect(threadStateView(null, 10, NOW)).toBeNull();
    expect(threadStateView({ thread_state: "   " }, 10, NOW)).toBeNull();
  });

  test("headline and provenance for a fresh state", () => {
    const v = threadStateView(
      {
        thread_state: "Blocked: needs the prod key\nNext: deploy once it lands",
        thread_state_at: NOW - 4 * 60_000,
        thread_state_msg_count: 40,
      },
      43,
      NOW,
    )!;
    expect(v.headline).toBe("Blocked: needs the prod key");
    expect(v.freshness).toBe("fresh");
    expect(v.provenance).toBe("4m ago · 3 messages since");
  });

  test("a state written at the current message count shows only its age", () => {
    const v = threadStateView(
      { thread_state: "Waiting on CI", thread_state_at: NOW - 60_000, thread_state_msg_count: 12 },
      12,
      NOW,
    )!;
    expect(v.provenance).toBe("1m ago");
    expect(v.messagesSince).toBe(0);
  });

  test("a far-behind state is hidden, not shown stale", () => {
    const v = threadStateView(
      { thread_state: "Waiting on CI", thread_state_at: NOW - 60_000, thread_state_msg_count: 0 },
      400,
      NOW,
    );
    expect(v).toBeNull();
  });

  test("a state parked for days stays, dimmed with its age", () => {
    const v = threadStateView(
      { thread_state: "Waiting on CI", thread_state_at: NOW - 3 * 24 * 60 * 60_000, thread_state_msg_count: 0 },
      0,
      NOW,
    )!;
    expect(v.freshness).toBe("aging");
    expect(v.age).toBe("3d ago");
  });

  test("a done session's pin still shows days later", () => {
    const v = threadStateView(
      { thread_state: "Answered: gray compact rows mean nothing for you", thread_state_status: "done", thread_state_at: NOW - 53 * 3_600_000, thread_state_msg_count: 56 },
      59,
      NOW,
    )!;
    expect(v.headline).toBe("Answered: gray compact rows mean nothing for you");
    expect(v.status).toBe("done");
  });

  test("the header stamp is just the age while fresh, the gap only once aging", () => {
    const fresh = threadStateView(
      { thread_state: "Waiting on CI", thread_state_at: NOW - 60 * 60_000, thread_state_msg_count: 40 },
      45,
      NOW,
    )!;
    expect(fresh.stamp).toBe("1h");
    const aging = threadStateView(
      { thread_state: "Waiting on CI", thread_state_at: NOW - 4 * 3_600_000, thread_state_msg_count: 0 },
      64,
      NOW,
    )!;
    expect(aging.freshness).toBe("aging");
    expect(aging.stamp).toBe("4h · 64 new messages");
    const quiet = threadStateView(
      { thread_state: "Waiting on CI", thread_state_at: NOW - 15 * 3_600_000, thread_state_msg_count: 10 },
      12,
      NOW,
    )!;
    expect(quiet.freshness).toBe("aging");
    expect(quiet.stamp).toBe("15h");
  });

  test("rows and the card line come from the shared parser", () => {
    const v = threadStateView(
      {
        thread_state: "Release is waiting on a signing key\nYou: add it to the repo secrets\nDone: build green",
        thread_state_at: NOW - 60_000,
        thread_state_msg_count: 3,
      },
      3,
      NOW,
    )!;
    expect(v.rows.map((r) => r.label)).toEqual(["You", "Done"]);
    expect(v.cardLine).toBe("add it to the repo secrets");
  });

  test("a row with no write-time count claims no gap", () => {
    const v = threadStateView(
      { thread_state: "Waiting on CI", thread_state_at: NOW - 60_000 },
      400,
      NOW,
    )!;
    expect(v.messagesSince).toBeNull();
    expect(v.provenance).toBe("1m ago");
  });
});

// The inbox owns who acts next. A surface that knows where the row files
// passes it, and a pin claim the placement overrules shows no status: jx75e8s
// sat under Needs You wearing "Dormant" after a wake turn left its pin stale.
// Every surface reads its card line here, so a done pin the settle classifier
// overruled (it files under Needs You) shows the classifier's line everywhere.
test("threadStateView: an overruled done pin's card line is the classifier's", () => {
  const pin = { thread_state: "Found the classes; all done", thread_state_at: NOW - 60_000, thread_state_msg_count: 10, thread_state_status: "done" };
  expect(threadStateView({ ...pin, settle_verdict: "needs_input", idle_summary: "Choose whether to run the class search" }, 10, NOW)!.cardLine).toBe("Choose whether to run the class search");
  // The headline written after the settle never replaces the ask.
  const asked = { settle_verdict: "needs_input", settle_ask: { need: "decision" as const, text: "Choose whether to run the class search" }, idle_summary: "Class search findings" };
  expect(threadStateView({ ...pin, ...asked }, 10, NOW)!.cardLine).toBe("Choose whether to run the class search");
  expect(sessionNeedWord(asked)).toBe("Decision");
  // A blocked pin with no "You:" line shows the ask under Needs You, and its own line wins when it has one.
  const blocked = { ...pin, thread_state_status: "blocked" };
  expect(threadStateView({ ...blocked, ...asked }, 10, NOW, "blocked")!.cardLine).toBe("Choose whether to run the class search");
  expect(threadStateView({ ...blocked, ...asked, thread_state: "Search is ready\nYou: approve the run" }, 10, NOW, "blocked")!.cardLine).toContain("approve the run");
  expect(threadStateView({ ...pin, settle_verdict: "done", idle_summary: "Found them" }, 10, NOW)!.cardLine).toContain("Found the classes");
  // No classifier line to show: the pin's line stays rather than nothing.
  expect(threadStateView({ ...pin, settle_verdict: "needs_input" }, 10, NOW)!.cardLine).toContain("Found the classes");
  expect(threadStateView({ ...pin, thread_state_status: "blocked", settle_verdict: "needs_input", idle_summary: "x" }, 10, NOW)!.cardLine).toContain("Found the classes");
});

describe("threadStateView: the placement overrules the declared status", () => {
  const pin = (status: string) => ({
    thread_state: "Waiting on typecheck",
    thread_state_at: NOW - 4 * 60_000,
    thread_state_msg_count: 160,
    thread_state_status: status,
  });

  test("a status the placement agrees with stands", () => {
    expect(threadStateView(pin("dormant"), 165, NOW, "dormant")!.status).toBe("dormant");
    expect(threadStateView(pin("blocked"), 165, NOW, "blocked")!.status).toBe("blocked");
  });

  test("a status the placement files elsewhere shows none, and the line stays", () => {
    const v = threadStateView(pin("dormant"), 165, NOW, "blocked")!;
    expect(v.status).toBeNull();
    expect(v.headline).toBe("Waiting on typecheck");
    expect(threadStateView(pin("done"), 165, NOW, "dormant")!.status).toBeNull();
    expect(threadStateView(pin("dormant"), 165, NOW, null)!.status).toBeNull();
  });

  test("with no placement passed, the declared status stands", () => {
    expect(threadStateView(pin("dormant"), 165, NOW)!.status).toBe("dormant");
  });

  test("each placement maps to the status its section stands for", () => {
    expect(declaredOfWorkState("needs_input")).toBe("blocked");
    expect(declaredOfWorkState("dormant")).toBe("dormant");
    expect(declaredOfWorkState("done")).toBe("done");
    expect(declaredOfWorkState("working")).toBe("working");
    expect(declaredOfWorkState("idle")).toBeNull();
    expect(declaredOfWorkState(null)).toBeNull();
  });

  test("the bucket decides where it is a section, so the chip matches the section header", () => {
    // A wait its agent owner answers files under Working while its state says needs_input.
    const working = declaredOfPlacement({ bucket: "working", state: "needs_input" });
    expect(working).toBe("working");
    expect(threadStateView(pin("blocked"), 165, NOW, working)!.status).toBeNull();
    // An open ask files under Questions: a dormant pin there says nothing.
    expect(threadStateView(pin("dormant"), 165, NOW, declaredOfPlacement({ bucket: "questions", state: "dormant" }))!.status).toBeNull();
    expect(declaredOfPlacement({ bucket: "snoozed", state: "done" })).toBe("dormant");
    // A pinned row has no status section: its state decides.
    expect(declaredOfPlacement({ bucket: "pinned", state: "dormant" })).toBe("dormant");
  });
});

describe("threadStateAskItems", () => {
  const asks = (text: string) => threadStateAskItems(threadStateRows(`Head\n${text}`));
  test("each You line is an ask, and so is each part of a list run together with semicolons", () => {
    expect(asks("You: OK the waiver\nDone: booked\nYou: pick a time")).toEqual(["OK the waiver", "pick a time"]);
    expect(asks("You: call the clinic; OK the waiver; pick a time.")).toEqual(["Call the clinic", "OK the waiver", "Pick a time"]);
  });
  test("one semicolon is punctuation, and a command is never cut", () => {
    expect(asks("You: allow it? Checks go on; fixes wait")).toEqual(["allow it? Checks go on; fixes wait"]);
    expect(asks("You: run `a; b; c`")).toEqual(["run `a; b; c`"]);
  });
});
