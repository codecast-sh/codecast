// Whose a failing test is, main's or the change's, when the session's fix changed nothing (ct-112846, sd-7284).
// The change flow's Local CI (.codecast/flows/change/local_ci.sh) runs this instead of judging the same head again:
// it reads the last run's local-ci.json and, for each failing test file, asks main.
//   1. Main's own CI, at no cost: the newest commit of the last CI_COMMITS on main with a finished run. A file
//      that run failed is main's.
//   2. Else the file alone on main, on this machine, in a scratch workspace at main's head (`bun test ./<rel>` from
//      its suite, as local-flaky.ts reruns it). Failing there too, it is main's (or this machine's), and the
//      Release Captain hears of it, once per file a day. Passing there, or missing from main, it is the change's.
// One file of the change's makes the run red (exit 1), naming each and the main it passed on; the session fixes it.
// Otherwise the change goes on (exit 0) and the output says why: main fails it too, the failure is no test file's
// (lint, typecheck, a station step), or main could not judge it (no scratch, a run stopped, past MAX_MAIN_RUNS).
//   bun scripts/ci/local-main-check.ts --json <local-ci.json> --onto <ref> --scratch <workspace name> [--task ct-N]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import type { CiFailure } from "../../packages/shared/contracts/ciFailures";
import { isTestFailure, suiteOf, type Alone } from "./local-flaky";
import { runnerEnv, stopTree } from "./local";

/** Main's newest commits read for a finished CI run. */
export const CI_COMMITS = 5;
/** Files run alone on main at most; past this the rest are not judged. One of the change's is enough for red. */
export const MAX_MAIN_RUNS = 6;
const RUN_MS = 120_000;

/** Main's newest finished CI run: its commit and the test files it failed. */
export type MainCi = { sha: string; failing: Set<string> };
/** How a file ran alone on main: as local-flaky's Alone, or "missing" when main has no such file. */
export type OnMain = Alone | "missing";
export type Whose = { file: string; whose: "main" | "change" | "unknown"; why: string; tell?: boolean };
type CiShow = { sha: string; runs?: Array<{ status?: string; conclusion?: string; jobs?: Array<{ failing?: Array<{ file?: string | null }> }> }> };

const short = (sha: string) => sha.slice(0, 9);

/** The newest of `shows` (newest first, `cast ci show --json` each) with a finished run, and every file its finished runs failed. */
export function newestJudged(shows: CiShow[]): MainCi | null {
  for (const show of shows) {
    const judged = (show.runs ?? []).filter((r) => r.status === "completed" && (r.conclusion === "success" || r.conclusion === "failure"));
    if (!judged.length) continue;
    const failing = judged.flatMap((r) => (r.jobs ?? []).flatMap((j) => (j.failing ?? []).map((f) => f.file).filter((f): f is string => !!f)));
    return { sha: show.sha, failing: new Set(failing) };
  }
  return null;
}

/** One failing test file, judged against main: its CI first, then its run alone there. `unrun` says why it was not run. */
export function whose(file: string, ci: MainCi | null, onMain: OnMain | undefined, mainSha: string, unrun = "it was not run on main"): Whose {
  if (ci?.failing.has(file)) return { file, whose: "main", why: `main's own CI fails it too (${short(ci.sha)})` };
  const on = `main ${short(mainSha)}`;
  switch (onMain) {
    case "fail": return { file, whose: "main", why: `it fails on ${on} on this machine too`, tell: true };
    case "pass": return { file, whose: "change", why: `it passes on ${on}` };
    case "missing": return { file, whose: "change", why: `${on} has no such file: this change added it` };
    case "stopped": return { file, whose: "unknown", why: `not judged against main: its run on ${on} was stopped before a verdict` };
    default: return { file, whose: "unknown", why: `not judged against main: ${unrun}` };
  }
}

