import { describe, expect, it } from "bun:test";
import {
  commitToExternalEventRow,
  pullRequestToExternalEventRow,
  DEFAULT_EXTERNAL_EVENT_STYLE,
  accentVar,
  commitPath,
  eventAccent,
  externalEventStyle,
  filePath,
  externalEventRowToExternalEvent,
  externalEventGroupActor,
  foldExternalEventRuns,
  groupExternalEvents,
  mergeExternalEventGroups,
  isQuietExternalEvent,
  prPath,
  registerExternalEventStyles,
  shepherdStyle,
  shortSha,
  summarizeExternalEvents,
  type ExternalEventRecord,
} from "../externalEvents";

describe("externalEventRowToExternalEvent", () => {
  it("carries the codecast objects an event belongs to into refs", () => {
    const event = externalEventRowToExternalEvent({
      _id: "g1",
      repository: "codecast-sh/codecast",
      kind: "pr_check",
      actor_login: "ashot",
      actor_avatar_url: "https://example.test/a.png",
      title: "build",
      summary: "2 tests failed",
      url: "https://github.com/codecast-sh/codecast/runs/1",
      sha: "abcdef1234567890",
      branch: "main",
      pr_number: 42,
      conversation_id: "conv1",
      task_id: "task1",
      task_ids: ["task1", "task2"],
      plan_ids: ["plan1"],
      project_ids: ["proj1"],
      meta: { conclusion: "failure", check_name: "build" },
      created_at: 1000,
    });

    expect(event.id).toBe("g1");
    expect(event.source).toBe("github");
    expect(event.kind).toBe("pr_check");
    expect(event.at).toBe(1000);
    expect(event.refs.session_id).toBe("conv1");
    expect(event.refs.task_id).toBe("task1");
    expect(event.refs.plan_id).toBe("plan1");
    expect(event.refs.project_id).toBe("proj1");
    expect(event.refs.pr).toEqual({ repository: "codecast-sh/codecast", number: 42 });
    expect(event.refs.commit).toEqual({ repository: "codecast-sh/codecast", sha: "abcdef1234567890" });
    expect(event.actor?.login).toBe("ashot");
    expect(event.meta?.repository).toBe("codecast-sh/codecast");
    expect(event.meta?.branch).toBe("main");
  });

  it("falls back to the first task id when task_id is absent", () => {
    const event = externalEventRowToExternalEvent({ _id: "g2", task_ids: ["taskA"], created_at: 1 });
    expect(event.refs.task_id).toBe("taskA");
  });

  it("builds a file ref from the comment metadata", () => {
    const event = externalEventRowToExternalEvent({
      _id: "g3",
      repository: "o/r",
      kind: "code_comment",
      title: "nit",
      sha: "deadbeefcafe",
      meta: { file_path: "packages/web/app/page.tsx", line_number: 12 },
      created_at: 5,
    });
    expect(event.refs.file).toEqual({
      repository: "o/r",
      path: "packages/web/app/page.tsx",
      ref: "deadbeefcafe",
      line: 12,
    });
  });

  it("carries a Linear issue through as a ref the row can open", () => {
    const event = externalEventRowToExternalEvent({
      _id: "g5",
      source: "linear",
      kind: "issue_status",
      title: "Sync inbox rows on reconnect",
      issue: { provider: "linear", key: "ENG-412", url: "https://linear.app/x/issue/ENG-412", title: "Sync inbox rows" },
      created_at: 9,
    });
    expect(event.source).toBe("linear");
    expect(event.refs.issue).toEqual({
      provider: "linear",
      key: "ENG-412",
      url: "https://linear.app/x/issue/ENG-412",
    });
    expect(event.refs.pr).toBeUndefined();
    expect(event.meta?.issue_title).toBe("Sync inbox rows");
  });

  it("reads an unknown source as github rather than inventing one", () => {
    expect(externalEventRowToExternalEvent({ _id: "g6", created_at: 1 }).source).toBe("github");
    expect(externalEventRowToExternalEvent({ _id: "g7", source: "wat", created_at: 1 }).source).toBe("github");
    expect(externalEventRowToExternalEvent({ _id: "g8", source: "codecast", created_at: 1 }).source).toBe("codecast");
  });

  it("builds no repository refs when the row has no repository", () => {
    const event = externalEventRowToExternalEvent({
      _id: "g9", source: "linear", kind: "issue_opened", title: "t",
      sha: "abc", pr_number: 4, meta: { file_path: "a.ts" }, created_at: 1,
    });
    expect(event.refs.pr).toBeUndefined();
    expect(event.refs.commit).toBeUndefined();
    expect(event.refs.file).toBeUndefined();
  });

  it("leaves the actor out when the row names nobody", () => {
    const event = externalEventRowToExternalEvent({ _id: "g4", created_at: 1 });
    expect(event.actor).toBeUndefined();
    expect(event.refs.pr).toBeUndefined();
    expect(event.refs.commit).toBeUndefined();
  });
});

