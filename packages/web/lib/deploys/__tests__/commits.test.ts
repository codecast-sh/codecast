// The commit list and its times (deploys.md DP22).
import { describe, expect, test } from "bun:test";
import type { ShippingRun, ShippingShipper } from "@codecast/shared/contracts/deployTargets";
import { landingSince, isLandingStation } from "@codecast/shared/contracts/deployTargets";
import { commitsOnMain, deploysShown, liveIn, onTheirWay, wayWords } from "../commits";
import { deployTimes, left, spanWords, toMain, tripsOf } from "../forecast";
import type { DeployTargetRow, TeamDeployRow } from "../targets";

const NOW = 1_800_000_000_000, MIN = 60_000;
const sha = (c: string) => c.repeat(40);
const deploy = (id: string, target: string, status: string, at: number, over: object = {}): TeamDeployRow => ({
  _id: `_${id}`, workspace: "team:t", target, repository: "o/r", short_id: id, status, action: "deploy", rollback_of: null, sha: sha("a"), previous_sha: null, version: null, url: null,
  started_by: null, note: null, commits: 0, sessions: [], commit_rows: [], created_at: at, live_at: status === "live" ? at + 4 * MIN : null, finished_at: null, ...over,
} as TeamDeployRow);
const waits = (s: string, main_at: number, over: object = {}) => ({ sha: s, subject: "x", at: main_at, author: "Ana", session: null, tasks: [], main_at, ci: "passed", ci_url: null, ...over });
const target = (name: string, commits: object[] = [], over: object = {}): DeployTargetRow => ({
  _id: name, workspace: "team:t", team_id: "t", name, repository: "o/r", runs: "here", policy: "release", paths: [],
  queue: { known: true, truncated: false, commits: commits.length, untouched: 0, head_sha: null, head_ci: "passed", head_ci_url: null, shown: commits.length, groups: commits.length ? [{ key: "none", session: null, commits, ci: "passed" }] : [] }, ...over,
} as unknown as DeployTargetRow);
const past = (name: string) => [1, 2, 3, 4, 5, 6].map((i) => deploy(`dp-${name}${i}`, name, "live", NOW - i * 1000 * MIN));
const list = (targets: DeployTargetRow[], deploys: TeamDeployRow[], over: object = {}) => commitsOnMain({ targets, deploys, productions: [], shippers: [], now: NOW, ...over });

