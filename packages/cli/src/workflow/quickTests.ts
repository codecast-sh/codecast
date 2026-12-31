// The quick tests Land runs itself while it builds a batch (ct-116549): `.codecast/quick-tests.toml`, one [[test]] table
// per test. On 2026-12-22 three batches in a row went red because one change in each went one over a fixed limit, and
// finding it took CI twenty minutes or more each time, where the test that said so takes a second.
//
//   [[test]]
//   name = "max lines"
//   run = "bun test ./packages/shared/ratchet/maxLines.ratchet.test.ts"   # from the repo's top, in a tree with no install
//   timeout_s = 60                                                        # the default; 300 at most
//
// Read from the default branch, never from the change, as the generators are (generatedFiles.ts). It has a file of its
// own because a released cast refuses to land a repository whose [ship] table holds a key it does not know.
//
// With the landing gate on, landBatch.ts stackMates runs them on the whole stack before CI, since two changes can each
// pass alone and fail together, and on the holder's own tip when the stack fails one or nothing is stacked (landSplit.ts;
// red there is exit 7, the route of a red CI verdict). `cast ci judge` runs them on a change before it asks for a CI machine (quickCheck):
// over half the changes that went red by their own fault on 2026-12-29 failed a test of this kind, and heard so only
// after the pool's line. CI still judges whatever lands, so a test blames only when it is sure:
//   - only a failed `expect` is a failure, read from the output by the reader CI's logs go through (ciFailures.ts). A
//     timeout, a missing install, a file that does not load or a test that throws means the test could not run.
//   - what fails on the default branch too is nobody's.
//   - a test that could not run is logged and left out of the rest of the batch: with no verdict on the stack below, a
//     failure further up could be anyone's.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hooklessAdd } from "../workspace/starter.js";
import type { ChildProcess } from "../proc.js";
import { parseFailures, type CiFailure } from "@codecast/shared/contracts/ciFailures";
import type { Exec } from "../lineMerge.js";
import { failureLabels, redBrief } from "./landingCi";

export const QUICK_TESTS_FILE = ".codecast/quick-tests.toml";
const TIMEOUT_S = 60;
/** Well inside the time a step may show no progress before its station gives the lease up (repoLease.ts STALL_MS). */
const MAX_TIMEOUT_S = 300;

export type QuickTest = { name: string; run: string; timeoutMs: number };
/** Runs a command from the tree's top in a process group of its own, handed to `onChild` (mergeStation.ts). */
export type QuickStep = (name: string, run: string, onChild: (child: ChildProcess) => void) => Promise<{ code: number; output: string }>;
/** A commit's quick tests failed: the failing tests in one line, the quick tests they are in, and the brief for its session. */
export type QuickRed = { tests: string; names: string[]; brief: (head: string) => string };
/** `only`: the quick tests to run, by name; all of them unless given. */
export type QuickJudge = (sha: string, only?: string[]) => Promise<QuickRed | null>;

type Job = { name: string; conclusion: "failure"; failing: CiFailure[] };
type Result = { failed: Job } | { unrun: string } | "passed";

/** The quick tests the repository names at `rev`: none with no such file, and an error when it cannot be read. */
export function readQuickTests(exec: Exec, at: string, rev: string): { tests: QuickTest[]; error?: string } {
  const shown = exec("git", ["show", `${rev}:${QUICK_TESTS_FILE}`], at);
  if (shown.status !== 0) return { tests: [] };
  const bad = (why: string) => ({ tests: [], error: `${QUICK_TESTS_FILE} ${why}` });
  let raw: any;
  try { raw = Bun.TOML.parse(shown.stdout); } catch (err) { return bad(`is not TOML: ${err instanceof Error ? err.message : String(err)}`); }
  const tables = raw?.test ?? [];
  if (!Array.isArray(tables)) return bad("must list its tests as [[test]] tables");
  const tests: QuickTest[] = [];
  for (const [i, t] of tables.entries()) {
    if (typeof t?.run !== "string" || !t.run.trim()) return bad(`test[${i}].run must be a command`);
    const name = t.name ?? t.run;
    if (typeof name !== "string" || !name.trim()) return bad(`test[${i}].name must be text`);
    const seconds = t.timeout_s ?? TIMEOUT_S;
    if (typeof seconds !== "number" || !(seconds > 0 && seconds <= MAX_TIMEOUT_S)) return bad(`test[${i}].timeout_s must be up to ${MAX_TIMEOUT_S} seconds`);
    tests.push({ name, run: t.run, timeoutMs: seconds * 1000 });
  }
  return { tests };
}

/** Whether bun printed a failed `expect` for this test, rather than an error it threw or a timeout. One given a message
 *  of its own prints that in place of the matcher, above the same Expected and Received. */
const asserted = (f: CiFailure) => !!f.test && (/^\s*(?:error: )?expect\(received[^)]*\)\.\w+/m.test(f.excerpt) || (/^Expected\b.*: /m.test(f.excerpt) && /^Received\b.*: /m.test(f.excerpt)));

/** A file as the tree names it. The tests print its real path, which on a Mac is not the path the tree was given (/var is /private/var). */
const inTree = (file: string, at: string) => {
  const root = [realpathSync(at), at].find((dir) => file.startsWith(`${dir}/`));
  return root ? file.slice(root.length + 1) : file;
};

const lastLine = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean).pop() ?? "no output";