describe("style registry", () => {
  it("knows every git kind", () => {
    for (const kind of [
      "commit", "push", "pr_opened", "pr_synchronize", "pr_review", "pr_review_comment",
      "pr_check", "pr_merged", "pr_closed", "pr_reopened", "pr_behind", "pr_conflict",
      "pr_ready", "pr_review_requested", "pr_ready_for_review", "pr_draft", "pr_edited",
      "code_comment",
    ]) {
      expect(externalEventStyle(kind)).not.toBe(DEFAULT_EXTERNAL_EVENT_STYLE);
    }
  });

  it("falls back to the default for a kind it has never seen", () => {
    expect(externalEventStyle("linear_issue_moved_nowhere")).toBe(DEFAULT_EXTERNAL_EVENT_STYLE);
  });

  it("takes registrations from another source", () => {
    const style = { icon: DEFAULT_EXTERNAL_EVENT_STYLE.icon, accent: "cyan" as const, verb: "moved" };
    registerExternalEventStyles({ linear_issue_state: style });
    expect(externalEventStyle("linear_issue_state")).toBe(style);
  });
});

describe("accents", () => {
  const at = 1;
  it("lets a failed check outrank its kind's color", () => {
    const failed = { id: "1", source: "github" as const, kind: "pr_check", title: "t", at, refs: {}, meta: { conclusion: "failure" } };
    expect(eventAccent(failed)).toBe("red");
  });

  it("uses the kind's color when nothing reports an outcome", () => {
    const merged = { id: "1", source: "github" as const, kind: "pr_merged", title: "t", at, refs: {} };
    expect(eventAccent(merged)).toBe("violet");
  });

  it("reads a review state case insensitively", () => {
    const review = { id: "1", source: "github" as const, kind: "pr_review", title: "t", at, refs: {}, meta: { review_state: "APPROVED" } };
    expect(eventAccent(review)).toBe("green");
  });

  it("resolves every accent to a token, never a hex", () => {
    expect(accentVar("green")).toBe("var(--sol-green)");
    expect(accentVar(undefined)).toBe("var(--sol-text-muted)");
  });
});

describe("paths", () => {
  it("addresses a pull request, a commit and a file", () => {
    expect(prPath({ repository: "o/r", number: 7 })).toBe("/pr/o/r/7");
    expect(commitPath({ repository: "o/r", sha: "abc" })).toBe("/commit/o/r/abc");
    expect(filePath({ repository: "o/r", path: "a/b.ts", ref: "main", line: 3 })).toBe(
      "/repo/o/r/blob/main?path=a%2Fb.ts#L3",
    );
  });

  it("refuses a repository that is not owner/name", () => {
    expect(prPath({ repository: "justrepo", number: 7 })).toBeNull();
    expect(commitPath(undefined)).toBeNull();
    expect(filePath({ repository: "o/r", path: "" })).toBeNull();
  });

  it("shortens a sha to seven characters", () => {
    expect(shortSha("abcdef1234567890")).toBe("abcdef1");
    expect(shortSha(undefined)).toBe("");
  });
});

