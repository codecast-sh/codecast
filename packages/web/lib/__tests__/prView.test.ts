import { describe, expect, it } from "bun:test";
import { prFace } from "../prStateGlyph";
import { prRowState } from "../changes/prPill";
import {
  formatFailingChecksPrompt,
  buildPrTimeline,
  compareChecks,
  dayLabel,
  foldChecks,
  commentSide,
  groupCommentsByFileLine,
  isOptimisticComment,
  mergeStateMeta,
  newCommentClientId,
  prBehind,
  prComments,
  prStateKey,
  serverCommentId,
  threadResolved,
  threadSide,
  unresolvedThreadCount,
  type CodeCommentRow,
  type PrCheck,
} from "../prView";
import { checkOutcome } from "@codecast/shared/contracts";

const check = (over: Partial<PrCheck>): PrCheck => ({
  name: "build",
  status: "completed",
  updated_at: 1,
  ...over,
});

const comment = (over: Partial<CodeCommentRow>): CodeCommentRow => ({
  _id: "c1",
  content: "hi",
  created_at: 1,
  ...over,
});

describe("checks", () => {
  it("reads the conclusion when the run ended and the status while it runs", () => {
    expect(checkOutcome(check({ conclusion: "success" }))).toBe("passed");
    expect(checkOutcome(check({ conclusion: "neutral" }))).toBe("passed");
    expect(checkOutcome(check({ conclusion: "failure" }))).toBe("failed");
    expect(checkOutcome(check({ conclusion: "timed_out" }))).toBe("failed");
    expect(checkOutcome(check({ conclusion: "skipped" }))).toBe("skipped");
    expect(checkOutcome(check({ status: "in_progress" }))).toBe("pending");
    expect(checkOutcome(check({ status: "queued" }))).toBe("pending");
    // A commit status carries its state in `status` with no conclusion.
    expect(checkOutcome(check({ status: "success" }))).toBe("passed");
    expect(checkOutcome(check({ status: "failure" }))).toBe("failed");
  });

  it("folds counts and puts failures first", () => {
    const checks = [
      check({ name: "a", conclusion: "success" }),
      check({ name: "b", status: "in_progress" }),
      check({ name: "c", conclusion: "failure" }),
      check({ name: "d", conclusion: "skipped" }),
    ];
    expect(foldChecks(checks)).toEqual({ passed: 1, failed: 1, pending: 1, skipped: 1, total: 4 });
    expect(foldChecks(undefined).total).toBe(0);
    expect([...checks].sort(compareChecks).map((c) => c.name)).toEqual(["c", "b", "a", "d"]);
  });
});

describe("PR state", () => {
  it("treats an open draft as its own state and merged as terminal", () => {
    expect(prStateKey({ state: "open" })).toBe("open");
    expect(prStateKey({ state: "open", draft: true })).toBe("draft");
    expect(prStateKey({ state: "merged", draft: true })).toBe("merged");
    expect(prStateKey({ state: "closed" })).toBe("closed");
  });

  it("says the one thing blocking the merge, and nothing once it landed", () => {
    expect(mergeStateMeta({ state: "open", mergeable_state: "dirty" })?.label).toBe("Conflicts");
    expect(mergeStateMeta({ state: "open", behind_by: 3 })?.label).toBe("Behind by 3");
    expect(mergeStateMeta({ state: "open", mergeable_state: "clean" })?.label).toBe("Ready to merge");
    expect(mergeStateMeta({ state: "open", mergeable_state: "unknown" })).toBeNull();
    expect(mergeStateMeta({ state: "merged", mergeable_state: "clean" })).toBeNull();
  });

  // ct-106610: the header's "Behind" words and its Update branch button read one predicate.
  it("says behind exactly where it offers to update the branch", () => {
    const rows = [
      { state: "open", behind_by: 3, mergeable_state: "behind" },
      { state: "open", behind_by: 0, mergeable_state: "behind" },
      { state: "open", behind_by: 2, mergeable_state: "blocked" },
      { state: "open", draft: true, behind_by: 1 },
      { state: "open", behind_by: 0, mergeable_state: "clean" },
      { state: "open", behind_by: 2, mergeable_state: "dirty" },
      { state: "open", behind_by: 2, mergeable: false, mergeable_state: "unknown" },
      { state: "merged", behind_by: 2, mergeable_state: "behind" },
      { state: "closed", behind_by: 2, mergeable_state: "behind" },
    ] as const;
    expect(rows.map((r) => prBehind(r))).toEqual([true, true, true, true, false, false, false, false, false]);
    for (const r of rows) expect(/^Behind/.test(mergeStateMeta(r)?.label ?? "")).toBe(prBehind(r));
    expect(mergeStateMeta({ state: "open", mergeable: false, behind_by: 2 })?.label).toBe("Conflicts");
  });

  // A session's PR link says "branch is behind its base" from the row, never the stored shepherd state,
  // so the page it opens offers the update; a stale shepherd state alone does not make the link say behind.
  it("a session link reads behind only where the page it opens offers the update", () => {
    const linkPhrase = (row: any) => prFace(prRowState(row)).phrase;
    const behind = { state: "open", number: 24032, shepherd_state: "behind", mergeable: true, mergeable_state: "behind", behind_by: 3 };
    expect(linkPhrase(behind)).toBe("branch is behind its base");
    expect(prBehind(behind)).toBe(true);
    const caughtUp = { ...behind, mergeable_state: "clean", behind_by: 0 };
    expect(linkPhrase(caughtUp)).not.toContain("behind");
    expect(prBehind(caughtUp)).toBe(false);
  });
});

