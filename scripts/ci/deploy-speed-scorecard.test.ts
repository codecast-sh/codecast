// The rules pri-201's done condition is read by (pl-1267): how a push is timed, what a percentile is, which sends count.
import { describe, expect, test } from "bun:test";
import { percentile } from "../../packages/cli/src/bench/stats";
import { cutByGithub, failsTooOften, releaseMs, tally, timePushes, timesOf, verdictAt, type Ci, type Send } from "./deploy-speed-scorecard";

const MIN = 60_000;
const NOW = 1000 * MIN;
const sha = (c: string) => c.repeat(40);
const main = (conclusion: string, at: number, status = "completed"): Ci => ({
  requests: [{ run_kind: "main", conclusion }],
  runs: [{ name: "codecast-ci", kind: "runner", run_kind: "main", status, conclusion, updated_at: at, main_verdict_at: null }],
});
const landed = (mainVerdictAt: number | null): Ci => ({
  requests: [{ run_kind: "landing", conclusion: "success" }],
  runs: [{ name: "codecast-ci", kind: "runner", run_kind: "landing", status: "completed", conclusion: "success", updated_at: 90 * MIN, main_verdict_at: mainVerdictAt }],
});
const superseded = (by: string): Ci => ({ requests: [{ run_kind: "main", conclusion: `superseded by ${by}` }], runs: [] });

describe("percentile", () => {
  const p = (q: number, ms: Array<number | null>) => percentile(timesOf(ms.map((m) => ({ ms: m }))), q);
  test("is a time that happened, never one between two, with pending ones left out", () => {
    const ten = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1];
    expect(p(0.5, ten)).toBe(5);
    expect(p(0.9, ten)).toBe(9);
    expect(p(0.9, [...ten, 11, null])).toBe(10);
    expect(p(0.9, [null])).toBeNull();
  });
  test("a miss sorts last, so more than 1 in 10 of them leaves no p90", () => {
    expect(p(0.9, [Infinity, ...Array(9).fill(1)])).toBe(1);
    expect(p(0.9, [Infinity, Infinity, ...Array(8).fill(1)])).toBe(Infinity);
  });
});

describe("a push's verdict", () => {
  const time = async (at: number, ci: Record<string, Ci>, first = sha("a")) =>
    (await timePushes([{ sha: first, at }], async (s) => ci[Object.keys(ci).find((k) => k.startsWith(s))!]!, NOW))[0]!;

  test("is its main run's end, red as much as green", async () => {
    expect((await time(100 * MIN, { [sha("a")]: main("success", 104 * MIN) })).ms).toBe(4 * MIN);
    expect((await time(100 * MIN, { [sha("a")]: main("failure", 106 * MIN) })).ms).toBe(6 * MIN);
    // GitHub dates a push to the second: 300.4 s is 5 minutes, not over them.
    expect((await time(100 * MIN, { [sha("a")]: main("success", 105 * MIN + 400) })).ms).toBe(5 * MIN);
  });
  test("is at once when main took its landing run, and not before main did", async () => {
    expect((await time(100 * MIN, { [sha("a")]: landed(100 * MIN - 500) })).ms).toBe(0);
    expect(verdictAt(landed(null))).toBeNull();
  });
  test("of a replaced push is that of the push that replaced it, through a chain, from its own push", async () => {
    const t = await time(100 * MIN, { [sha("a")]: superseded("bbbbbbbbbb"), [sha("b")]: superseded("cccccccccc"), [sha("c")]: main("success", 107 * MIN) });
    expect(t).toMatchObject({ ms: 7 * MIN, by: "cccccccccc" });
  });
  test("that never came is a miss, never dropped: a broken run, no run, or a replacement with none", async () => {
    expect((await time(100 * MIN, { [sha("a")]: main("infra", 101 * MIN) })).ms).toBe(Infinity);
    expect((await time(100 * MIN, { [sha("a")]: { requests: [], runs: [] } })).ms).toBe(Infinity);
    expect((await time(100 * MIN, { [sha("a")]: superseded("bbbbbbbbbb"), [sha("b")]: main("infra", 101 * MIN) })).ms).toBe(Infinity);
  });
  test("is pending only while it can still come within 5 minutes", async () => {
    expect((await time(NOW - 4 * MIN, { [sha("a")]: main("", NOW, "in_progress") })).ms).toBeNull();
    expect((await time(NOW - 6 * MIN, { [sha("a")]: main("", NOW, "in_progress") })).ms).toBe(Infinity);
  });
});

describe("sends", () => {
  const send = (o: Partial<Send>): Send => ({ short_id: "dp-1", repository: "codecast-sh/codecast", target: "cli", status: "live", created_at: 100 * MIN, live_at: 104 * MIN, url: "https://dl.codecast.sh/latest.json", note: null, ...o });

  test("count apart when cancelled, superseded or still going", () => {
    const t = tally([send({}), send({ status: "failed" }), send({ status: "cancelled" }), send({ status: "cancelled", note: "superseded by dp-2, never reported live" }), send({ status: "queued" })]);
    expect(t).toEqual({ live: 1, failed: 1, cancelled: 1, superseded: 1, open: 1 });
  });
  test("may fail 1 in 10 and no more", () => {
    expect(failsTooOften({ live: 9, failed: 1, cancelled: 0, superseded: 0, open: 0 })).toBe(false);
    expect(failsTooOften({ live: 8, failed: 1, cancelled: 5, superseded: 5, open: 5 })).toBe(true);
  });
  test("a CLI release is timed from requested to live, and one stuck past 10 minutes is over", () => {
    expect(releaseMs(send({}), NOW)).toBe(4 * MIN);
    expect(releaseMs(send({ status: "failed", live_at: null }), NOW)).toBeNull();
    expect(releaseMs(send({ status: "running", live_at: null }), NOW)).toBe(Infinity);
    expect(releaseMs(send({ status: "running", live_at: null, created_at: NOW - MIN }), NOW)).toBeNull();
  });
  test("GitHub cut a release whose url is a GitHub run", () => {
    expect(cutByGithub(send({}))).toBe(false);
    expect(cutByGithub(send({ url: "https://github.com/codecast-sh/codecast/actions/runs/51522858621" }))).toBe(true);
  });
});
