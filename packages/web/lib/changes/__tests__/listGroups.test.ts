/**
 * The changes list's model (docs/architecture/changes.md CH4, CH13): which group a change sits in and in what order,
 * whose it is, what a flow run with no record is laid on, and which rows a filter keeps.
 */
import { describe, expect, test } from "bun:test";
import type { ShippingRun } from "@codecast/shared/contracts/deployTargets";
import type { CodeChangeRow } from "@codecast/shared/contracts/codeChange";
import { CHANGE_NOW as now, changeAnswer, changeRow, checkingRun } from "../../../test-helpers/codeChanges";
import type { RepoChange } from "../../../hooks/useChangesOf";
import { assemble, type AssembledChange, type ChangePullRequest } from "../assemble";
import { recordRow } from "../joinRecords";
import { changeLifecycle } from "../lifecycle";
import { asListed, changeHref, changeTitle, effectiveFilters, filterParams, filtersPage, filtersOf, groupList, listGroupOf, passes, rowTime, wantsStanding } from "../listGroups";
import { changeOwners, isMine, type PeopleBook } from "../owner";
import type { CodeChangeView } from "../record";
import { layRuns, type RunRows } from "../runRows";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const repo = "acme/app";
const whole = (c: AssembledChange): RepoChange => ({ ...c, lifecycle: changeLifecycle(c.facts) });
const one = (c: CodeChangeView) => whole(recordRow(c, { changes: [c], reader: { id: "u_me" } }, true));
const pr = (number: number, over: Partial<ChangePullRequest> = {}): ChangePullRequest => ({ number, repository: repo, title: `PR ${number}`, state: "open", updated_at: now - 5 * MIN, ...over });
const shipRun = (id: string, over: Partial<ShippingRun> = {}): ShippingRun => ({ ...(checkingRun(id) as unknown as ShippingRun), workflow_slug: "change", project_path: "/src/app", task_id: null, task_short_id: null, task_title: null, pr: null, spawner_conversation_id: null, ...over } as ShippingRun);
const lay = (rows: AssembledChange[], runs: ShippingRun[], over: Partial<RunRows> = {}) =>
  layRuns(repo, rows, { runs, shippers: [], checkouts: [{ path: "/src/app", repository: repo }] as RunRows["checkouts"], readerOf: () => ({ id: "u_me" }), tasksOfPull: () => [], ...over });