describe("shepherd states", () => {
  it("colors each state the reader must act on", () => {
    expect(shepherdStyle("ci_red").accent).toBe("red");
    expect(shepherdStyle("approved").accent).toBe("green");
    expect(shepherdStyle("merged").accent).toBe("violet");
    expect(shepherdStyle("behind").accent).toBe("orange");
  });

  it("reads an unknown state as plain open", () => {
    expect(shepherdStyle(undefined).label).toBe("open");
    expect(shepherdStyle("something_new").label).toBe("something_new");
  });
});

describe("groupExternalEvents", () => {
  const pr = (over: Partial<ExternalEventRecord>): ExternalEventRecord => ({
    _id: String(Math.random()),
    repository: "codecast-sh/codecast",
    pr_number: 47,
    branch: "remote-mac-credential-absorb",
    actor_user_id: "u1",
    ...over,
  });

  it("drops fell-behind rows before grouping", () => {
    const groups = groupExternalEvents([
      pr({ _id: "b", kind: "pr_behind", title: "PR #47 is behind main", created_at: 10 }),
    ]);
    expect(groups).toEqual([]);
    expect(isQuietExternalEvent({ kind: "pr_behind" })).toBe(true);
    expect(isQuietExternalEvent({ kind: "pr_check" })).toBe(false);
  });

  it("folds one PR's day into one group, newest first, failures counted once", () => {
    const groups = groupExternalEvents([
      pr({ _id: "c1", kind: "pr_check", title: "CI failed: verify", meta: { conclusion: "failure" }, created_at: 5 }),
      pr({ _id: "r", kind: "rebase", title: "rebased remote-mac-credential-absorb onto e7a0305", created_at: 1 }),
      pr({ _id: "c2", kind: "pr_check", title: "CI failed: test-cli", meta: { conclusion: "failure" }, created_at: 6 }),
      pr({ _id: "s", kind: "pr_synchronize", title: "PR #47 updated to e7a0305", created_at: 3 }),
      pr({ _id: "ready", kind: "pr_ready", title: "PR #47 merges cleanly again", created_at: 4 }),
      pr({ _id: "c3", kind: "pr_check", title: "CI failed: GitGuardian", meta: { conclusion: "failure" }, created_at: 7 }),
    ]);
    expect(groups).toHaveLength(1);
    const [g] = groups;
    expect(g.at).toBe(7);
    expect(g.events.map((e) => e._id)).toEqual(["c3", "c2", "c1", "ready", "s", "r"]);
    expect(g.phrases.map((p) => p.text)).toEqual(["3 checks failed", "merges cleanly", "PR updated", "rebased"]);
    expect(g.phrases[0].accent).toBe("red");
  });

  it("keeps a checkout on another branch in its own group and names where it went", () => {
    const groups = groupExternalEvents([
      pr({ _id: "co", kind: "checkout", pr_number: undefined, branch: "main", title: "switched to main", meta: { to_ref: "main", from_ref: "x" }, created_at: 9 }),
      pr({ _id: "c1", kind: "pr_check", meta: { conclusion: "failure" }, created_at: 5 }),
    ]);
    expect(groups.map((g) => g.events.length)).toEqual([1, 1]);
    expect(groups[0].phrases[0].text).toBe("switched to main");
    expect(groups[1].phrases[0].text).toBe("1 check failed");
  });

  it("keeps a repeated announcement once, at its newest time", () => {
    const groups = groupExternalEvents([
      pr({ _id: "x1", kind: "pr_conflict", title: "PR #47 has conflicts", created_at: 1 }),
      pr({ _id: "x2", kind: "pr_conflict", title: "PR #47 has conflicts", created_at: 3 }),
      pr({ _id: "v1", kind: "pr_check", title: "CI failed: verify", meta: { conclusion: "failure" }, created_at: 2 }),
      pr({ _id: "v2", kind: "pr_check", title: "CI failed: verify", meta: { conclusion: "failure" }, created_at: 4 }),
    ]);
    expect(groups[0].events.map((e) => e._id)).toEqual(["v2", "x2"]);
    expect(groups[0].phrases.map((p) => p.text)).toEqual(["1 check failed", "conflicts"]);
  });

  it("sums the commits a push moved and pluralises commits", () => {
    const phrases = summarizeExternalEvents([
      pr({ _id: "p1", kind: "push", meta: { commits_count: 2 } }),
      pr({ _id: "p2", kind: "push", meta: { commits_count: 1 } }),
      pr({ _id: "k1", kind: "commit" }),
      pr({ _id: "k2", kind: "commit" }),
    ]);
    expect(phrases.map((p) => p.text)).toEqual(["2 commits", "pushed 3 commits"]);
  });
});

