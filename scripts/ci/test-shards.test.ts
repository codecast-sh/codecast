import { describe, expect, test } from "bun:test";

import { junitTimes, shard, SUITES, testFiles, timings } from "./test-shards";

describe("test-shards", () => {
  test("every test file of each suite lands in exactly one shard", () => {
    for (const pkg of Object.keys(SUITES)) {
      const files = testFiles(pkg);
      expect(files.length, pkg).toBeGreaterThan(100);
      for (const n of [1, 3, 4, 8]) {
        const all = shard(files, {}, n).flat().sort();
        expect(all, `${pkg} ${n}`).toEqual(files);
      }
    }
  });

  test("fills shards by recorded time, longest first", () => {
    const times = { a: 10, b: 6, c: 5, d: 4, e: 1 };
    const shards = shard(Object.keys(times), times, 2);
    const load = (s: string[]) => s.reduce((n, f) => n + times[f as keyof typeof times], 0);
    expect(shards.map(load).sort()).toEqual([12, 14]);
  });

  test("a shard of parallel workers is never filled past its longest file's time", () => {
    // Four workers: the 40s file alone sets its shard's time, so the rest go to the other shard.
    const times = { long: 40, a: 10, b: 10, c: 10, d: 10, e: 10, f: 10 };
    const shards = shard(Object.keys(times), times, 2, 4);
    expect(shards.find((s) => s.includes("long"))).toEqual(["long"]);
    // One worker is the plain least-loaded fill.
    const load = (s: string[]) => s.reduce((n, f) => n + times[f as keyof typeof times], 0);
    expect(shard(Object.keys(times), times, 2, 1).map(load)).toEqual([50, 50]);
  });

  test("a per-file cost moves files off the shard holding many short ones", () => {
    const skewed = { big: 40, ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`s${i}`, 1])) };
    const loads = (fileCost: number) => shard(Object.keys(skewed), skewed, 2, 1, fileCost).map((s) => s.reduce((n, f) => n + skewed[f as keyof typeof skewed] + fileCost, 0)).sort((a, b) => a - b);
    // With no file cost the 40 small files make one 40s shard beside the big file's; at 1s a file they cost 80s, so
    // the big file's shard takes ten of them (61s against 60s).
    expect(loads(0)).toEqual([40, 40]);
    expect(loads(1)).toEqual([60, 61]);
  });

  test("shard 1 gets less when its job runs a step of its own", () => {
    const times = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`f${i}`, 10]));
    // Two workers and 10s of its own: 10 + 30/2 and 50/2, so both end at 25s.
    expect(shard(Object.keys(times), times, 2, 2, 0, 10).map((s) => s.length)).toEqual([3, 5]);
  });

  test("a file that slows the ones beside it leaves its shard less, without counting as longer itself", () => {
    const times = { heavy: 4, a: 2, b: 2, c: 2, d: 2, e: 2, f: 2 };
    const beside = (shards: string[][]) => shards.find((s) => s.includes("heavy"))!.length - 1;
    expect(beside(shard(Object.keys(times), times, 2, 2))).toBe(2);
    expect(beside(shard(Object.keys(times), times, 2, 2, 0, 0, { heavy: 4 }))).toBe(1);
    // A weight that names no file of the suite would balance nothing.
    for (const [pkg, suite] of Object.entries(SUITES)) for (const f of Object.keys(suite.beside ?? {})) expect(testFiles(pkg)).toContain(f);
  });

  test("a file with no recorded time counts as the median", () => {
    const shards = shard(["slow", "new", "x", "y"], { slow: 9, x: 1, y: 1 }, 2);
    expect(shards.find((s) => s.includes("slow"))).toEqual(["slow"]);
  });

  test("the timings file names every file of a shard in ms, so bun starts the slowest and the unrecorded first", () => {
    expect(timings(["slow", "new", "x", "zero"], { slow: 9.5, x: 1, zero: 0, elsewhere: 3 })).toEqual({ version: 1, files: { slow: 9500, new: 9500, x: 1000, zero: 1 } });
  });

  test("reads one time per file from bun's JUnit report", () => {
    const xml = `<testsuites>\n  <testsuite name="a.test.ts" file="a.test.ts" time="1.234">\n    <testsuite name="inner" time="9">\n    </testsuite>\n  </testsuite>\n</testsuites>`;
    expect(junitTimes(xml)).toEqual({ "a.test.ts": 1.2 });
  });
});
