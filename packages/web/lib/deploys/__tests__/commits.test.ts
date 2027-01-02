// Changes on their way to main and their times (changes.md CH13).
import { describe, expect, test } from "bun:test";
import type { ShippingRun, ShippingShipper } from "@codecast/shared/contracts/deployTargets";
import { landingSince, isLandingStation } from "@codecast/shared/contracts/deployTargets";
import { onTheirWay } from "../commits";
import { deployTimes, left, spanWords, toMain, tripsOf } from "../forecast";
import type { TeamDeployRow } from "../targets";

const NOW = 1_800_000_000_000, MIN = 60_000;
const sha = (c: string) => c.repeat(40);
const deploy = (id: string, target: string, status: string, at: number, over: object = {}): TeamDeployRow => ({
  _id: `_${id}`, workspace: "team:t", target, repository: "o/r", short_id: id, status, action: "deploy", rollback_of: null, sha: sha("a"), previous_sha: null, version: null, url: null,
  started_by: null, note: null, commits: 0, sessions: [], commit_rows: [], created_at: at, live_at: status === "live" ? at + 4 * MIN : null, finished_at: null, ...over,
} as TeamDeployRow);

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
});
