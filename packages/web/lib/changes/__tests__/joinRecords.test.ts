/**
 * Changes with a record (chg-N) and the rows worked out from checkouts, pull requests and deploy queues are one list:
 * each record takes in its own rows by pull request, landed commit, branch or checkout, nothing is drawn twice, and new
 * work on a finished change's branch is a change of its own (docs/architecture/changes.md CH13).
 */
import { describe, expect, test } from "bun:test";
import type { CheckoutRow } from "@codecast/shared/contracts/checkouts";
import type { QueueCommit } from "@codecast/shared/contracts/deployTargets";
import type { DeployReach } from "@codecast/shared/contracts/deployReach";
import { CHANGE_NOW as now, changeAnswer, changeRow, checkingRun } from "../../../test-helpers/codeChanges";
import { assemble, findChange, withReach, type ChangePullRequest, type RepoChangeRows } from "../assemble";
import { changeLifecycle } from "../lifecycle";
import type { CodeChangeView } from "../record";
import { changeRowOf } from "../rows";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const repo = "acme/app";

const checkout = (branch: string, over: Partial<CheckoutRow> = {}): CheckoutRow => ({
  _id: `mac:${branch}`, device_id: "mac", device_label: "Main Mac", path: `/src/app/.codecast/worktrees/${branch}`, branch, workspace: "team:t1", reported_at: now - MIN,
  repository: repo, upstream: "origin/main", head_sha: "aaaaaaa1111", ahead: 2, behind: 0, fetched_at: now,
  uncommitted: { total: 1, sessions: [{ conversation_id: "c1", session_id: "s1", client: "claude", state: "working", last_activity: now - MIN, paths: ["a.ts"], more: 0 }], unattributed: [], unattributed_more: 0 },
  level: { state: "off", reason: "a worktree" }, ...over,
});
const clean = { total: 0, sessions: [], unattributed: [], unattributed_more: 0 };
const pr = (number: number, over: Partial<ChangePullRequest> = {}): ChangePullRequest => ({ number, repository: repo, title: `PR ${number}`, state: "open", updated_at: now - 5 * MIN, ...over });
const queued = (sha: string, subject: string, ci: QueueCommit["ci"] = "passed"): QueueCommit => ({ sha, subject, at: now - 20 * MIN, main_at: now, author: "a", session: null, tasks: [], ci, ci_url: ci === "failed" ? "https://ci/1" : null });
const queue = (...commits: QueueCommit[]) => [{ name: "web", repository: repo, queue: { groups: [{ commits }] } }];

const list = (changes: CodeChangeView[], rows: Partial<RepoChangeRows> = {}) => assemble({ repository: "Acme/App", now, records: { changes, reader: { id: "u_me" } }, ...rows });
const keys = (cs: ReturnType<typeof list>) => cs.map((c) => c.key).sort();

