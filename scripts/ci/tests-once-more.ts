#!/usr/bin/env bun
// Runs a `bun test` command and, when it fails on a few files, runs those files once more by themselves. A test that
// fails now and then otherwise turns the whole CI run red, and Land answers a red run with another whole run: on
// 2027-01-01 four such tests in an hour cost landings 7 minutes each time.
//
//   bun scripts/ci/tests-once-more.ts <command... test files...>
//
// Exits 0 only when every file it was given has a clean junit report from one of the two runs. The second run takes
// each file without one in the first: a failed test, or a file bun lists nowhere (it did not load, its worker crashed,
// `--bail` stopped before it). A zero exit does not clear those, since bun exits 0 on a file that ran no test: each
// failed test must be in the second run's report as run and passed. More than MAX_RERUNS files is the change, so
// nothing runs again. What passed only the second time is flaky (QUARANTINE.md): the line PASSED_AGAIN opens names it,
// and `cast ci run` keeps that line as the job's note. So it does the one FAILED_AGAIN opens, which names the tests that
// failed in both runs.

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { FAILED_AGAIN, PASSED_AGAIN } from "../../packages/shared/contracts/ciFailures";
import { MAX_RERUNS, TEST_FILE } from "./local-flaky";

const OUTFILE = "--reporter-outfile=";
const text = (s: string) => s.replace(/&(lt|gt|quot|apos|amp|#10);/g, (_, e) => ({ lt: "<", gt: ">", quot: '"', apos: "'", amp: "&", "#10": " " })[e as string]!);

/** One test as bun reports it. `scope`: its describe blocks, innermost first, as bun writes them ("i > h"). */
type Case = { scope: string; name: string; how: "pass" | "fail" | "skip" };
/** A failure of no test bun can name: a hook's, or the whole worker's. */
const CRASHED = "(worker crashed)", UNNAMED = new Set(["(unnamed)", CRASHED, ""]);
const plain = (file: string) => file.replace(/^\.\//, "");
const failed = (cases: Case[]) => cases.filter((c) => c.how === "fail");

/** Each test file in bun's junit report with its tests. Paths as bun wrote them, without `./`. */
export function reported(xml: string): Map<string, Case[]> {
  const files = new Map<string, Case[]>();
  const attr = (tag: string, name: string) => text(new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1] ?? "");
  let file = "";
  let last: Case | null = null;
  for (const [tag] of xml.matchAll(/<(?:testsuite|testcase|failure|error|skipped)\b[^>]*>/g)) {
    const named = attr(tag, "file") || (tag.startsWith("<testsuite") ? attr(tag, "name") : "");
    if (tag.startsWith("<test")) {
      if (TEST_FILE.test(named)) file = plain(named);
      if (file && !files.has(file)) files.set(file, []);
      last = null;
      if (file && tag.startsWith("<testcase")) {
        const name = attr(tag, "name");
        files.get(file)!.push((last = { scope: name === CRASHED ? "" : attr(tag, "classname"), name, how: "pass" }));
      }
    } else if (file) {
      // A failure under no test is the file's own.
      if (!last) files.get(file)!.push((last = { scope: "", name: "", how: "fail" }));
      last.how = tag.startsWith("<skipped") ? "skip" : "fail";
    }
  }
  return files;
}

/** The files with no clean report. */
export const unproven = (files: string[], report: Map<string, Case[]>): string[] =>
  files.filter((f) => { const cases = report.get(plain(f)); return !cases || failed(cases).length > 0; });

/**
 * What of a file's first run its second leaves unproven, in words: a failed test that did not run and pass as often as
 * the first run listed it, or, where bun named no test (a hook, a crash, no report at all), no test passed in its place.
 */
export function stillUnproven(first: Case[] | undefined, second: Case[] | undefined): string[] {
  const passed = (second ?? []).filter((c) => c.how === "pass");
  if (!second) return ["no report"];
  if (failed(second).length) return failed(second).map((c) => c.name);
  return (first?.length ? failed(first) : [{ scope: "", name: "", how: "fail" } as Case]).filter((f) => {
    if (UNNAMED.has(f.name)) return !passed.some((c) => !f.scope || c.scope === f.scope || c.scope.endsWith(` > ${f.scope}`));
    const same = (c: Case) => c.name === f.name && c.scope === f.scope;
    return passed.filter(same).length < first!.filter(same).length;
  }).map((f) => f.name || "no test passed");
}

/** Runs `command` in `cwd` and its failed files once more. Returns the exit code the step should have. */
export async function testsOnceMore(command: string[], cwd = process.cwd()): Promise<number> {
  const files = command.filter((a) => TEST_FILE.test(a));
  const own = mkdtempSync(join(tmpdir(), "once-more-"));
  const asked = command.find((a) => a.startsWith(OUTFILE))?.slice(OUTFILE.length);
  const flags = command.filter((a) => !TEST_FILE.test(a) && !a.startsWith(OUTFILE) && a !== "--reporter=junit");
  const run = async (args: string[], of: string[], junit: string) => {
    rmSync(junit, { force: true });
    const code = await Bun.spawn([...args, "--reporter=junit", `${OUTFILE}${junit}`, ...of], { cwd, stdio: ["inherit", "inherit", "inherit"] }).exited;
    return { code, report: existsSync(junit) ? reported(readFileSync(junit, "utf8")) : new Map<string, Case[]>() };
  };
  try {
    const first = await run(flags, files, asked ? resolve(cwd, asked) : join(own, "first.xml"));
    if (first.code === 0) return 0;
    const again = unproven(files, first.report);
    if (again.length === 0 || again.length > MAX_RERUNS) return first.code;
    console.log(`\n${again.length} of ${files.length} test files did not pass; running them once more: ${again.join(" ")}`);
    // Its report is its own: the recorded times come from the first run's.
    const second = await run(flags.filter((a) => !a.startsWith("--timings=")), again, join(own, "second.xml"));
    const left = again.flatMap((f) => stillUnproven(first.report.get(plain(f)), second.report.get(plain(f))).map((why) => `${f} > ${why}`));
    if (left.length) console.log(`not seen passing in the second run: ${left.join("; ")}`);
    const root = join(import.meta.dir, "..", "..");
    if (second.code !== 0 || left.length) {
      const before = (f: string) => failed(first.report.get(plain(f)) ?? []);
      const twice = again.flatMap((f) => failed(second.report.get(plain(f)) ?? []).filter((c) => !UNNAMED.has(c.name) && before(f).some((b) => b.name === c.name && b.scope === c.scope)).map((c) => `${relative(root, resolve(cwd, f))} > ${c.name}`));
      if (twice.length) console.log(`${FAILED_AGAIN}${[...new Set(twice)].join("; ")}`);
      return second.code || first.code;
    }
    const named = (f: string) => [relative(root, resolve(cwd, f)), ...failed(first.report.get(plain(f)) ?? []).map((c) => c.name).filter((n) => !UNNAMED.has(n)).slice(0, 1)].join(" > ");
    console.log(`${PASSED_AGAIN}${again.map(named).join("; ")}`);
    return 0;
  } finally {
    rmSync(own, { recursive: true, force: true });
  }
}

if (import.meta.main) process.exit(await testsOnceMore(process.argv.slice(2)));
