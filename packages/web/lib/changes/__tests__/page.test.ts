// What the change page works out before it draws (lib/changes/page.ts): where the code is read from (CH12's table), which
// attempt speaks, the stage a note belongs to, a pass's groups, and what a Drop undoes.
// Run: cd packages/web && bun test lib/changes/__tests__/page.test.ts
import { describe, expect, test } from "bun:test";
import { CHANGE_NOW, changeAnswer, changeRow, checkingRun } from "../../../test-helpers/codeChanges";
import { attemptsOf, canDrop, cardElsewhere, cardToAnswer, codeSourceOf, commitsOf, dropFacts, groupFiles, landingFacts, laterOf, nextOf, openCard, settledCard, settledTime, stageOfAttempt, stageOfNote, type CodeFile } from "../page";

const SHA = "d".repeat(40);
const BASE = "b".repeat(40);
const pull = (over: Record<string, unknown> = {}) => ({ _id: "pr1", repository: "acme/app", number: 12, title: "T", state: "open", created_at: 1, updated_at: 1, ...over }) as any;
const run = (id: string, over: Record<string, unknown> = {}) => checkingRun(id, over as any);

describe("where the code is read from", () => {
  const cases: Array<[string, Parameters<typeof changeAnswer>[1], unknown]> = [
    ["its pull request, landed or not", { pr_number: 12, pr: pull(), landed_at: 5, landed_sha: SHA }, { kind: "pull", id: "pr1" }],
    ["a pull request the reader may not open keeps its code", { pr_number: 12, pr: { private: true }, base_sha: BASE, head_sha: SHA }, { kind: "unknown", why: "unreadable" }],
    ["a pull request nobody synced: its own two ends", { pr_number: 12, pr: null, base_sha: BASE, head_sha: SHA }, { kind: "compare", repository: "acme/app", base: BASE, head: SHA }],
    ["not landed: base to head", { base_sha: BASE, head_sha: SHA }, { kind: "compare", repository: "acme/app", base: BASE, head: SHA }],
    ["not landed, no head known: base to branch", { base_sha: BASE, branch: "say-why" }, { kind: "compare", repository: "acme/app", base: BASE, head: "say-why" }],
    ["landed: its own span of main", { landed_at: 5, landed_base_sha: BASE, landed_sha: SHA }, { kind: "compare", repository: "acme/app", base: BASE, head: SHA }],
    ["landed among others: each of its commits", { landed_at: 5, landed_sha: SHA, landed_shas: [BASE, SHA] }, { kind: "commits", repository: "acme/app", shas: [BASE, SHA] }],
    ["landed, with no commit recorded", { landed_at: 5 }, { kind: "unknown", why: "none" }],
    ["nothing written yet", {}, { kind: "none" }],
  ];
  for (const [name, over, want] of cases) test(name, () => expect(codeSourceOf(changeAnswer(1, over) as any)).toEqual(want as any));
  test("a pull request still being read", () => expect(codeSourceOf(changeRow(1, { pr_number: 12 }) as any)).toEqual({ kind: "loading" }));
});

describe("the attempts", () => {
  test("a live run speaks over a newer ended one; the rest are newest first, and a private one is counted apart", () => {
    const got = attemptsOf({ runs: [run("a", { status: "failed", created_at: 3 }), run("b", { created_at: 2 }), run("c", { status: "failed", created_at: 1 }), { private: true, live: false }] });
    expect([got.speaks?._id, got.older.map((r) => r._id), got.unseen.length]).toEqual(["b", ["a", "c"], 1]);
  });
  test("an attempt is a row of the stage it got to", () => {
    expect(stageOfAttempt(run("a"))).toBe("check");
    expect(stageOfAttempt(run("a", { status: "completed", landing: { first_sha: SHA, sha: SHA, at: 1 } }))).toBe("land");
  });
  test("an open card and an answered one are never the same card", () => {
    const asks = run("a", { status: "paused", gate_decision_id: "d1", gate_decision_status: "pending" });
    const answered = run("b", { status: "failed", created_at: 1, gate_decision_id: "d0", gate_decision_status: "answered" });
    expect([openCard({ runs: [asks, answered], decision: null }), settledCard({ runs: [asks, answered] })]).toEqual(["d1", "d0"]);
    expect(openCard({ runs: [answered], decision: { private: true } })).toBeNull();
  });
});