describe("one row per change", () => {
  test("its branch's checkout and its pull request join it, and its words come from its run", () => {
    const c: CodeChangeView = changeAnswer(1, { branch: "say-why", title: "Say why a run stopped", pr_number: 7, runs: [checkingRun("r1")] });
    const [row, ...rest] = list([c], { checkouts: [checkout("say-why")], pullRequests: [pr(7, { head_ref: "say-why", checks_state: "success" })], titleOf: () => "Run stops" });
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ key: "change:chg-1", where: "say-why · Main Mac", links: { href: "/changes/chg-1", pr: "/pr/acme/app/7" }, refs: { branch: "say-why", pr: 7 } });
    expect(row!.writers.map((w) => w.title)).toEqual(["Run stops"]);
    const lifecycle = changeLifecycle(row!.facts);
    expect(lifecycle.now).toMatchObject({ stage: "check", state: "active" });
    expect(changeRowOf({ ...row!, lifecycle })).toMatchObject({ short_id: "chg-1", title: "Say why a run stopped" });
  });

  test("by branch alone while it is open, and what the checkout holds still reads while its runs are unread", () => {
    const [row, ...rest] = list([changeRow(1, { branch: "say-why" })], { checkouts: [checkout("say-why")] });
    expect(rest).toEqual([]);
    expect(row!.facts.work).toMatchObject({ uncommitted: 1, ahead: 2 });
    expect(changeLifecycle(row!.facts).now).toMatchObject({ stage: "work", state: "active" });
  });

  test("by the shared checkout it is a pass over", () => {
    const main = checkout("main", { path: "/src/app", ahead: 0 });
    expect(keys(list([changeRow(1, { source: "checkout", checkout_key: "mac:/src/app" })], { checkouts: [main] }))).toEqual(["change:chg-1"]);
    // The next pass over the same checkout is not the one that landed.
    expect(keys(list([changeRow(1, { source: "checkout", checkout_key: "mac:/src/app", landed_at: now - MIN, landed_sha: "fee1dead01" })], { checkouts: [main] }))).toEqual(["change:chg-1", "pass:mac:/src/app"]);
  });

  test("by the shared checkout and by the branch its run froze the pass onto", () => {
    const c = changeRow(1, { source: "checkout", checkout_key: "mac:/src/app", branch: "codecast/chg-1", worktree: "chg-1" });
    const frozen = checkout("codecast/chg-1");
    const main = checkout("main", { path: "/src/app", ahead: 0 });
    expect(keys(list([c], { checkouts: [frozen] }))).toEqual(["change:chg-1"]);
    const both = list([c], { checkouts: [frozen, main] });
    expect(keys(both)).toEqual(["change:chg-1"]);
    expect(both[0]!.where).toBe("app · Main Mac");
    const listed = { default_branch: "main", branches: [{ name: "codecast/chg-1", ahead_by: 2, sha: "aaaaaaa1111", committed_at: now }] } as any;
    expect(keys(list([c], { branches: listed }))).toEqual(["change:chg-1"]);
  });

  test("by its landed commits, several to one change, and main's failing CI is read on it", () => {
    const c = changeRow(1, { landed_at: now - 20 * MIN, landed_sha: "BBBBBBB2222", landed_shas: ["aaaaaaa1111", "bbbbbbb2222"] });
    const [row, ...rest] = list([c], { targets: queue(queued("aaaaaaa1111", "One"), queued("bbbbbbb2222", "Two", "failed")) });
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ reach_ref: "acme/app@BBBBBBB2222", links: { ci_run: "https://ci/1" } });
    expect(row!.facts.check).toMatchObject({ ci: "failure", after_land: true });
  });

  test("by its pull request after it landed, whatever became of the branch", () => {
    const c = changeRow(1, { branch: "say-why", pr_number: 7, landed_at: now - MIN, landed_sha: "ccccccc3333" });
    const merged = pr(7, { state: "merged", head_ref: "say-why", merged_at: now - MIN, merge_commit_sha: "ccccccc3333" });
    const rows = list([c], { pullRequests: [merged], targets: queue(queued("ccccccc3333", "Say why (#7)")) });
    expect(keys(rows)).toEqual(["change:chg-1"]);
    expect(rows[0]!.reach_ref).toBe("acme/app#7");
  });
});

describe("what is not the same change", () => {
  const landed = changeRow(1, { branch: "say-why", head_sha: "aaaaaaa1111", landed_at: now - MIN, landed_sha: "ddddddd4444" });

  test("new work on a landed change's branch is a change of its own, and the branch names the new one", () => {
    const rows = list([landed], { checkouts: [checkout("say-why")] });
    expect(keys(rows)).toEqual(["branch:say-why", "change:chg-1"]);
    expect(findChange(rows, "say-why")?.key).toBe("branch:say-why");
    const next = list([landed, changeRow(2, { branch: "say-why" })], { checkouts: [checkout("say-why")] });
    expect(keys(next)).toEqual(["change:chg-1", "change:chg-2"]);
    expect(next.find((c) => c.key === "change:chg-2")!.where).toBe("say-why · Main Mac");
    expect(findChange(next, "say-why")?.key).toBe("change:chg-2");
  });

  test("the worktree a landed change left behind, with nothing new in it, is not drawn beside it", () => {
    expect(keys(list([landed], { checkouts: [checkout("say-why", { uncommitted: clean })] }))).toEqual(["change:chg-1"]);
    expect(keys(list([landed], { checkouts: [checkout("say-why", { uncommitted: clean, head_sha: "eeeeeee5555" })] }))).toEqual(["branch:say-why", "change:chg-1"]);
  });

  test("another pull request on its branch, and a branch of its name on another repository", () => {
    expect(keys(list([changeRow(1, { branch: "say-why", pr_number: 7 })], { pullRequests: [pr(8, { head_ref: "say-why" })] }))).toEqual(["change:chg-1", "pr:8"]);
    expect(keys(list([changeRow(1, { branch: "say-why", repository: "acme/other" })], { checkouts: [checkout("say-why")] }))).toEqual(["branch:say-why"]);
  });

  test("one that ended long ago is history, unless a commit of it still waits on a deploy", () => {
    const old = changeRow(1, { landed_at: now - 30 * DAY, landed_sha: "ddddddd4444" });
    expect(list([old, changeRow(2, { closed_at: now - 30 * DAY })])).toEqual([]);
    expect(keys(list([old], { targets: queue(queued("ddddddd4444", "Old one")) }))).toEqual(["change:chg-1"]);
  });
});