describe("groups", () => {
  test("a stopped change needs attention only while nobody has it: a session's moves, and one behind a blocker waits", () => {
    const at = (owed?: object) => {
      const c = one(changeAnswer(2, { runs: [checkingRun("r2", { status: "failed", current_node_id: "ci", node_statuses: [{ node_id: "ci", status: "failed" }], ...(owed ? { owed } : {}) } as never)] }));
      return [listGroupOf(c, now), c.lifecycle.now.detail];
    };
    expect(at()).toEqual(["you", null]);
    expect(at({ by: "nobody", why: "Its session could not be reached" })).toEqual(["you", null]);
    expect(at({ by: "session", why: "A new session has it" })).toEqual(["check", "a session has it"]);
    expect(at({ by: "blocked", why: "Waits for ct-7" })).toEqual(["check", "waits for ct-7"]);
    // A server from before said only why.
    expect(at({ why: "A new session has it" })).toEqual(["you", null]);
  });

  test("with what waits on someone, else by how near it is to live, then shipped or closed", () => {
    const at = (c: CodeChangeView) => listGroupOf(one(c), now);
    expect(at(changeAnswer(1, { runs: [checkingRun("r1")] }))).toBe("check");
    expect(at(changeAnswer(2, { runs: [checkingRun("r2", { status: "failed", current_node_id: "ci", node_statuses: [{ node_id: "ci", status: "failed" }] } as never)] }))).toBe("you");
    expect(at(changeAnswer(3, { landed_at: now - MIN, landed_sha: "fee1dead01", deploys: false }))).toBe("shipped");
    expect(at(changeAnswer(4, { closed_at: now - MIN }))).toBe("closed");
  });

  test("a record alone still says it landed or closed, and one that landed long ago is shipped whatever its deploy did", () => {
    expect(listGroupOf(one(changeRow(1, { landed_at: now - 40 * DAY, landed_sha: "fee1dead01" })), now)).toBe("shipped");
    expect(listGroupOf(one(changeRow(2, { closed_at: now - 40 * DAY })), now)).toBe("closed");
  });

  test("shipped and closed run by when they ended, the open groups by what moved last", () => {
    const rows = [
      changeRow(1, { landed_at: now - 3 * DAY, landed_sha: "aaaaaaa1", updated_at: now }),
      changeRow(2, { landed_at: now - DAY, landed_sha: "bbbbbbb1", updated_at: now - DAY }),
      changeAnswer(3, { updated_at: now - 20 * MIN, runs: [checkingRun("r3")] }),
      changeAnswer(4, { updated_at: now - 2 * MIN, runs: [checkingRun("r4")] }),
    ].map(one);
    const ids = Object.fromEntries(groupList(rows, now).map((g) => [g.id, g.changes.map((c) => c.record!.short_id)]));
    expect(ids).toEqual({ you: [], deploy: [], land: [], check: ["chg-4", "chg-3"], work: [], parked: [], shipped: ["chg-2", "chg-1"], closed: [] });
    expect(rowTime(rows[0]!)).toBe(now - 3 * DAY);
  });

  test("a record nothing held speaks for waits on the list's read; one that says where it stands does not", () => {
    const wants = (c: CodeChangeView) => wantsStanding(one(c), now);
    expect(wants(changeRow(1))).toBe(true);
    expect(wants(changeAnswer(1, { runs: [checkingRun("r1")] }))).toBe(false);
    expect(wants(changeRow(2, { landed_at: now, landed_sha: "fee1dead01" }))).toBe(true);
    expect(wants(changeAnswer(2, { landed_at: now, landed_sha: "fee1dead01", reach_read: "read", deploys: false }))).toBe(false);
    // One from long ago is history, and one a person dropped is over.
    expect(wants(changeRow(3, { landed_at: now - 40 * DAY, landed_sha: "fee1dead01" }))).toBe(false);
    expect(wants(changeRow(4, { closed_at: now }))).toBe(false);
  });
});

describe("whose it is", () => {
  const book: PeopleBook = { byLogin: (l) => (l === "dana" ? "u_dana" : null), bySession: (id) => (id === "c1" ? "u_ses" : null), byDevice: (d) => (d === "mac" ? "u_me" : null) };
  const none = { writers: [] as AssembledChange["writers"] };
  const by = (x: AssembledChange["by"], writers = none.writers) => changeOwners({ by: x, writers }, book);
  test("the record's owner first, then the pull request's author, its sessions' people, its devices, its commit's author", () => {
    expect(changeOwners({ record: changeRow(1) as CodeChangeRow, writers: [], by: { login: "dana" } }, book)).toEqual({ ids: ["u_me"], name: null });
    const writers = [{ conversation_id: "c1", title: null, state: "finished" as const, href: null }];
    expect(by({ login: "dana", devices: ["mac"] }, writers)).toEqual({ ids: ["u_dana"], name: "dana" });
    // An author nobody here is: named, and nobody's Mine.
    expect(by({ login: "stranger" }, writers)).toEqual({ ids: [], name: "stranger" });
    expect(by({ devices: ["mac"] }, writers).ids).toEqual(["u_ses"]);
    expect(by({ devices: ["mac"], author: "D" }).ids).toEqual(["u_me"]);
    expect(by({ author: "D" })).toEqual({ ids: [], name: "D" });
    expect(isMine(by(undefined), "u_me")).toBe(false);
    expect(isMine(by({ devices: ["mac"] }), null)).toBe(false);
  });
});