test("a note sits in the stage it was written at", () => {
  const node_statuses = [{ node_id: "ci", status: "completed", started_at: 10 }, { node_id: "land", status: "running", started_at: 20 }];
  const change = { started_at: 1, landed_at: 100, runs: [run("a", { node_statuses })] };
  const at = (over: object) => stageOfNote({ kind: "note", created_at: 5, ...over } as any, change);
  expect(at({ kind: "review", created_at: 200 })).toBe("check");
  expect(at({ run_id: "a", created_at: 15 })).toBe("check");
  expect(at({ run_id: "a", created_at: 25 })).toBe("land");
  expect(at({ created_at: 50 })).toBe("work");
  expect(at({ created_at: 150 })).toBe("deploy");
});

describe("a pass's files", () => {
  const file = (filename: string): CodeFile => ({ filename, status: "modified", additions: 1, deletions: 0, changes: 1 });
  const writer = (id: string, paths: string[]) => ({ conversation_id: id, title: id, state: "idle" as const, paths, path_count: paths.length, created_at: CHANGE_NOW });
  test("under who wrote them, and nobody's own last", () => {
    const got = groupFiles({ checkout_key: "d:/w", writers: [writer("s1", ["a"]), writer("s2", ["a", "b"])] }, [file("a"), file("b"), file("c")])!;
    expect(got.map((g) => [g.key, g.files.map((f) => f.filename)])).toEqual([["s1", ["a"]], ["s2", ["a", "b"]], ["rest", ["c"]]]);
  });
  test("beside an unseen writer, a file nobody visible wrote is not listed", () => {
    const got = groupFiles({ checkout_key: "d:/w", writers: [writer("s1", ["a"]), { private: true }] }, [file("a"), file("theirs")])!;
    expect(got.map((g) => [g.key, g.unseen ?? false, g.files.length])).toEqual([["s1", false, 1], ["unseen-1", true, 0]]);
  });
  test("any other change is one list", () => expect(groupFiles({ writers: [writer("s1", ["a"])] }, [file("a")])).toBeNull());
});

test("a Drop is offered before landing alone, and names what it undoes", () => {
  expect([{}, { landed_at: 1 }, { closed_at: 1 }].map((o) => canDrop(changeAnswer(1, o) as any))).toEqual([true, false, false]);
  const facts = dropFacts(changeAnswer(1, { pr_number: 12, pr: pull(), runs: [run("a"), run("b", { status: "failed" }), { private: true, live: true }] }) as any);
  expect([facts.runs.map((r) => r._id), facts.unseenRun, facts.pull]).toEqual([["a"], true, { repository: "acme/app", number: 12 }]);
  // A pull request the reader may not see is not theirs to name or close, and it stays open.
  const hidden = dropFacts(changeAnswer(1, { pr_number: 12, pr: { private: true } }) as any);
  expect([hidden.pull, hidden.unseenPull, facts.unseenPull]).toEqual([null, true, false]);
});

test("what later changed it reads newest first", () => {
  expect(laterOf({ later: [{ kind: "fixed", at: 1, change: null }, { kind: "reverted", at: 2, change: null }] }).map((l) => l.kind)).toEqual(["reverted", "fixed"]);
});

test("the card a reader answers is what the shipping session asked them, else the one open on the change", () => {
  const gate = run("a", { status: "paused", gate_decision_id: "d1", gate_decision_status: "pending" });
  const ask = { id: "a1", short_id: null, question: "Which one?", mine: true, open: true };
  expect(cardToAnswer({ runs: [gate], decision: null }, ask)).toBe("a1");
  for (const not of [null, { ...ask, mine: false }, { ...ask, open: false }]) expect(cardToAnswer({ runs: [gate], decision: null }, not)).toBe("d1");
  expect(cardToAnswer({ runs: [], decision: null }, null)).toBeNull();
});

test("a Drop withdraws an approval only where the card was answered with one", () => {
  const change = changeAnswer(1, { runs: [run("a", { status: "failed", gate_decision_id: "d1", gate_decision_status: "answered" })] }) as any;
  const card = (answer_index: number | undefined, status = "answered") => ({ status, answer_index, options: [{ label: "Ship" }, { label: "No" }, { label: "Later", route: "ship" }] });
  expect([card(0), card(2), card(1), card(undefined), card(0, "withdrawn"), undefined].map((c) => dropFacts(change, c).approved)).toEqual([true, true, false, false, false, false]);
});

