#!/usr/bin/env bun
// Splits a package's test files into CI shards of about equal run time, by the
// time each file took on a recent run (scripts/ci/test-times.json). `bun test
// --shard` splits by file count, and a few slow files then make one shard the
// whole run's tail: 49s to 136s across eight web shards on 2026-11-25.
//
//   bun scripts/ci/test-shards.ts <package> <k>/<n>   the files of shard k, one per line
//     [<timings.json>]                                also write their times for `bun test --timings`, which
//                                                     starts the slowest first: a 200s file begun last ends the shard late
//   bun scripts/ci/test-shards.ts --record <dir>...   rewrite test-times.json from JUnit
//                                                     reports (gh run download <run> -p 'junit-*')
//
// Every file lands in exactly one shard, recorded or not: a file with no
// recorded time counts as the median, so a stale record only costs balance.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "../..");
const TIMES_PATH = join(import.meta.dir, "test-times.json");

/**
 * What each package's test job hands bun, relative to the package: where it looks, what its bunfig ignores, and how
 * many files a shard runs at once (--parallel on a runner's four CPUs; convex's one GitHub process is never split).
 * `fileCost` is what each file costs beyond its JUnit time, which leaves out loading the file and its imports. convex's
 * files are small and many: counted free, 1,173 of its 1,301 fell in one shard of three, which took 404s beside 109s
 * and 130s on 2026-12-25 (ct-118651). web's cost 0.02-0.10s. cli's cost under 0.1s on a pool host (636 of them ran in
 * 12s on four workers) and up to 0.3s on GitHub's; counted at 0.85s, their shard stood nearly idle beside one long file.
 * `firstShard` is how long shard 1's job spends on a step of its own (web's perf budgets), so it gets that much less.
 * `beside` is what a file costs the ones running with it: convex's moduleLoad starts a child for each of its modules, as
 * many at once as the runner has CPUs, and its own time leaves that out. Its shard took 309s beside 196s and 241s on
 * 2027-01-01, and weighed at 300s of one worker still 352s beside 270s and 313s.
 */
export const SUITES: Record<string, { roots: string[]; ignore: RegExp[]; workers: number; fileCost: number; firstShard?: number; beside?: Record<string, number> }> = {
  "packages/web": { roots: ["."], ignore: [], workers: 4, fileCost: 0.07, firstShard: 60 },
  "packages/cli": { roots: ["src"], ignore: [/^src\/computer\//], workers: 4, fileCost: 0.15 },
  "packages/convex": { roots: ["convex", "scripts"], ignore: [], workers: 4, fileCost: 0.3, beside: { "convex/moduleLoad.test.ts": 500 } },
};

const TEST_FILE = /(\.test|_test|\.spec|_spec)\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;

function walk(dir: string, out: string[]): string[] {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "node_modules" || ent.name.startsWith(".")) continue;
    const p = join(dir, ent.name);
    if (ent.isDirectory()) walk(p, out);
    else if (TEST_FILE.test(ent.name)) out.push(p);
  }
  return out;
}

export function testFiles(pkg: string): string[] {
  const suite = SUITES[pkg];
  if (!suite) throw new Error(`no suite for ${pkg}: one of ${Object.keys(SUITES).join(", ")}`);
  const dir = join(ROOT, pkg);
  return suite.roots
    .flatMap((r) => walk(join(dir, r), []))
    .map((p) => relative(dir, p))
    .filter((f) => !suite.ignore.some((re) => re.test(f)))
    .sort();
}

/** The median recorded time of these files, which one with none counts as; 1 when none has any. */
function medianOf(files: string[], times: Record<string, number>): number {
  const known = files.map((f) => times[f]).filter((t): t is number => t !== undefined).sort((a, b) => a - b);
  return known.length ? known[Math.floor(known.length / 2)]! : 1;
}

/**
 * Longest first onto the shard it finishes soonest on. A shard running `workers` files at once takes about its total
 * over the workers, and never less than its longest file: one long file gets a shard with room to spare, rather than
 * a full share of the rest on top. Each file also costs `fileCost` (its load, which JUnit does not time).
 * One in `beside` adds that to its shard's total, and nothing to its own length. Shard 1 starts `firstShard` seconds behind. Deterministic: ties break by load, then name.
 */
