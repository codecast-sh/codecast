// Whose a failing test is, main's or the change's, when the session's fix changed nothing (ct-112846, sd-7284).
// The change flow's Local CI (.codecast/flows/change/local_ci.sh) runs this instead of judging the same head again:
// it reads the last run's local-ci.json and, for each failing test file, asks main.
//   1. Main's own CI, at no cost: the newest commit of the last CI_COMMITS on main with a finished run. A file
//      that run failed is main's.
//   2. Else the file alone on main, on this machine, in a scratch workspace at main's head (`bun test ./<rel>` from
//      its suite, as local-flaky.ts reruns it). Passing there, or missing from main, it is the change's. Failing
//      there too, it is main's (or this machine's), and the Release Captain hears of it, once per file a day.
//      A failure here is run again up to MAIN_RERUNS times. A pass on any rerun makes it flaky on this machine, a
//      defect to fix or quarantine (QUARANTINE.md) and no red main, so it goes to the file's owner (tellFlake): the
//      session cast blame names for the failing line while it is still live, else the role whose area the org's
//      router finds, else the Release Captain. Failing every run, main's pool CI verdict on that commit is read again
//      just before anything is filed: red, main's own CI reports it and nothing is filed; green, the Release Captain
//      hears the file fails only on this machine; not judged yet, it hears so at lower urgency. Each carries a
//      failing run's output and the load here, once per file a day. A failure that only this machine shows, a flake
//      included, is filed only when a failing run ended below OVERLOAD_PER_CORE: at many times its cores a machine fails
//      tests on timing alone, so the file is logged unfiled and the next Local CI run judges it again.
// One file of the change's makes the run red (exit 1), naming each and the main it passed on; the session fixes it.
// Otherwise the change goes on (exit 0) and the output says why: main fails it too, the failure is no test file's
// (lint, typecheck, a station step), or main could not judge it (no scratch, a run stopped, past MAX_MAIN_RUNS).
//   bun scripts/ci/local-main-check.ts --json <local-ci.json> --onto <ref> --scratch <workspace name> [--task ct-N]
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, hostname, loadavg } from "node:os";
import { dirname, join } from "node:path";
import type { CiFailure } from "../../packages/shared/contracts/ciFailures";
import { aloneVerdict, isTestFailure, suiteOf, type Alone } from "./local-flaky";
import { runnerEnv, stopTree } from "./local";

/** Main's newest commits read for a finished CI run. */
export const CI_COMMITS = 5;
/** Files run alone on main at most; past this the rest are not judged. One of the change's is enough for red. */
export const MAX_MAIN_RUNS = 6;
const RUN_MS = 120_000;
/** Runs after a failed one, when main's pool CI passed the file: a slow or loaded machine fails tests the pool passes. */
export const MAIN_RERUNS = 2;
/**
 * The 1-minute load per core at which a failure only this machine shows is not filed. At 5 per core the tests it failed
 * had defects of their own (a network call, a hook under bun's 5s default); at 13 it fails tests on timing alone
 * (ct-115678, ct-115679, ct-115680).
 */
export const OVERLOAD_PER_CORE = 8;
/** Lines of the last failing run's output carried to the Release Captain. */
const TAIL_LINES = 40;

/** Main's newest finished CI run: its commit and the test files it failed. */
export type MainCi = { sha: string; failing: Set<string> };
/** How a file ran alone on main: as local-flaky's Alone, "flaky" when it failed and then passed a rerun, or "missing" when main has no such file. */
export type OnMain = Alone | "flaky" | "missing";
/**
 * A file's runs alone on main: how many, how many failed, and how many were stopped before a verdict. `loadPerCore`:
 * the lowest 1-minute load per core at the end of a failed run.
 */
export type Tally = { runs: number; failed: number; stopped: number; loadPerCore?: number };
/**
 * `poolSha`: the commit at which main's pool CI passed the file. `flaky` when a rerun passed. `unjudged` when the
 * file failed every run and pool CI had not judged main's head when it was read just before filing.
 */
