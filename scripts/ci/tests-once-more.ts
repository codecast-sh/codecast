#!/usr/bin/env bun
// Runs a `bun test` command and, when it fails on a few files, runs those files once more by themselves. A test that
// fails now and then otherwise turns the whole CI run red, and Land answers a red run with another whole run: on
// 2027-01-01 four such tests in an hour cost landings 7 minutes each time.
//
//   bun scripts/ci/tests-once-more.ts <command... test files...>
//
// Exits 0 only when every file it was given passed in one of the two runs. The second run takes each file without a
// clean report in the first one's junit: one with a failed test, and one bun lists nowhere (it did not load, its worker
// crashed, `--bail` stopped before it). More than MAX_RERUNS of those is the change, so nothing runs again.
// What passed only the second time is flaky (QUARANTINE.md): the line PASSED_AGAIN opens names it, and `cast ci run`
// keeps that line as the job's note.

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { PASSED_AGAIN } from "../../packages/shared/contracts/ciFailures";
import { MAX_RERUNS, TEST_FILE } from "./local-flaky";

const OUTFILE = "--reporter-outfile=";
const text = (s: string) => s.replace(/&(lt|gt|quot|apos|amp|#10);/g, (_, e) => ({ lt: "<", gt: ">", quot: '"', apos: "'", amp: "&", "#10": " " })[e as string]!);

/** Each test file in bun's junit report, with the names of its failed tests. Paths as bun wrote them, without `./`. */
export function reported(xml: string): Map<string, string[]> {
  const files = new Map<string, string[]>();
  const attr = (tag: string, name: string) => text(new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1] ?? "");
  let at = { file: "", name: "" };
  for (const [tag] of xml.matchAll(/<(?:testsuite|testcase|failure|error)\b[^>]*>/g)) {
    if (tag.startsWith("<testsuite")) {
      const file = attr(tag, "file") || attr(tag, "name");
      if (!TEST_FILE.test(file)) continue;
      at = { file, name: "" };
      // A count of failures alone makes the file unclean, whatever is listed under it.
      if (!files.get(file)?.length) files.set(file, Number(attr(tag, "failures")) ? [""] : []);
    } else if (tag.startsWith("<testcase")) at = { file: attr(tag, "file") || at.file, name: attr(tag, "name") };
    else if (at.file) files.set(at.file, [...(files.get(at.file) ?? []).filter(Boolean), at.name]);
  }
  return files;
}

/** The files with no clean report, each with its failed tests by name (none when bun could not say). */
export function unproven(files: string[], report: Map<string, string[]>): Map<string, string[]> {
  const plain = (f: string) => f.replace(/^\.\//, "");
  return new Map(files.filter((f) => report.get(plain(f))?.length !== 0).map((f) => [f, (report.get(plain(f)) ?? []).filter(Boolean)]));
}

/** Runs `command` in `cwd` and its failed files once more. Returns the exit code the step should have. */
export async function testsOnceMore(command: string[], cwd = process.cwd()): Promise<number> {
  const files = command.filter((a) => TEST_FILE.test(a));
  const own = mkdtempSync(join(tmpdir(), "once-more-"));
  const run = async (args: string[]) => await Bun.spawn(args, { cwd, stdio: ["inherit", "inherit", "inherit"] }).exited;
  try {
    const asked = command.find((a) => a.startsWith(OUTFILE))?.slice(OUTFILE.length);
    const junit = asked ? resolve(cwd, asked) : join(own, "junit.xml");
    rmSync(junit, { force: true });
    const at = command.findIndex((a) => TEST_FILE.test(a));
    const code = await run(asked || at < 0 ? command : [...command.slice(0, at), "--reporter=junit", `${OUTFILE}${junit}`, ...command.slice(at)]);
    if (code === 0) return 0;
    const again = unproven(files, existsSync(junit) ? reported(readFileSync(junit, "utf8")) : new Map());
    if (again.size === 0 || again.size > MAX_RERUNS) return code;
    console.log(`\n${again.size} of ${files.length} test files did not pass; running them once more: ${[...again.keys()].join(" ")}`);
    // The first run's report stays as it is: the recorded times come from it.
    const second = await run([...command.filter((a) => !TEST_FILE.test(a) && !a.startsWith(OUTFILE) && a !== "--reporter=junit" && !a.startsWith("--timings=")), ...again.keys()]);
    if (second !== 0) return second;
    const root = join(import.meta.dir, "..", "..");
    console.log(`${PASSED_AGAIN}${[...again].map(([file, tests]) => [relative(root, resolve(cwd, file)), ...tests.slice(0, 1)].join(" > ")).join("; ")}`);
    return 0;
  } finally {
    rmSync(own, { recursive: true, force: true });
  }
}

if (import.meta.main) process.exit(await testsOnceMore(process.argv.slice(2)));