test("only an answered card folds into Land", () => {
  for (const status of ["withdrawn", "dismissed", "pending"]) expect(settledCard({ runs: [run("a", { status: "failed", gate_decision_id: "d1", gate_decision_status: status })] })).toBeNull();
});

test("somebody else's card sits at Land for the run's own gate, else at the stage the change is in", () => {
  const now = { stage: "check", state: "waiting", word: "asks someone", tone: "muted" } as any;
  const gate = run("a", { status: "paused", gate_decision_id: "d1", gate_decision_status: "pending" });
  expect(cardElsewhere({ runs: [gate], decision: null }, null, now)).toEqual({ id: "d1", stage: "land" });
  expect(cardElsewhere({ runs: [run("a")], decision: null }, { id: "a1", short_id: null, question: "Q", mine: false, open: true }, now)).toEqual({ id: "a1", stage: "check" });
  expect(cardElsewhere({ runs: [gate], decision: null }, null, { ...now, action: "answer" })).toBeNull();
});

test("a pass names only the commits its visible sessions wrote", () => {
  const writer = { conversation_id: "s1", title: "One", state: "idle" as const, paths: ["a"], path_count: 1, created_at: 1, commit_subject: "Mine" } as any;
  const commits = [{ sha: SHA, subject: "Mine", at: 1 }, { sha: BASE, subject: "Theirs", at: 1 }];
  expect(commitsOf({ checkout_key: "d:/w", writers: [writer, { private: true }], commits }).map((c) => c.sha)).toEqual([SHA]);
  expect(commitsOf({ checkout_key: "d:/w", writers: [writer], commits })).toHaveLength(2);
});

describe("what a landing waits for", () => {
  const said = (over: Record<string, unknown>) => landingFacts(pull({ base_ref: "main", ...over })).map((f) => `${f.words} (${f.state})`);
  test("each once: the base branch, the checks, the review", () => {
    expect(said({ mergeable_state: "clean", checks_state: "success", review_decision: "APPROVED" })).toEqual(["No conflicts with {branch} (done)", "Checks passed (done)", "Approved (done)"]);
    expect(said({ mergeable_state: "dirty", checks_state: "failure" })).toEqual(["Conflicts with {branch} (failed)", "Checks failed (failed)"]);
    expect(said({ mergeable_state: "behind" })[0]).toBe("Behind {branch} (waiting)");
  });
});

describe("when a change settled", () => {
  const live = { stage: "live", state: "done", word: "live", tone: "green", since: null } as any;
  const at = (targets: any[]) => settledTime(changeAnswer(1, { started_at: 1_000, landed_at: 2_000, reach: { state: "live", sha: SHA, targets } as any }) as any, live);
  test("its last target's deploy, and how long that took from its first edit", () => {
    expect(at([{ target: "web", state: "live", deploy: { at: 5_000 } }, { target: "api", state: "live", deploy: { at: 4_000 } }])).toEqual({ at: 5_000, took: 4_000 });
  });
  test("nothing while it is on its way", () => {
    expect(settledTime(changeAnswer(1, { started_at: 1_000 }) as any, { stage: "check", state: "active", word: "checking", tone: "yellow", since: 5 } as any)).toBeNull();
  });
});

test("what happens next is said of a stopped run alone, while its change is still to ship", () => {
  const failed = (owed?: object, status = "failed") => ({ runs: [run("r1", { status, owed })] });
  const told = { conversation_id: "c1", title: "Fix the stop" };
  expect(nextOf(failed({ why: "A new session has it", session: told }) as any)).toEqual({ why: "A new session has it", session: told as any });
  // The now above it says it stopped, and a session the reader may not see goes unnamed.
  expect(nextOf(failed({ why: "Its run stopped, and its session has it", session: { private: true } }) as any)).toEqual({ why: "Its session has it", session: null });
  for (const c of [failed(), failed({ why: "x" }, "running"), { ...failed({ why: "x" }), landed_at: 1 }, { ...failed({ why: "x" }), closed_at: 1 }]) expect(nextOf(c as any)).toBeNull();
});