/** The verdict on the last run's failures: red when any test file is the change's, and every line saying why. */
export function report(failing: CiFailure[], judged: Whose[]): { red: boolean; lines: string[] } {
  const red = judged.some((j) => j.whose === "change");
  const others = [...new Set(failing.filter((f) => !isTestFailure(f)).map((f) => f.job === "ci-station" ? `${f.test ?? "a step"}: no verdict` : f.job))];
  const lines = [
    red
      ? "The fix changed nothing in the change, and a test that passes on main still fails on it, so it is this change's to fix:"
      : "The fix changed nothing in the change, and nothing Local CI found is shown to be this change's, so Local CI does not hold the change, and CI on main judges it once it lands:",
    ...[...judged].sort((a, b) => Number(b.whose === "change") - Number(a.whose === "change")).map((j) => `  ${j.file}: ${j.whose === "change" ? "this change's: " : ""}${j.why}`),
    ...others.map((o) => `  ${o}: not a test's failure, so it is not checked against main`),
  ];
  return { red, lines };
}

export type Deps = {
  revList: (ref: string, n: number) => string[];
  ciShow: (sha: string) => CiShow | null;
  runOnMain: (files: string[], sha: string) => Promise<{ results: Map<string, OnMain>; problem?: string }>;
  tellRelease: (j: Whose, sha: string) => void;
  log: (line: string) => void;
};

/** The check, from the last run's local-ci.json to an exit code: 0 the change goes on, 1 red. */
export async function check(last: { green?: boolean; failing?: CiFailure[] } | null, onto: string, deps: Deps): Promise<0 | 1> {
  if (!last) {
    deps.log("The fix changed nothing in the change, and Local CI's last run left no verdict to check (no readable local-ci.json), so Local CI does not hold the change, and CI on main judges it once it lands.");
    return 0;
  }
  if (last.green || !last.failing?.length) {
    deps.log("The fix changed nothing in the change, and Local CI already judged this head with nothing failing, so Local CI does not hold the change.");
    return 0;
  }
  const files = [...new Set(last.failing.filter(isTestFailure).map((f) => f.file))];
  const [mainSha, ...older] = deps.revList(onto, CI_COMMITS);
  if (!mainSha) throw new Error(`no commit at ${onto}`);
  const ci = files.length ? newestJudged([mainSha, ...older].map((sha) => deps.ciShow(sha)).filter((s): s is CiShow => !!s)) : null;
  const toRun = files.filter((f) => !ci?.failing.has(f));
  const { results, problem } = toRun.length ? await deps.runOnMain(toRun.slice(0, MAX_MAIN_RUNS), mainSha) : { results: new Map<string, OnMain>() };
  const judged = files.map((f) => whose(f, ci, results.get(f), mainSha, problem ?? `only ${MAX_MAIN_RUNS} files are run on main`));
  const { red, lines } = report(last.failing, judged);
  for (const line of lines) deps.log(line);
  for (const j of judged) if (j.tell) deps.tellRelease(j, mainSha);
  return red ? 1 : 0;
}