describe("runs with no record", () => {
  test("on their pull request, on the open pull request naming their task, else a row of their own", () => {
    const rows = assemble({ repository: repo, now, pullRequests: [pr(7, { head_ref: "a" }), pr(8, { head_ref: "b" })] });
    const laid = lay(rows, [
      shipRun("r1", { pr: { number: 7, repository: repo, head_sha: "abc1234" } as never }),
      shipRun("r2", { task_id: "t8" as never }),
      shipRun("r3", { task_short_id: "ct-3", task_title: "On its own" }),
    ], { tasksOfPull: (n) => (n === 8 ? ["t8"] : []) });
    expect(laid.map((c) => [c.refs.pr, c.ship?._id ?? null])).toEqual(expect.arrayContaining([[7, "r1"], [8, "r2"], [null, "r3"]]));
    expect(laid).toHaveLength(3);
    expect(changeTitle(whole(laid.find((c) => c.ship?._id === "r3")!))).toBe("On its own");
  });

  test("a merged run draws nothing, and one that names a held change is that change's row", () => {
    const c = changeRow(1);
    const rows = [recordRow(c, { changes: [c] }, true)];
    const laid = lay(rows, [shipRun("r1", { change_id: c._id } as never), shipRun("r2", { merged_sha: "fee1dead01", merge: { sha: "fee1dead01" } } as never)]);
    expect(laid.map((x) => [x.key, x.ship?._id])).toEqual([["change:chg-1", "r1"]]);
  });
});

describe("filters", () => {
  test("Mine, a repository and a task narrow the list, and ride the address both ways", () => {
    const c = one(changeRow(1, { task_id: "t1" }));
    const who = { me: "u_me", owners: { ids: ["u_me"], name: null }, task: { id: "t1", short_id: "ct-1", title: null } };
    const f = filtersOf(new URLSearchParams("mine=1&repo=Acme/App&task=CT-1"));
    expect(f).toEqual({ mine: true, repository: repo, task: "ct-1" });
    expect(passes(c, f, who)).toBe(true);
    expect(passes(c, f, { ...who, me: "u_other" })).toBe(false);
    expect(passes(c, { ...f, repository: "acme/other" }, who)).toBe(false);
    expect(passes(c, { ...f, task: "ct-2" }, who)).toBe(false);
    expect(filterParams(f)).toEqual({ mine: "1", repo, task: "ct-1" });
    expect(filterParams(filtersOf(new URLSearchParams("")))).toEqual({ mine: null, repo: null, task: null });
  });
});

describe("what a row says", () => {
  const reach = (state: "failed" | "live") => ({ state, sha: null, targets: [{ target: "web", state }] }) as never;
  const out = (at: number, state: "failed" | "live") => one(changeAnswer(1, { landed_at: at, landed_sha: "fee1dead01", deploys: true, reach: reach(state), reach_read: "read" }));

  test("a landing from long ago reads as history, a recent one as its deploy went", () => {
    const old = asListed(out(now - 40 * DAY, "failed"), now);
    expect([old.lifecycle.now.word, old.lifecycle.now.tone, listGroupOf(old, now)]).toEqual(["on main", "muted", "shipped"]);
    // How that deploy ended is still there for whoever looks, and nothing reads as passed.
    expect(old.lifecycle.stages.find((s) => s.id === "deploy")).toMatchObject({ state: "unknown", line: "web failed" });
    const recent = asListed(out(now - DAY, "failed"), now);
    expect([recent.lifecycle.now.word, listGroupOf(recent, now)]).toEqual(["deploy failed", "you"]);
    const live = out(now - 40 * DAY, "live");
    expect(asListed(live, now)).toBe(live);
  });

  test("a commit is called by its subject, less the pull request the row names beside it", () => {
    const target = { name: "web", repository: repo, queue: { groups: [{ commits: [{ sha: "d15ec7d15ec7", subject: "Say why a run stopped (#90)", at: now - MIN, author: "a", tasks: [], session: null, branch: null }] }] } };
    const rows = assemble({ repository: repo, now, checkouts: [], pullRequests: [], targets: [target] as never, branches: null, titleOf: () => null }).map(whole);
    expect(rows.map(changeTitle)).toEqual(["Say why a run stopped"]);
    expect(changeHref(rows[0]!)).toContain("d15ec7d");
  });

  test("filters are each workspace's own, and Mine is nothing to go by where every change is the reader's", () => {
    expect(filtersPage("team:a")).not.toBe(filtersPage("team:b"));
    const f = { mine: true, repository: repo, task: null };
    expect(effectiveFilters(f, true)).toEqual({ ...f, mine: false });
    expect(effectiveFilters(f, false)).toBe(f);
  });
});