describe("commits on main", () => {
  test("a commit several targets carry is one row, and waits until the last of them is live", () => {
    const { next, live } = list(
      [target("web"), target("backend", [waits(sha("b"), NOW - MIN)])],
      [...past("web"), ...past("backend"), deploy("dp-w", "web", "live", NOW - 5 * MIN, { sha: sha("b"), commit_rows: [{ sha: sha("b"), subject: "x (#7)" }, { sha: sha("c"), subject: "y" }] })],
    );
    expect(next.map((c) => [c.sha[0], c.stops.map((s) => `${s.target}:${s.state}`).sort()])).toEqual([["b", ["backend:waiting", "web:live"]]]);
    expect(live.map((c) => c.sha[0])).toEqual(["c"]);
    expect(liveIn(next[0])!.mid).toBe(4 * MIN);
    expect(deploysShown(live, [{ _id: "_dp-w", short_id: "dp-w" }])).toEqual(["_dp-w"]);
  });
  test.each([["can't be read", { known: false }, false], ["is still being read", { reading: true }, true]] as const)("while a target's queue %s, no commit it may owe is called live everywhere", (_, state, reading) => {
    const backend = target("backend"); Object.assign(backend.queue, state);
    const { next, live, unread } = list(
      [target("web", [waits(sha("d"), NOW)]), backend, target("ios", [], { record_only: true, queue: { ...backend.queue } }), target("api", [], { repository: "o/other" })],
      [...past("web"), deploy("dp-w", "web", "live", NOW - 5 * MIN, { commit_rows: [{ sha: sha("b"), subject: "x" }, { sha: sha("c"), subject: "y" }] }), deploy("dp-k", "backend", "live", NOW - 9 * MIN, { commit_rows: [{ sha: sha("c"), subject: "y" }] })],
    );
    expect(unread).toEqual([{ target: "backend", name: "backend", repository: "o/r", reading }]);
    expect(Object.fromEntries(live.map((c) => [c.sha[0], c.unread]))).toEqual({ b: ["backend"], c: [] });
    expect(next.map((c) => [c.sha[0], liveIn(c)])).toEqual([["d", null]]);
  });
  test("what is going out is timed from when it began; what waits behind it goes after it", () => {
    const t = target("web", [waits(sha("d"), NOW), waits(sha("b"), NOW - MIN)]);
    const { next } = list([t], [...past("web"), deploy("dp-w", "web", "running", NOW - 3 * MIN, { sha: sha("b") })]);
    expect(next.map((c) => [c.sha[0], c.stops[0].state, liveIn(c)!.mid / MIN])).toEqual([["d", "waiting", 5], ["b", "going", 1]]);
  });
  test("a failed deploy shows on what it left behind; a pause, a press and red CI have no time", () => {
    const q = [waits(sha("b"), NOW)];
    expect(list([target("web", q)], [deploy("dp-f", "web", "failed", NOW), ...past("web")]).next[0].stops[0]).toMatchObject({ state: "failed", deploy: "dp-f" });
    const held = (t: DeployTargetRow, over = {}) => { const c = list([t], past("web"), over).next[0]; return [c.stops[0].held, liveIn(c)]; };
    expect(held(target("web", q, { policy: "press" }))).toEqual(["press", null]);
    const red = target("web", q); red.queue.head_ci = "failed";
    expect(held(red)).toEqual(["ci", null]);
    expect(held(target("web", q), { productions: [{ workspace: "team:t", repository: "o/r", pause: { by: "Ana" } }] })).toEqual(["paused", null]);
  });
  test("a commit rolled back reads as waiting, though an earlier deploy took it out", () => {
    const { next, live } = list([target("web", [waits(sha("b"), NOW)])], [deploy("dp-1", "web", "live", NOW - 60 * MIN, { commit_rows: [{ sha: sha("b"), subject: "x" }] })]);
    expect([next.length, live.length]).toEqual([1, 0]);
  });
});