const git = (args: string[], cwd = process.cwd()) => {
  const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  return r.exitCode === 0 ? r.stdout.toString().trim() : null;
};
const cast = (args: string[], log: string, cwd = process.cwd()) => {
  const r = Bun.spawnSync(["cast", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  writeFileSync(log, `$ cast ${args.join(" ")}\n${r.stdout}${r.stderr}`, { flag: "a" });
  return r.exitCode === 0 ? r.stdout.toString().trim() : null;
};

/** Each file alone on main, in a scratch workspace made at `sha` and destroyed after. */
async function runOnMain(files: string[], sha: string, scratch: string, logDir: string): Promise<{ results: Map<string, OnMain>; problem?: string }> {
  const results = new Map<string, OnMain>();
  const wsLog = join(logDir, "workspace.log");
  const drop = () => { cast(["ws", "destroy", scratch], wsLog); git(["branch", "-D", `codecast/${scratch}`]); };
  drop();
  const made = cast(["ws", "acquire", scratch, "--branch", `codecast/${scratch}`, "--start-point", sha, "--no-ports"], wsLog);
  const dir = made === null ? null : cast(["ws", "path", scratch], wsLog);
  if (!dir) {
    drop();
    return { results, problem: `no scratch workspace could be made at main (${wsLog})` };
  }
  const env = runnerEnv(process.env, logDir);
  try {
    for (const file of files) {
      if (!existsSync(join(dir, file))) { results.set(file, "missing"); continue; }
      const { dir: cwd, rel } = suiteOf(dir, file);
      const log = Bun.file(join(logDir, `main.${rel.replaceAll("/", "_")}.log`));
      const proc = Bun.spawn(["bun", "test", `./${rel}`], { cwd, env, stdin: "ignore", stdout: log, stderr: log });
      let stopped = false;
      const timer = setTimeout(() => { stopped = true; void stopTree(proc.pid); }, RUN_MS);
      const code = await proc.exited;
      clearTimeout(timer);
      results.set(file, stopped ? "stopped" : code === 0 ? "pass" : "fail");
    }
  } finally {
    drop();
  }
  return { results };
}

/** Tell @release that main fails a test on this machine, once per file a day (a mark in the repository's git dir). */
function tellRelease(j: Whose, sha: string, task: string | undefined, logDir: string): void {
  const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const day = new Date().toISOString().slice(0, 10);
  const mark = common && join(common, "codecast", "main-red-told", day, encodeURIComponent(j.file));
  if (mark && existsSync(mark)) return;
  const body = [
    `Main fails ${j.file} on ${hostname()}: run alone on main ${short(sha)} it failed, and main's own CI has not failed it.`,
    `It is red on main or on this machine. Local CI found it while judging ${task || "a change"}, and let that change go on.`,
    `Run it: bun test ./${j.file} from its package, on main.`,
  ].join("\n");
  const r = Bun.spawnSync(["cast", "route", "--to", "@release", "-"], { stdin: new TextEncoder().encode(body), stdout: "pipe", stderr: "pipe" });
  writeFileSync(join(logDir, "workspace.log"), `$ cast route --to @release\n${r.stdout}${r.stderr}`, { flag: "a" });
  if (r.exitCode !== 0) return void console.log(`Could not tell the Release Captain about ${j.file} (cast route exited ${r.exitCode}).`);
  console.log(`Told the Release Captain that main fails ${j.file}.`);
  if (mark) mkdirSync(dirname(mark), { recursive: true }), writeFileSync(mark, `${sha}\n`);
}

const argValue = (args: string[], name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

if (import.meta.main) {
  const args = process.argv.slice(2);
  const [json, onto, scratch, task] = ["--json", "--onto", "--scratch", "--task"].map((n) => argValue(args, n));
  if (!json || !onto || !scratch) {
    console.log("usage: bun scripts/ci/local-main-check.ts --json <local-ci.json> --onto <ref> --scratch <name> [--task ct-N]");
    process.exit(2);
  }
  const logDir = join(dirname(json), "local-main");
  mkdirSync(logDir, { recursive: true });
  let last = null;
  try { last = JSON.parse(readFileSync(json, "utf8")); } catch {}
  check(last, onto, {
    revList: (ref, n) => git(["rev-list", "-n", String(n), ref])?.split("\n").filter(Boolean) ?? [],
    ciShow: (sha) => { const out = cast(["ci", "show", sha, "--json"], join(logDir, "ci-show.log")); try { return out ? JSON.parse(out) : null; } catch { return null; } },
    runOnMain: (files, sha) => runOnMain(files, sha, scratch, logDir),
    tellRelease: (j, sha) => tellRelease(j, sha, task, logDir),
    log: (line) => console.log(line),
  }).then((code) => process.exit(code), (err) => {
    console.log(`The check against main crashed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  });
}