describe("mergeExternalEventGroups", () => {
  const commit = (id: string, branch: string, at: number, actor = "u1"): ExternalEventRecord => ({
    _id: id,
    repository: "codecast-sh/codecast",
    kind: "commit",
    branch,
    actor_user_id: actor,
    title: id,
    created_at: at,
  });

  it("folds one person's commits across worktree branches into one run", () => {
    const groups = groupExternalEvents([
      commit("a", "w1-fallbacks-v2", 30),
      commit("b", "w1dead-v3", 20),
      commit("c", "review-l3db", 10),
    ]);
    expect(groups).toHaveLength(3);
    expect(groups.map(externalEventGroupActor)).toEqual(["u1", "u1", "u1"]);
    const run = mergeExternalEventGroups(groups);
    expect(run.events.map((e) => e._id)).toEqual(["a", "b", "c"]);
    expect(run.at).toBe(30);
    expect(run.phrases).toEqual([{ kind: "commit", count: 3, text: "3 commits" }]);
  });

  it("names no single actor for a group two people share", () => {
    const [group] = groupExternalEvents([commit("a", "main", 2, "u1"), commit("b", "main", 1, "u2")]);
    expect(externalEventGroupActor(group)).toBeUndefined();
  });
});

describe("foldExternalEventRuns", () => {
  const git = (id: string, kind: string, at: number, over: Partial<ExternalEventRecord> = {}): { event: ExternalEventRecord } => ({
    event: { _id: id, kind, repository: "codecast-sh/codecast", actor_login: "ashot", title: "fix(web): a retry never hides a hold", branch: "ct-1-land", created_at: at, ...over },
  });
  // One change on its way to main: committed, pushed, rebased, landed.
  const landing = [
    git("c1", "commit", 1),
    git("p1", "push", 2, { title: "Pushed 1 commit to ct-1-land", meta: { commits_count: 1 } }),
    git("c2", "commit", 3),
    git("c3", "commit", 4, { branch: "land/th7" }),
  ];

  it("folds one change's commits and pushes into a run that names it", () => {
    const { runs, folded } = foldExternalEventRuns([{}, ...landing, {}]);
    expect([...runs.keys()]).toEqual(["c1"]);
    expect([...folded]).toEqual(["p1", "c2", "c3"]);
    const run = runs.get("c1")!;
    expect(run.events.map((e) => e._id)).toEqual(["c3", "c2", "p1", "c1"]);
    expect(run.at).toBe(4);
    expect(run.phrases).toEqual([
      { kind: "commit", count: 3, text: "3 commits", title: "fix(web): a retry never hides a hold" },
      { kind: "push", count: 1, text: "pushed 1 commit" },
    ]);
  });

  it("counts commits by sha, whatever their titles say", () => {
    const phrases = (...rows: { event: ExternalEventRecord }[]) => summarizeExternalEvents(rows.map((r) => r.event));
    expect(phrases(git("a", "commit", 1, { title: "fix", sha: "s1" }), git("b", "commit", 2, { title: "fix", sha: "s2" }), git("c", "commit", 3, { title: "docs", sha: "s3" })))
      .toEqual([{ kind: "commit", count: 3, text: "3 commits" }]);
    expect(phrases(git("a", "commit", 1, { title: "fix", sha: "s1" }), git("b", "commit", 2, { title: "fix", sha: "s1" })))
      .toEqual([{ kind: "commit", count: 1, text: "1 commit", title: "fix" }]);
  });

  it("counts different changes instead of naming one", () => {
    const { runs } = foldExternalEventRuns([git("a", "commit", 1, { title: "one" }), git("b", "commit", 2, { title: "two" })]);
    expect(runs.get("a")!.phrases).toEqual([{ kind: "commit", count: 2, text: "2 commits" }]);
  });

  it("reaches across a row that draws nothing and stops at one that draws", () => {
    const [a, b, c, d] = landing;
    const { runs, folded } = foldExternalEventRuns([a, { drawsNothing: () => true }, b, { drawsNothing: () => false }, c, d]);
    expect([...runs.keys()]).toEqual(["c1", "c2"]);
    expect([...folded]).toEqual(["p1", "c3"]);
  });

  it("folds checks, reviews and pull requests with the commits beside them", () => {
    const { runs, folded } = foldExternalEventRuns([
      git("a", "commit", 1), git("o", "pr_opened", 2, { pr_number: 7 }), { event: pullRequestToExternalEventRow({ _id: "card", number: 7, title: "t", repository: "codecast-sh/codecast", created_at: 2 }) },
      git("r", "pr_review", 3), git("k", "pr_check", 4, { meta: { conclusion: "failure" } }), git("m", "pr_merged", 5, { pr_number: 7 }),
    ]);
    expect([...folded]).toEqual(["o", "card", "r", "k", "m"]);
    expect(runs.get("a")!.phrases.map((p) => p.text)).toEqual(["1 check failed", "reviewed", "opened", "merged", "1 commit"]);
  });

  it("never reads a check that did not pass as passed", () => {
    const line = (meta: Record<string, string>) => {
      const { runs } = foldExternalEventRuns([git("p", "push", 1), git("k", "pr_check", 2, { meta })]);
      const { text, accent } = runs.get("p")!.phrases.find((p) => p.kind.startsWith("pr_check"))!;
      return [text, accent];
    };
    for (const conclusion of ["failure", "timed_out", "cancelled", "action_required", "stale", "startup_failure"]) {
      expect([conclusion, ...line({ status: "completed", conclusion })]).toEqual([conclusion, "1 check failed", "red"]);
    }
    expect(line({ status: "completed", conclusion: "success" })).toEqual(["checks passed", "green"]);
    expect(line({ status: "in_progress" })).toEqual(["1 check", undefined]);
    expect(line({})).toEqual(["1 check", undefined]);
  });

  it("says when a review asked for changes", () => {
    const { runs } = foldExternalEventRuns([
      git("p", "push", 1), git("r1", "pr_review", 2, { meta: { review_state: "changes_requested" } }), git("r2", "pr_review", 3, { meta: { review_state: "approved" } }),
    ]);
    const phrases = runs.get("p")!.phrases;
    expect(phrases.map((p) => p.text)).toEqual(["changes requested", "reviewed", "pushed"]);
    expect(phrases[0].accent).toBe("red");
  });

  it("leaves a lone event and an issue's news on rows of their own", () => {
    const { runs, folded } = foldExternalEventRuns([git("a", "commit", 1), git("i", "issue_opened", 2), git("b", "push", 3)]);
    expect(runs.size + folded.size).toBe(0);
  });

  it("takes a commit from the commits lane as one more commit of the change", () => {
    const linked = commitToExternalEventRow({ _id: "k1", sha: "s9", message: "fix(web): a retry never hides a hold\n\nWhy it did.", timestamp: 2, author_name: "Ashot Petrosian", author_login: "ashot" });
    const { runs, folded } = foldExternalEventRuns([landing[0], { event: linked }, landing[2]]);
    expect([...folded]).toEqual(["k1", "c2"]);
    expect(runs.get("c1")!.phrases).toEqual([{ kind: "commit", count: 3, text: "3 commits", title: "fix(web): a retry never hides a hold" }]);
    expect(linked.actor_login).toBe("ashot");
  });
});