describe("what its runs say", () => {
  const word = (rows: ReturnType<typeof list>) => { const n = changeLifecycle(rows[0]!.facts).now; return [n.stage, n.state]; };
  const green = pr(7, { head_ref: "say-why", checks_state: "success", review_decision: "APPROVED", mergeable_state: "clean" });
  const c = changeRow(1, { branch: "say-why", pr_number: 7 });

  test("nobody is told the landing is their turn while a run of it is unread", () => {
    const rows = { pullRequests: [green] };
    expect(word(list([c], rows))).toEqual(["land", "unknown"]);
    // The same with its checkout beside it, and with commits pushed and nothing checked.
    expect(word(list([c], { ...rows, checkouts: [checkout("say-why", { uncommitted: clean })] }))).toEqual(["land", "unknown"]);
    // Read, and there is none; or nothing took it out: the pull request speaks.
    expect(word(list([changeAnswer(1, { branch: "say-why", pr_number: 7 })], rows))).toEqual(["land", "you"]);
    expect(word(list([changeRow(1, { branch: "say-why", pr_number: 7, source: "named", started_at: undefined })], rows))).toEqual(["land", "you"]);
  });

  test("the newer row of a run speaks, whichever read brought it, and a run only the store has counts", () => {
    const read = (run: ReturnType<typeof checkingRun>, held: ReturnType<typeof checkingRun>[]) =>
      word(assemble({ repository: repo, now, records: { changes: [changeAnswer(1, { runs: [run] })], reader: { id: "u_me" }, runsOf: () => held } }));
    const failed = checkingRun("r1", { status: "failed", fail_reason: "CI failed", updated_at: now });
    expect(read(checkingRun("r1"), [failed])).toEqual(["check", "failed"]);
    expect(read(failed, [checkingRun("r1")])).toEqual(["check", "failed"]);
    expect(read(failed, [checkingRun("r2", { created_at: now })])).toEqual(["check", "active"]);
  });
});

test("a pull request left open on a change dropped long ago is still on the board", () => {
  const dropped = changeRow(1, { branch: "say-why", pr_number: 7, closed_at: now - 30 * DAY });
  expect(keys(list([dropped], { pullRequests: [pr(7, { head_ref: "say-why" })] }))).toEqual(["pr:7"]);
  expect(keys(list([dropped], { pullRequests: [pr(7, { head_ref: "say-why", state: "closed", closed_at: now - DAY })] }))).toEqual([]);
  // The change that took the pull request up since has it.
  expect(keys(list([dropped, changeRow(2, { branch: "say-why" })], { pullRequests: [pr(7, { head_ref: "say-why" })] }))).toEqual(["change:chg-2"]);
});

test("one nothing else speaks for is a row of its own, by chg-N, branch, #N and sha", () => {
  const rows = list([changeRow(1, { branch: "say-why", pr_number: 7, head_sha: "abcdef12345" })]);
  for (const ref of ["chg-1", "CHG-1", "say-why", "#7", "acme/app#7", "abcdef1"]) expect(findChange(rows, ref)?.key).toBe("change:chg-1");
  expect(findChange(rows, "chg-2")).toBeNull();
});

test("a landed change's own read of its reach stands until the store is fed one", () => {
  const reach = { state: "live", targets: [{ target: "web", state: "live", deploy: { short_id: "dp-1" }, now: null }] } as unknown as DeployReach;
  const landed = { branch: "x", landed_at: now - MIN, landed_sha: "ddddddd4444" };
  const [read] = list([changeAnswer(1, { ...landed, reach, reach_read: "read" })]);
  expect(withReach(read!, undefined, false)).toMatchObject({ facts: { reach_read: "read" }, links: { deploys: [{ id: "dp-1" }] } });
  const [unread] = list([changeRow(1, landed)]);
  expect(withReach(unread!, undefined, false).facts.reach_read).toBe("loading");
  const [refused] = list([changeAnswer(1, { ...landed, reach_read: "unreadable" })]);
  expect(withReach(refused!, undefined, false).facts.reach_read).toBe("unreadable");
});