describe("how long a change has left", () => {
  const shipped = (mins: number, i: number, landing = 8): ShippingShipper => ({ run_id: `r${i}`, task_short_id: null, merged_sha: null, spawner_conversation_id: null, user_id: null, stand_in: false, created_at: NOW - i * 1000 * MIN - mins * MIN, merged_at: NOW - i * 1000 * MIN, landing_at: NOW - i * 1000 * MIN - landing * MIN });
  const trips = tripsOf([20, 30, 40, 60, 90, 120, 180, 240].map((m, i) => shipped(m, i + 1)));
  const run = (o: object = {}) => ({ _id: "r", status: "running", created_at: NOW - 50 * MIN, updated_at: NOW, current_node_id: "direct_review", node_statuses: [], ...o }) as unknown as ShippingRun;
  test("only trips longer than this one so far count, and too few give no time", () => {
    expect(left([20, 30, 40, 60, 90, 120, 180, 240].map((m) => m * MIN), 50 * MIN)).toEqual({ low: 40 * MIN, mid: 70 * MIN, high: 130 * MIN });
    expect(left([1, 2, 3], 0)).toBeNull();
    expect(toMain(run({ created_at: NOW - 200 * MIN }), { kind: "moving" }, trips, NOW)).toBeNull();
  });
  test("a landing is timed against landings; a change that is held or stopped has no time", () => {
    const landing = run({ current_node_id: "land__ship", node_statuses: [{ node_id: "land__rebase", status: "completed", started_at: NOW - 3 * MIN }, { node_id: "land__ship", status: "running", started_at: NOW - 2 * MIN }] });
    expect(toMain(landing, { kind: "moving" }, trips, NOW)).toMatchObject({ mid: 5 * MIN, landing: true });
    expect(toMain(run(), { kind: "moving" }, trips, NOW)).toMatchObject({ mid: 70 * MIN, landing: false });
    for (const kind of ["person", "failed", "held", "limit", "stalled", "unknown"] as const) expect(toMain(run(), { kind }, trips, NOW)).toBeNull();
  });
  test("a server that sends no merge times gives none; a deploy never finished is not timed", () => {
    expect(tripsOf([{ created_at: NOW }])).toEqual({ main: [], landing: [] });
    expect(deployTimes([deploy("a", "web", "live", NOW), deploy("b", "web", "running", NOW), deploy("c", "web", "live", NOW, { action: "rollback" })])).toEqual([4 * MIN]);
  });
  test("times read at the precision they have", () => {
    expect(spanWords({ low: 7.8 * MIN, mid: 0, high: 8.2 * MIN })).toBe("8m");
    expect(spanWords({ low: 26 * MIN, mid: 0, high: 98 * MIN })).toBe("25m to 1h 45m");
  });
  test("landing stations", () => {
    expect(["land", "land__rebase", "merge", "ship__merge"].map(isLandingStation)).toEqual([true, true, true, true]);
    expect(["start", "direct_review", "landed", null].map(isLandingStation)).toEqual([false, false, false, false]);
    expect(landingSince([{ node_id: "land__ship", started_at: 5 }, { node_id: "land", started_at: 3 }, { node_id: "ci", started_at: 1 }])).toBe(3);
  });
  test("read down toward live: what nothing can time, then the longest wait, the line, and what is landing", () => {
    const st = (kind: string, place?: number) => ({ kind, place, state: { word: "", tone: "muted" }, since: 0 }) as any;
    const items = [
      { run: run({ _id: "landing", current_node_id: "land", node_statuses: [{ node_id: "land", started_at: NOW }] }), status: st("moving") },
      { run: run({ _id: "second" }), status: st("line", 2) }, { run: run({ _id: "third" }), status: st("line", 3) },
      { run: run({ _id: "fresh", created_at: NOW }), status: st("moving") }, { run: run({ _id: "asks" }), status: st("person") },
    ];
    const rows = onTheirWay(items, { trips, deploy: { low: MIN, mid: 2 * MIN, high: 3 * MIN }, now: NOW });
    expect(rows.map((x) => x.run._id)).toEqual(["asks", "fresh", "third", "second", "landing"]);
    expect(rows.at(-1)!.live!.mid).toBe(10 * MIN);
    // Ahead in the line, yet longer on its way than any past landing: it lands no later than the one behind it.
    const old = run({ _id: "old", current_node_id: "land", node_statuses: [{ node_id: "land", started_at: NOW - 900 * MIN }] });
    const behind = run({ _id: "behind", current_node_id: "land", node_statuses: [{ node_id: "land", started_at: NOW }] });
    const line = onTheirWay([{ run: old, status: st("line", 1) }, { run: behind, status: st("line", 2) }], { trips, deploy: null, now: NOW });
    expect(line.map((x) => [x.run._id, x.main?.mid])).toEqual([["behind", 8 * MIN], ["old", 8 * MIN]]);
    // Nor later when its own past says so.
    const slow = onTheirWay([{ run: run({ _id: "slow" }), status: st("line", 1) }, { run: behind, status: st("line", 2) }], { trips, deploy: null, now: NOW });
    expect(slow.map((x) => [x.run._id, x.main?.mid])).toEqual([["behind", 8 * MIN], ["slow", 8 * MIN]]);
  });
  test("a fix says what broke and that its session has it", () => {
    const say = (word: string) => wayWords({}, { kind: "moving", state: { word, tone: "yellow" } }).word;
    expect(say("Fixing check failures")).toBe("CI failed, back with its session");
    expect(say("Fixing review findings")).toBe("Review found issues, back with its session");
    expect(say("Check, Local CI and review")).toBe("CI and review running");
    expect(say("start")).toBe("Starting");
    expect(say("CI and review running")).toBe("CI and review running");
  });
});