export function shard(files: string[], times: Record<string, number>, n: number, workers = 1, fileCost = 0, firstShard = 0, beside: Record<string, number> = {}): string[][] {
  const median = medianOf(files, times);
  const cost = (f: string) => (times[f] ?? median) + fileCost;
  const order = [...files].sort((a, b) => cost(b) - cost(a) || a.localeCompare(b));
  const shards = Array.from({ length: n }, (_, i) => ({ before: i === 0 ? firstShard : 0, load: 0, longest: 0, files: [] as string[] }));
  const finish = (s: (typeof shards)[number], add: number) => s.before + Math.max(s.longest, add, (s.load + add) / workers);
  for (const f of order) {
    const c = cost(f);
    let min = shards[0];
    for (const s of shards) if (finish(s, c) < finish(min, c) || (finish(s, c) === finish(min, c) && s.load < min.load)) min = s;
    min.files.push(f);
    min.load += c + (beside[f] ?? 0);
    min.longest = Math.max(min.longest, c);
  }
  return shards.map((s) => s.files.sort());
}

/**
 * The `bun test --timings` file for a shard: every file's time in ms. One with no recorded time counts as the longest
 * here, so it starts first: a new 82s test file begun last at the median held its shard 80s after the rest were done.
 */
export function timings(files: string[], times: Record<string, number>): { version: 1; files: Record<string, number> } {
  const longest = Math.max(1, ...files.map((f) => times[f] ?? 0));
  return { version: 1, files: Object.fromEntries(files.map((f) => [f, Math.max(1, Math.round((times[f] ?? longest) * 1000))])) };
}

/** File times from bun's JUnit report: one top-level <testsuite> per file. */
export function junitTimes(xml: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of xml.matchAll(/^ {2}<testsuite [^>]*>/gm)) {
    const file = /\bfile="([^"]+)"/.exec(m[0])?.[1];
    const time = /\btime="([^"]+)"/.exec(m[0])?.[1];
    if (file && time) out[file.replace(/&amp;/g, "&")] = Math.round(Number(time) * 10) / 10;
  }
  return out;
}

function readTimes(): Record<string, Record<string, number>> {
  try {
    return JSON.parse(readFileSync(TIMES_PATH, "utf8"));
  } catch {
    return {};
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === "--record") {
    const times = readTimes();
    for (const dir of args.slice(1)) {
      for (const ent of readdirSync(dir, { recursive: true }) as string[]) {
        if (!ent.endsWith(".xml")) continue;
        // Artifacts are named junit-<package>-<shard>, so the package rides in the path.
        const pkg = Object.keys(SUITES).find((p) => ent.includes(`junit-${p.split("/")[1]}-`) || dir.includes(`junit-${p.split("/")[1]}-`));
        if (!pkg) continue;
        Object.assign((times[pkg] ??= {}), junitTimes(readFileSync(join(dir, ent), "utf8")));
      }
    }
    for (const pkg of Object.keys(times)) {
      const live = new Set(testFiles(pkg));
      times[pkg] = Object.fromEntries(Object.entries(times[pkg]).filter(([f]) => live.has(f)).sort(([a], [b]) => a.localeCompare(b)));
    }
    writeFileSync(TIMES_PATH, `${JSON.stringify(times, null, 1)}\n`);
  } else {
    const [pkg, spec, timingsPath] = args;
    const [k, n] = (spec ?? "").split("/").map(Number);
    if (!pkg || !(k >= 1 && k <= n)) {
      console.error("usage: test-shards.ts <package> <k>/<n> [<timings.json>] | --record <dir>...");
      process.exit(2);
    }
    const times = readTimes()[pkg] ?? {};
    const { workers, fileCost, firstShard, beside } = SUITES[pkg]!;
    const files = shard(testFiles(pkg), times, n, workers, fileCost, firstShard, beside)[k - 1]!;
    if (timingsPath) writeFileSync(timingsPath, JSON.stringify(timings(files, times)));
    for (const f of files) console.log(`./${f}`);
  }
}