export type Whose = { file: string; whose: "main" | "change" | "unknown"; why: string; tell?: boolean; poolSha?: string; flaky?: boolean; unjudged?: boolean; tally?: Tally };

const ALL_FAILED: Tally = { runs: 1 + MAIN_RERUNS, failed: 1 + MAIN_RERUNS, stopped: 0 };

/** "all 3 runs failed", or how the runs split when some passed or were stopped. */
export function runsSaid(t: Tally): string {
  const passed = t.runs - t.failed - t.stopped;
  if (t.failed === t.runs) return `all ${t.runs} runs failed`;
  const parts = [`${t.failed} of ${t.runs} runs failed`];
  if (t.stopped) parts.push(`${t.stopped} ${t.stopped === 1 ? "was" : "were"} stopped before a verdict`);
  if (passed) parts.push(`${passed} passed`);
  return parts.length === 2 ? parts.join(" and ") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}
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

/**
 * One failing test file, judged against main. `ci` is main's newest judged pool run, read first (a file it failed is
 * main's and never runs here); `head` is pool CI's verdict on main's head itself, read again after the runs here,
 * just before a failing file is filed, or null while the pool has not judged that commit. `unrun` says why it was not run.
 */
export function whose(file: string, ci: MainCi | null, onMain: OnMain | undefined, mainSha: string, unrun = "it was not run on main", tally?: Tally, head: MainCi | null = ci?.sha === mainSha ? ci : null): Whose {
  if (ci?.failing.has(file)) return { file, whose: "main", why: `main's own CI fails it too (${short(ci.sha)})` };
  const on = `main ${short(mainSha)}`;
  switch (onMain) {
    case "fail": {
      const runs = runsSaid(tally ?? ALL_FAILED);
      if (head?.failing.has(file)) return { file, whose: "main", why: `it fails on ${on} here too (${runs}), and main's own CI fails it at that commit, so main's CI reports it` };
      if (head) return { file, whose: "main", why: `it fails on ${on} only on this machine (${runs}); main's pool CI passes it at the same commit`, tell: true, poolSha: head.sha, tally };
      return { file, whose: "main", why: `it fails on ${on} on this machine (${runs}); main's pool CI has not judged that commit yet${ci ? `, and passed the file at ${short(ci.sha)}` : ""}`, tell: true, unjudged: true, poolSha: ci?.sha, tally };
    }
    case "flaky": return { file, whose: "unknown", why: `flaky on ${hostname()}: it failed alone on ${on}, then passed a rerun${ci ? `; main's pool CI passed it at ${short(ci.sha)}` : ""}`, tell: true, flaky: true, poolSha: ci?.sha, tally };
    case "pass": return { file, whose: "change", why: `it passes on ${on}` };
    case "missing": return { file, whose: "change", why: `${on} has no such file: this change added it` };
    case "stopped": return { file, whose: "unknown", why: `not judged against main: its run on ${on} was stopped before a verdict` };
    case "unrun": return { file, whose: "unknown", why: `not judged against main: run alone on ${on}, it found no test at its path` };
    default: return { file, whose: "unknown", why: `not judged against main: ${unrun}` };
  }
}

/** A failure only this machine shows, held unfiled when every failing run ended at OVERLOAD_PER_CORE or more. */
export function heldForLoad(j: Whose): Whose {
  const load = j.tally?.loadPerCore;
  if (!j.tell || load === undefined || load < OVERLOAD_PER_CORE) return j;
  return { ...j, tell: false, why: `${j.why}; not filed: its failing runs ended at a load of ${load.toFixed(1)} per core, over ${OVERLOAD_PER_CORE}, so the next Local CI run judges it again` };
}

/** The verdict on the last run's failures: red when any test file is the change's, and every line saying why. */
export function report(failing: readonly CiFailure[], judged: Whose[]): { red: boolean; lines: string[] } {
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
  /** `reruns`: how many more runs a failed file gets; a pass on any makes it "flaky". */
  runOnMain: (files: string[], sha: string, reruns: number) => Promise<{ results: Map<string, OnMain>; tallies?: Map<string, Tally>; problem?: string }>;
  tell: (j: Whose, sha: string) => void;
  log: (line: string) => void;
};

/** The check, from the last run's local-ci.json to an exit code: 0 the change goes on, 1 red. */
export async function check(last: { green?: boolean; failing?: readonly CiFailure[] } | null, onto: string, deps: Deps): Promise<0 | 1> {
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
  const { results, tallies, problem } = toRun.length ? await deps.runOnMain(toRun.slice(0, MAX_MAIN_RUNS), mainSha, MAIN_RERUNS) : { results: new Map<string, OnMain>(), tallies: undefined };
  // The runs here take minutes, in which pool CI may have judged main's head: read its verdict again before filing.
  const failedHere = [...results.values()].includes("fail");
  const again = failedHere ? deps.ciShow(mainSha) : null;
  const head = again ? newestJudged([again]) : ci?.sha === mainSha ? ci : null;
  const judged = files.map((f) => heldForLoad(whose(f, ci, results.get(f), mainSha, problem ?? `only ${MAX_MAIN_RUNS} files are run on main`, tallies?.get(f), head)));
  const { red, lines } = report(last.failing, judged);
  for (const line of lines) deps.log(line);
  for (const j of judged) if (j.tell) deps.tell(j, mainSha);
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

/** Each file alone on main, in a scratch workspace made at `sha` and destroyed after; a failed file runs up to `reruns` more times. */
async function runOnMain(files: string[], sha: string, reruns: number, scratch: string, logDir: string): Promise<{ results: Map<string, OnMain>; tallies: Map<string, Tally>; problem?: string }> {
  const results = new Map<string, OnMain>();
  const tallies = new Map<string, Tally>();
  const wsLog = join(logDir, "workspace.log");
  const drop = () => { cast(["ws", "destroy", scratch], wsLog); git(["branch", "-D", `codecast/${scratch}`]); };
  drop();
  const made = cast(["ws", "acquire", scratch, "--branch", `codecast/${scratch}`, "--start-point", sha, "--no-ports"], wsLog);
  const dir = made === null ? null : cast(["ws", "path", scratch], wsLog);
  if (!dir) {
    drop();
    return { results, tallies, problem: `no scratch workspace could be made at main (${wsLog})` };
  }
  const env = runnerEnv(process.env, logDir);
  try {
    for (const file of files) {
      if (!existsSync(join(dir, file))) { results.set(file, "missing"); continue; }
      const { dir: cwd, rel } = suiteOf(dir, file);
      const once = async (attempt: number): Promise<Alone> => {
        const logPath = join(logDir, `main.${rel.replaceAll("/", "_")}${attempt ? `.rerun${attempt}` : ""}.log`);
        // One descriptor for both streams, so they append in turn rather than each writing over the other from offset 0.
        const log = openSync(logPath, "w");
        const proc = Bun.spawn(["bun", "test", `./${rel}`], { cwd, env, stdin: "ignore", stdout: log, stderr: log });
        let stopped = false;
        const timer = setTimeout(() => { stopped = true; void stopTree(proc.pid); }, RUN_MS);
        const code = await proc.exited;
        clearTimeout(timer);
        closeSync(log);
        const verdict: Alone = stopped ? "stopped" : aloneVerdict(code, readFileSync(logPath, "utf8"));
        if (verdict === "fail") lastFailureLog.set(file, logPath);
        return verdict;
      };
      const tally: Tally = { runs: 0, failed: 0, stopped: 0 };
      const counted = async (attempt: number) => {
        const r = await once(attempt);
        tally.runs++;
        if (r === "fail") {
          tally.failed++;
          tally.loadPerCore = Math.min(tally.loadPerCore ?? Infinity, loadavg()[0] / cpus().length);
        }
        if (r === "stopped") tally.stopped++;
        return r;
      };
      const first = await counted(0);
      let result: OnMain = first;
      // A rerun that is stopped did not pass either, so only a pass changes the verdict; the tally says what happened.
      for (let attempt = 1; first === "fail" && attempt <= reruns; attempt++) {
        if (await counted(attempt) === "pass") { result = "flaky"; break; }
      }
      results.set(file, result);
      tallies.set(file, tally);
    }
  } finally {
    drop();
  }
  return { results, tallies };
}

/** Each file's last failing run's log, for what the Release Captain is told. */
const lastFailureLog = new Map<string, string>();

/** The last lines of a log, or a note saying it could not be read. */
export function tailOf(path: string | undefined, lines = TAIL_LINES): string {
  if (!path) return "(no output kept)";
  try { return readFileSync(path, "utf8").trimEnd().split("\n").slice(-lines).join("\n"); } catch { return `(could not read ${path})`; }
}

/** What the Release Captain is told about a file main fails on this machine: its title line first. */
export function releaseBody(j: Whose, sha: string, task: string | undefined, host: string, load: { avg: number[]; cores: number }, tail: string): string {
  const run = `Run it: bun test ./${j.file} from its package, on main.`;
  const found = `Local CI found it while judging ${task || "a change"}, and let that change go on.`;
  const runs = runsSaid(j.tally ?? ALL_FAILED);
  const passedAt = j.poolSha ? `main's pool CI passed it at ${short(j.poolSha)}` : "main's pool CI had not judged it";
  const head = j.flaky
    ? [
      `${j.file} is flaky on ${host}: it failed alone on main ${short(sha)}, then passed a rerun`,
      `Run alone on main ${short(sha)} on ${host}, ${runs}, while ${passedAt}. A flaky test is fixed or quarantined within 14 days (QUARANTINE.md). ${found}`,
    ]
    : j.unjudged
      ? [
        `Pool CI has not judged main ${short(sha)} yet; ${j.file} fails on ${host}`,
        `Lower urgency. Run alone on main ${short(sha)} on ${host}, ${runs}, and main's pool CI had not judged that commit when this was filed${j.poolSha ? ` (it passed the file at ${short(j.poolSha)})` : ""}. If main is red, pool CI says so once it judges the commit; if it passes there, this machine fails it. ${found}`,
      ]
      : [
        `${j.file} fails only on ${host}, pool CI passes it at ${short(j.poolSha ?? sha)}`,
        `Run alone on main ${short(sha)} on ${host}, ${runs}, while main's pool CI passed the same commit. Something about this machine fails it: its load, a tool or a limit only it has. ${found}`,
      ];
  return [
    ...head,
    `Load on ${host}: ${load.avg.map((n) => n.toFixed(1)).join(" / ")} (1, 5, 15 min) on ${load.cores} cores.`,
    run,
    "",
    j.flaky ? "A failing run's output:" : "Last failing run's output:",
    "```",
    tail,
    "```",
  ].join("\n");
}

/**
 * The line of `file` a failing run's output points at: its stack frame, else (a timeout prints none) the line of
 * `source`, the file's text, that names the first failing test. Null when neither is found.
 */
export function failingLine(file: string, output: string, source?: string | null): number | null {
  const m = new RegExp(`${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:(\\d+):\\d+`).exec(output);
  if (m) return Number(m[1]);
  const name = /^\(fail\) (?:.* > )?(.+?) \[[0-9.]+m?s\]$/m.exec(output)?.[1];
  if (!name || !source) return null;
  const at = source.split("\n").findIndex((l) => [`"${name}"`, `'${name}'`, `\`${name}\``].some((q) => l.includes(q)));
  return at < 0 ? null : at + 1;
}

/** The codecast session `cast blame --porcelain` names, or null. */
export function blamedSession(porcelain: string): string | null {
  return /^codecast-session (\S+)$/m.exec(porcelain)?.[1] ?? null;
}

/** Whether `cast sessions <id> --json` shows the session still running or waiting on a wake, rather than done, idle or killed. */
export function sessionLive(json: string): boolean {
  try {
    const s = JSON.parse(json)?.sessions?.[0];
    return !!s && !s.killed && ["working", "needs_input", "needs-input", "dormant"].includes(String(s.work_state ?? s.activity?.state ?? ""));
  } catch { return false; }
}

/** The role handle `cast route --json` filed the request with, or null when its router was unsure and filed nothing. */
export function routedTo(json: string): string | null {
  try { return JSON.parse(json)?.owner?.handle ?? null; } catch { return null; }
}

const castIn = (args: string[], body: string) => Bun.spawnSync(["cast", ...args], { stdin: new TextEncoder().encode(body), stdout: "pipe", stderr: "pipe" });

/**
 * A flake's owner hears it: the session cast blame names for the failing line, while it is live (it wrote the code
 * and can act now), else the role whose area the org's router places it with, else the Release Captain. Returns who.
 */
function tellFlake(j: Whose, sha: string, body: string, wsLog: string): string | null {
  const log = (cmd: string, r: { stdout: Buffer; stderr: Buffer }) => writeFileSync(wsLog, `$ ${cmd}\n${r.stdout}${r.stderr}`, { flag: "a" });
  const line = failingLine(j.file, tailOf(lastFailureLog.get(j.file), Infinity), git(["show", `${sha}:${j.file}`]));
  const blame = line === null ? null : Bun.spawnSync(["cast", "blame", "--porcelain", "--rev", sha, "-L", `${line},${line}`, j.file], { stdout: "pipe", stderr: "pipe" });
  const session = blame?.exitCode === 0 ? blamedSession(blame.stdout.toString()) : null;
  if (session) {
    const state = Bun.spawnSync(["cast", "sessions", session, "--json"], { stdout: "pipe", stderr: "pipe" });
    if (state.exitCode === 0 && sessionLive(state.stdout.toString())) {
      const sent = castIn(["send", session, "-"], body);
      log(`cast send ${session}`, sent);
      if (sent.exitCode === 0) return `session ${session}, which wrote line ${line}`;
    }
  }
  const routed = castIn(["route", "--json", "-"], body);
  log("cast route --json", routed);
  const role = routed.exitCode === 0 ? routedTo(routed.stdout.toString()) : null;
  if (role) return `@${role}`;
  const release = castIn(["route", "--to", "@release", "-"], body);
  log("cast route --to @release", release);
  return release.exitCode === 0 ? "the Release Captain (no owner found)" : null;
}

/** Tell who should hear of a file main fails on this machine, once per file a day (a mark in the repository's git dir). */
function tell(j: Whose, sha: string, task: string | undefined, logDir: string): void {
  const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const day = new Date().toISOString().slice(0, 10);
  const mark = common && join(common, "codecast", "main-red-told", day, encodeURIComponent(j.file));
  if (mark && existsSync(mark)) return;
  const body = releaseBody(j, sha, task, hostname(), { avg: loadavg(), cores: cpus().length }, tailOf(lastFailureLog.get(j.file)));
  const wsLog = join(logDir, "workspace.log");
  if (j.flaky) {
    const who = tellFlake(j, sha, body, wsLog);
    if (!who) return void console.log(`Could not tell anyone that ${j.file} is flaky on this machine.`);
    console.log(`Told ${who} that ${j.file} is flaky on this machine.`);
  } else {
    const r = castIn(["route", "--to", "@release", "-"], body);
    writeFileSync(wsLog, `$ cast route --to @release\n${r.stdout}${r.stderr}`, { flag: "a" });
    if (r.exitCode !== 0) return void console.log(`Could not tell the Release Captain about ${j.file} (cast route exited ${r.exitCode}).`);
    console.log(j.unjudged ? `Told the Release Captain, at lower urgency, that ${j.file} fails on this machine and pool CI has not judged main yet.` : `Told the Release Captain that ${j.file} fails only on this machine.`);
  }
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
    runOnMain: (files, sha, reruns) => runOnMain(files, sha, reruns, scratch, logDir),
    tell: (j, sha) => tell(j, sha, task, logDir),
    log: (line) => console.log(line),
  }).then((code) => process.exit(code), (err) => {
    console.log(`The check against main crashed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  });
}