describe("code comments", () => {
  const rows = [
    comment({ _id: "a", file_path: "src/x.ts", line_number: 10, created_at: 2 }),
    comment({ _id: "b", file_path: "src/x.ts", line_number: 10, created_at: 1 }),
    comment({ _id: "c", file_path: "src/y.ts", line_number: 4, resolved: true }),
    comment({ _id: "d", created_at: 5 }),
    comment({ _id: "e", parent_id: "d", created_at: 6 }),
    comment({ _id: "f", file_path: "src/z.ts" }),
  ];

  it("groups by file and anchor, oldest first, and drops unanchored rows", () => {
    const grouped = groupCommentsByFileLine(rows);
    expect([...grouped.keys()]).toEqual(["src/x.ts", "src/y.ts"]);
    expect(grouped.get("src/x.ts")!.get("RIGHT:10")!.map((c) => c._id)).toEqual(["b", "a"]);
  });

  it("keeps the two sides of one line apart", () => {
    // A comment on code the change deleted, and one on the line that replaced
    // it, share a number and nothing else.
    const sided = [
      comment({ _id: "left", file_path: "src/x.ts", line_number: 40, side: "LEFT", created_at: 1 }),
      comment({ _id: "right", file_path: "src/x.ts", line_number: 40, side: "RIGHT", created_at: 2 }),
      comment({ _id: "bare", file_path: "src/x.ts", line_number: 40, created_at: 3 }),
    ];
    const byLine = groupCommentsByFileLine(sided).get("src/x.ts")!;
    expect([...byLine.keys()].sort()).toEqual(["LEFT:40", "RIGHT:40"]);
    expect(byLine.get("LEFT:40")!.map((c) => c._id)).toEqual(["left"]);
    // A comment with no side is a comment on the file as it stands now.
    expect(byLine.get("RIGHT:40")!.map((c) => c._id)).toEqual(["right", "bare"]);
    expect(unresolvedThreadCount(sided)).toBe(2);
  });

  it("gives a comment over a run of lines its own thread", () => {
    const rows = [
      comment({ _id: "range", file_path: "a.ts", line_number: 10, line_end: 13, created_at: 1 }),
      comment({ _id: "single", file_path: "a.ts", line_number: 13, created_at: 2 }),
      // A line_end equal to the start is one line, not a run.
      comment({ _id: "degenerate", file_path: "a.ts", line_number: 13, line_end: 13, created_at: 3 }),
      comment({ _id: "left", file_path: "a.ts", line_number: 10, line_end: 13, side: "LEFT", created_at: 4 }),
    ];
    const byLine = groupCommentsByFileLine(rows).get("a.ts")!;
    expect([...byLine.keys()].sort()).toEqual(["LEFT:10-13", "RIGHT:10-13", "RIGHT:13"]);
    expect(byLine.get("RIGHT:10-13")!.map((c) => c._id)).toEqual(["range"]);
    // The run and the single line are separate threads, so both stay open.
    expect(byLine.get("RIGHT:13")!.map((c) => c._id)).toEqual(["single", "degenerate"]);
    expect(unresolvedThreadCount(rows)).toBe(3);
  });

  it("gives a reply the side of the thread it answers", () => {
    expect(threadSide([comment({ _id: "l", side: "LEFT" }), comment({ _id: "r", side: "RIGHT" })])).toBe("LEFT");
    expect(threadSide([comment({ _id: "bare" })])).toBe("RIGHT");
    expect(threadSide([])).toBe("RIGHT");
    expect(commentSide(comment({ side: "left" }))).toBe("LEFT");
    expect(commentSide(comment({ side: "nonsense" }))).toBe("RIGHT");
  });

  it("counts only threads with something still open", () => {
    expect(unresolvedThreadCount(rows)).toBe(1);
    expect(threadResolved([comment({ resolved_at: 7 })])).toBe(true);
    expect(threadResolved([comment({ resolved: true }), comment({ _id: "x" })])).toBe(false);
    expect(threadResolved([])).toBe(false);
  });

  it("keeps replies out of the PR level list", () => {
    expect(prComments(rows).map((c) => c._id)).toEqual(["d"]);
  });
});