/** One test in the tree as it is checked out, stopped with everything it started once its time is up. */
async function runTest(test: QuickTest, at: string, step: QuickStep): Promise<Result> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), test.timeoutMs); });
  let child: ChildProcess | undefined;
  try {
    const r = await Promise.race([step(`quick test ${test.name}`, test.run, (c) => { child = c; }), late]);
    if (r === "late") {
      try { if (child?.pid) process.kill(-child.pid, "SIGKILL"); } catch {}
      return { unrun: `it did not finish within ${test.timeoutMs / 1000}s` };
    }
    if (r.code === 0) return "passed";
    const failing = parseFailures(test.name, r.output).filter(asserted).map((f) => ({ ...f, file: f.file ? inTree(f.file, at) : null }));
    return failing.length ? { failed: { name: test.name, conclusion: "failure", failing } } : { unrun: `exit ${r.code} with no failed assertion (${lastLine(r.output)})` };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The judge of a round's commits by the quick tests the default branch names at `onto`, or null when it names none.
 * It answers a commit's failures that `onto` does not have; null lets the commit go on to CI. The tree is back on `tip`,
 * with nothing a test wrote to a tracked file, after each answer.
 */
export function quickJudge(o: { exec: Exec; at: string; onto: string; tip: string; step: QuickStep; log: (line: string) => void }): QuickJudge | null {
  const read = readQuickTests(o.exec, o.at, o.onto);
  if (read.error) o.log(`${read.error}: no quick test runs, and CI judges alone`);
  if (!read.tests.length) return null;
  let tests = read.tests;
  const onMain = new Map<QuickTest, Result>();
  const checkout = (sha: string) => o.exec("git", [...hooklessAdd(o.at, sha), "checkout", "-q", "--force", "--detach", sha], o.at);
  /** `run` on one checkout of `sha`, side by side: they only read it. One after another they took a busy machine about
   *  five minutes for a single change (ct-122033, 2026-12-30). */
  const runOn = async (run: QuickTest[], sha: string): Promise<Result[]> => {
    if (!run.length) return [];
    const out = checkout(sha);
    if (out.status !== 0) return run.map(() => ({ unrun: `${sha.slice(0, 10)} could not be checked out (${lastLine(out.stderr)})` }));
    return Promise.all(run.map((test) => runTest(test, o.at, o.step)));
  };
  const drop = (test: QuickTest, where: string, why: string) => {
    tests = tests.filter((t) => t !== test);
    o.log(`quick test "${test.name}" could not run on ${where}: ${why}; it blames nobody, and CI judges without it`);
  };

  return async (sha, only) => {
    const red: Array<{ test: QuickTest; job: Job }> = [];
    try {
      const asked = tests.filter((t) => !only || only.includes(t.name));
      const failed: Array<{ test: QuickTest; job: Job }> = [];
      for (const [i, r] of (await runOn(asked, sha)).entries()) {
        if (r === "passed") continue;
        if ("unrun" in r) drop(asked[i], sha.slice(0, 10), r.unrun);
        else failed.push({ test: asked[i], job: r.failed });
      }
      const unread = failed.map((f) => f.test).filter((t) => !onMain.has(t));
      for (const [i, r] of (await runOn(unread, o.onto)).entries()) onMain.set(unread[i], r);
      for (const { test, job } of failed) {
        const main = onMain.get(test)!;
        if (main !== "passed" && "unrun" in main) { drop(test, `main at ${o.onto.slice(0, 10)}`, main.unrun); continue; }
        const known = new Set(main === "passed" ? [] : failureLabels([main.failed]));
        const failing = job.failing.filter((f) => !known.has(failureLabels([{ ...job, failing: [f] }])[0]));
        if (failing.length) red.push({ test, job: { ...job, failing } });
        else o.log(`quick test "${test.name}" fails on ${sha.slice(0, 10)} only where main at ${o.onto.slice(0, 10)} fails too; it blames nobody`);
      }
    } finally {
      // The before-merge steps run from this checkout, so a tree left on another commit must not go on.
      const back = checkout(o.tip);
      if (back.status !== 0) throw new Error(`could not check out ${o.tip.slice(0, 10)} again after its quick tests (${lastLine(back.stderr)})`);
    }
    if (!red.length) return null;
    const jobs = red.map((r) => r.job);
    const said = red.map(({ test, job }) => `\`${test.run}\` said:\n${job.failing.map((f) => f.excerpt).join("\n").slice(-4000)}`).join("\n\n");
    return {
      tests: failureLabels(jobs).join("; "),
      names: red.map((r) => r.test.name),
      brief: (head) => redBrief({ runs: [{ kind: "runner", run_kind: "landing", conclusion: "failure", started_at: 0, jobs }] }, { tip: sha, onto: o.onto }, "quick tests", head, said),
    };
  };
}

/** The quick tests on `sha` alone, in a scratch checkout with nothing installed, so the caller's tree is never touched.
 *  Null lets it go on to CI, also when no scratch checkout could be made. */
export async function quickCheck(o: { exec: Exec; at: string; onto: string; sha: string; log: (line: string) => void }): Promise<QuickRed | null> {
  const scratch = mkdtempSync(join(tmpdir(), "quick-tests-"));
  const tree = join(scratch, "tree");
  try {
    const made = o.exec("git", [...hooklessAdd(o.at, o.sha), "worktree", "add", "--quiet", "--detach", tree, o.sha], o.at);
    if (made.status !== 0) { o.log(`no quick test ran: ${lastLine(made.stderr)}`); return null; }
    const step: QuickStep = async (_name, run) => {
      const r = o.exec("bash", ["-c", run], tree);
      return { code: r.status, output: `${r.stdout}\n${r.stderr}` };
    };
    return (await quickJudge({ exec: o.exec, at: tree, onto: o.onto, tip: o.sha, step, log: o.log })?.(o.sha)) ?? null;
  } finally {
    o.exec("git", ["worktree", "remove", "--force", tree], o.at);
    rmSync(scratch, { recursive: true, force: true });
  }
}