describe("timeline", () => {
  it("merges events, reviews and comments oldest first and hangs replies off their parent", () => {
    const timeline = buildPrTimeline({
      events: [{ _id: "e1", created_at: 30 }],
      reviews: [{ _id: "r1", state: "approved", submitted_at: 20 }],
      comments: [
        comment({ _id: "d", created_at: 10 }),
        comment({ _id: "e", parent_id: "d", created_at: 40 }),
      ],
    });
    expect(timeline.map((i) => i.key)).toEqual(["c:d", "r:r1", "e:e1"]);
    const first = timeline[0];
    expect(first.kind === "comment" && first.replies.map((r) => r._id)).toEqual(["e"]);
  });

  it("leaves out the kinds the header already answers", () => {
    const timeline = buildPrTimeline({
      events: [
        { _id: "e1", created_at: 10, kind: "pr_behind" },
        { _id: "e2", created_at: 20, kind: "pr_conflict" },
      ],
      reviews: [],
      comments: [],
    });
    expect(timeline.map((i) => i.key)).toEqual(["e:e2"]);
  });

  it("keeps one row for a run of the same merge state and one per real change", () => {
    const timeline = buildPrTimeline({
      events: [
        { _id: "c1", created_at: 10, kind: "pr_conflict" },
        { _id: "c2", created_at: 20, kind: "pr_conflict" },
        { _id: "c3", created_at: 30, kind: "pr_conflict" },
        { _id: "ok", created_at: 40, kind: "pr_ready" },
        { _id: "c4", created_at: 50, kind: "pr_conflict" },
        { _id: "push", created_at: 60, kind: "pr_synchronize" },
      ],
      reviews: [],
      comments: [],
    });
    expect(timeline.map((i) => i.key)).toEqual(["e:c3", "e:ok", "e:c4", "e:push"]);
  });
});

describe("dayLabel", () => {
  it("names the recent days and dates the rest", () => {
    const now = new Date(2026, 8, 3, 12).getTime();
    expect(dayLabel(new Date(2026, 8, 3, 1).getTime(), now)).toBe("Today");
    expect(dayLabel(new Date(2026, 8, 2, 23).getTime(), now)).toBe("Yesterday");
    expect(dayLabel(new Date(2026, 7, 20).getTime(), now)).toBe("Aug 20");
    expect(dayLabel(new Date(2025, 7, 20).getTime(), now)).toBe("Aug 20, 2025");
  });
});

describe("optimistic ids", () => {
  it("mints a stub id the server can never mistake for its own, and withholds it", () => {
    const stub = newCommentClientId();
    expect(isOptimisticComment(stub)).toBe(true);
    expect(serverCommentId(stub)).toBeUndefined();
    // A real Convex id carries no hyphen, so it survives both checks.
    expect(isOptimisticComment("p17c9x2gcfj98pytq18rvc5h0d8bt7d4")).toBe(false);
    expect(serverCommentId("p17c9x2gcfj98pytq18rvc5h0d8bt7d4")).toBe("p17c9x2gcfj98pytq18rvc5h0d8bt7d4");
    expect(isOptimisticComment(undefined)).toBe(false);
    expect(newCommentClientId()).not.toBe(stub);
  });
});

describe("a review is said once", () => {
  it("drops GitHub's review event once the review rows are in hand", () => {
    const events = [{ _id: "e1", created_at: 10, kind: "pr_review" }, { _id: "e2", created_at: 11, kind: "pr_synchronize" }];
    const withRows = buildPrTimeline({ events, reviews: [{ _id: "r1", state: "approved", submitted_at: 10 }], comments: [] });
    expect(withRows.map((i) => i.key)).toEqual(["r:r1", "e:e2"]);
    const withoutRows = buildPrTimeline({ events, reviews: [], comments: [] });
    expect(withoutRows.map((i) => i.key)).toEqual(["e:e1", "e:e2"]);
  });
});

describe("formatFailingChecksPrompt", () => {
  it("names each failing check with the command that fetches its log", () => {
    const text = formatFailingChecksPrompt(
      { repository: "codecast-sh/codecast", number: 12, head_ref: "fix-ci", head_sha: "abcdef1234" },
      [
        { name: "test", status: "completed", conclusion: "failure", url: "https://github.com/codecast-sh/codecast/actions/runs/991/job/7", updated_at: 1 },
        { name: "vercel", status: "failure", url: "https://vercel.com/x", updated_at: 1 },
      ],
    );
    expect(text).toContain("2 checks are failing on codecast-sh/codecast#12 (fix-ci at abcdef1)");
    expect(text).toContain("gh run view 991 --repo codecast-sh/codecast --log-failed");
    expect(text).toContain("details: https://vercel.com/x");
    expect(text).toContain("gh pr checks 12 --repo codecast-sh/codecast");
  });
});
