// `cast ci failures` (ct-113778): every red verdict of our own CI runner in a window, each placed under the one cause
// that made it red, so the reds a change did not cause (a flaky test, main already red, a broken host) can be counted
// and driven down. The classifier is pure: it reads the runner's verdicts and the pool's leases (ciFailures.runs) and a
// History of the repository (the order of main's commits and the files between two commits), which the command reads
// from git.
//
// Main's verdicts are its main runs and the landing runs main took as its own (main_verdict_at: Land put that tip on
// main after its landing run passed, and main ran no CI of its own). A verdict is compared only with verdicts of the
// same name (one per lane). A run that never got a verdict (its lease ended infra, refused or with nothing recorded) is
// an infra red.
//
// A red run's failures are its units: each failing test (file and name), or, for a job that failed with no test
// parsed (a typecheck, a crash between tests), the job with the first error line of its excerpt. A unit's cause:
//   infra     the run's verdict is infra or it never got one; or its job ended infra, timed out, or failed in a setup
//             step (installing, restoring, uploading); or the run is red with no failing job.
//   flaky     the same commit's other verdict of the same name passed the unit; or the unit passed on its base, failed
//             here on a change that did not touch its file, and passed again at the next verdict with no change between
//             to its file or to the change's files in its package.
//   main-red  the base already failed the unit: for a main verdict the nearest earlier main verdict whose job ran, for
//             a landing run the nearest main verdict at or below the main commit it was built on.
//   own       the unit passed on its base, and the change touched its file, or it still failed at the next verdict
//             (a break that stayed until something fixed it), or the next verdict passed it after a change that
//             touched its file, or a file of its package the change touched (fixed forward), or (a landing run with no
//             retry) nothing else.
//   ambiguous no base verdict to compare with, or no later verdict yet to tell a break from a flake.
// A run's cause is own if any unit is own, else ambiguous if any is, else main-red, flaky, infra in that order.
//
// A rerun of the same commit and kind overwrites its verdict, so a red that passed when run again is invisible here:
// flaky is a lower bound (FLAKY_CAVEAT).

export type CiFailureRow = { job: string; test: string | null; file: string | null; assertion?: string | null; excerpt?: string };
export type CiJobRow = { name: string; conclusion: string; counts: boolean; failing: CiFailureRow[]; note?: string | null };
export type CiRunRow = {
  sha: string;
  /** The verdict's name: one per lane (codecast-ci, codecast-ci-darwin). */
  name: string;
  run_kind: "main" | "landing";
  status: string;
  conclusion: string | null;
  started_at: number;
  host: string | null;
  run_id: string | null;
  /** A landing run's branch, so a retry of the same change is found. */
  landing: string | null;
  /** A passed landing run main took as its verdict on that commit. */
  main_verdict_at?: number | null;
  /** The run never got a verdict: how its lease ended (infra, refused, ...). */
  no_verdict?: string | null;
  jobs: CiJobRow[];
};
/** What the pool was asked to run on a commit (ci_leases), for the runs that ended without a verdict. */
export type CiLeaseRow = {
  sha: string;
  lane: string;
  event: "push" | "pull_request";
  status: string;
  conclusion: string | null;
  host: string | null;
  run_id: string | null;
  landing: string | null;
  queued_at: number;
  claimed_at: number | null;
};

export type Cause = "own" | "flaky" | "main-red" | "infra" | "ambiguous";
export const CAUSES: Cause[] = ["own", "flaky", "main-red", "infra", "ambiguous"];

export const FLAKY_CAVEAT = "flaky is a lower bound: a rerun of the same commit overwrites its verdict, so a red that passed when run again is not seen here (Land notes each one on its task)";

export interface History {
  /** A commit's place along main's first-parent history (older is smaller), or null when it is not on main or unknown. */
  mainIndex(sha: string): number | null;
  /** The main commit a landing candidate was built on, or null when unknown. */
  baseOf(sha: string): string | null;
  /** The files that differ between two commits, or null when unknown. */
  touched(from: string, to: string): string[] | null;
}

export type Unit = { key: string; job: string; family: string; test: string | null; file: string | null; cause: Cause; why: string };
export type ClassifiedRun = { sha: string; name: string; run_kind: "main" | "landing"; run_id: string | null; host: string | null; started_at: number; landing: string | null; cause: Cause; units: Unit[] };

/** A job's family: its name without a shard suffix (test-web.2-4 is test-web), since a test can move between shards. */
export function jobFamily(name: string): string {
  return name.replace(/\.\d+-\d+$/, "");
}

/** The aggregate job that fails whenever another does. */
const AGGREGATE = new Set(["verify"]);

/** The failed jobs that say what failed: the aggregate only when nothing else did. */
export function realFailures<J extends { name: string }>(failed: J[]): J[] {
  const real = failed.filter((j) => !AGGREGATE.has(j.name));
  return real.length ? real : failed;
}

/** A step that sets a job up rather than tests anything: a failure there is the host's, not the code's. */
const SETUP_STEP = /^(Install |Restore |Save |Upload |Allow |Set up )|actions\/(checkout|cache|setup)|setup-/i;

/** Why a failed job's failures are the host's, from its conclusion and its note (`timed out in: X`, `X: failed`). */
export function jobInfra(j: CiJobRow): string | null {
  if (j.conclusion === "infra") return `the job ended infra${j.note ? ` (${j.note.slice(0, 80)})` : ""}`;
  const note = j.note ?? "";
  const timedOut = /timed out[^;]*/.exec(note);
  if (timedOut) return `the job ${timedOut[0]}`;
  const step = [...note.matchAll(/(?:^|;\s*)([^;]+): failed/g)].map((m) => m[1]!.trim()).find((x) => SETUP_STEP.test(x));
  return step ? `setup step failed: ${step}` : null;
}

function errorLine(excerpt: string | undefined): string {
  const line = (excerpt ?? "").split("\n").map((l) => l.trim()).find((l) => /error|fail/i.test(l) && !/^#/.test(l));
  // A path names the host's work directory and the shard, which differ between runs of the same failure.
  return (line ?? "").replace(/(['"])\/[^'"]*\1|\/\S+/g, "<path>").replace(/\s+/g, " ").slice(0, 100);
}

/** The package a job tests (test-web.1-4, typecheck.web-web: web), or null for jobs over every package. */
function jobPackage(job: string): string | null {
  const pkg = /^(?:test|typecheck)[-.]([a-z]+)/.exec(job)?.[1];
  return pkg && pkg !== "always" ? pkg : null;
}

/** A test file as the repository names it: runners report some relative to their package (src/x.test.ts). */
export function testPath(file: string, job: string): string {
  if (file.startsWith("packages/") || file.startsWith("scripts/") || file.startsWith("/")) return file;
  const pkg = jobPackage(job);
  return pkg ? `packages/${pkg}/${file}` : file;
}

/** A failing test's identity across runs: its file and name, or a job's first error line when no test was parsed. */
export function unitKey(family: string, f: CiFailureRow | null): string {
  if (f && (f.file || f.test)) return `${family}|${f.file ?? ""}|${f.test ?? ""}`;
  return `${family}|${f ? errorLine(f.excerpt) : ""}|`;
}

type RawUnit = Omit<Unit, "cause" | "why"> & { infra: string | null };

/**
 * The package a unit tests (packages/web/), so a fix is matched only by files there and not by a hub file every change
 * touches; "" (anywhere) for a whole-tree guard.
 */
function packageOf(u: RawUnit): string {
  // test-always runs the whole-tree guards and ratchets: what trips one (a file past its line pin) can be anywhere.
  if (u.family === "test-always") return "";
  const fromFile = u.file && /^packages\/[^/]+\//.exec(u.file)?.[0];
  if (fromFile) return fromFile;
  const pkg = jobPackage(u.family);
  return pkg ? `packages/${pkg}/` : "";
}

/** A red run's units, one per distinct failing test (or failed job with none parsed). */
export function unitsOf(run: CiRunRow): RawUnit[] {
  const failed = run.jobs.filter((j) => j.counts && j.conclusion !== "success" && j.conclusion !== "skipped");
  const out = new Map<string, RawUnit>();
  for (const j of realFailures(failed)) {
    const family = jobFamily(j.name);
    const infra = jobInfra(j);
    const fs = j.failing.length ? j.failing : [null];
    for (const f of fs) {
      const file = f?.file ? testPath(f.file, j.name) : null;
      const key = unitKey(family, f && { ...f, file });
      if (!out.has(key)) out.set(key, { key, job: j.name, family, test: f?.test ?? null, file, infra });
    }
  }
  return [...out.values()];
}

/** A verdict's lane, from its name: the runner names a lane other than linux after it (codecast-ci-darwin). */
export function laneOf(name: string): string {
  if (name.startsWith("lane:")) return name.slice(5);
  return /-darwin$/.test(name) ? "darwin" : "linux";
}

/** The runs the pool started and that never got a verdict: a lease that ended without one, and no completed row of its lane. */
export function noVerdictRuns(leases: CiLeaseRow[], runs: CiRunRow[]): CiRunRow[] {
  const verdicts = new Set(runs.filter((r) => r.status === "completed").map((r) => `${r.sha}|${r.run_kind}|${laneOf(r.name)}`));
  const out: CiRunRow[] = [];
  for (const l of leases) {
    const kind = l.event === "pull_request" ? "landing" : "main";
    if (l.status !== "done" || l.conclusion === "success" || (l.conclusion ?? "").startsWith("superseded")) continue;
    if (verdicts.has(`${l.sha}|${kind}|${l.lane}`)) continue;
    out.push({
      sha: l.sha, name: `lane:${l.lane}`, run_kind: kind, status: "completed", conclusion: "infra", started_at: l.claimed_at ?? l.queued_at,
      host: l.host, run_id: l.run_id, landing: l.landing, no_verdict: l.conclusion ?? "none", jobs: [],
    });
  }
  return out;
}

const isRed = (r: CiRunRow) => r.status === "completed" && (r.conclusion === "failure" || r.conclusion === "infra");
const judged = (r: CiRunRow) => r.status === "completed" && (r.conclusion === "success" || r.conclusion === "failure");
/** A verdict main stands on: a main run, or a passed landing run main took as its own. */
export const isMainVerdict = (r: CiRunRow) => r.run_kind === "main" || !!r.main_verdict_at;

/** Whether a run says anything about a unit: "fail", "pass" (its job ran and the unit is not among its failures) or null. */
function verdictOn(run: CiRunRow, u: RawUnit, units: Map<CiRunRow, Set<string>>): "fail" | "pass" | null {
  if (!judged(run)) return null;
  if (units.get(run)?.has(u.key)) return "fail";
  const ran = run.jobs.some((j) => jobFamily(j.name) === u.family && (j.conclusion === "success" || j.conclusion === "failure"));
  return ran ? "pass" : null;
}

export function classify(runs: CiRunRow[], history: History): ClassifiedRun[] {
  const unitSets = new Map<CiRunRow, Set<string>>();
  const unitsByRun = new Map<CiRunRow, RawUnit[]>();
  for (const r of runs) if (isRed(r)) {
    const us = unitsOf(r);
    unitsByRun.set(r, us);
    unitSets.set(r, new Set(us.map((u) => u.key)));
  }
  // Main's verdicts of each name along its history; when git does not place every one, by start time.
  const orderedOf = new Map<string, CiRunRow[]>();
  for (const name of new Set(runs.map((r) => r.name))) {
    const mainRuns = runs.filter((r) => r.name === name && isMainVerdict(r));
    const placed = mainRuns.map((r) => ({ r, at: history.mainIndex(r.sha) }));
    orderedOf.set(name, placed.every((p) => p.at !== null)
      ? placed.sort((a, b) => a.at! - b.at! || a.r.started_at - b.r.started_at).map((p) => p.r)
      : mainRuns.slice().sort((a, b) => a.started_at - b.started_at));
  }
  const position = new Map<CiRunRow, number>();
  for (const list of orderedOf.values()) list.forEach((r, i) => position.set(r, i));
  const bySha = new Map<string, CiRunRow[]>();
  for (const r of runs) bySha.set(r.sha, [...(bySha.get(r.sha) ?? []), r]);

  /** The nearest main verdict at or before position i, walking down, that speaks about the unit. */
  const below = (ordered: CiRunRow[], i: number, u: RawUnit) => {
    for (let k = i; k >= 0; k--) { const v = verdictOn(ordered[k]!, u, unitSets); if (v) return { run: ordered[k]!, v }; }
    return null;
  };
  /** Where a landing candidate's base sits in main's verdicts: the last main verdict at or below the commit it was built on. */
  const landingBase = (ordered: CiRunRow[], r: CiRunRow): number => {
    const base = history.baseOf(r.sha);
    const at = base ? history.mainIndex(base) : null;
    let k = -1;
    for (let i = 0; i < ordered.length; i++) {
      if (at === null ? ordered[i]!.started_at <= r.started_at : (history.mainIndex(ordered[i]!.sha) ?? Infinity) <= at) k = i;
    }
    return k;
  };

  const classifyUnit = (r: CiRunRow, u: RawUnit): { cause: Cause; why: string } => {
    if (r.no_verdict) return { cause: "infra", why: `the run ended without a verdict (${r.no_verdict})` };
    if (r.conclusion === "infra") return { cause: "infra", why: "the run's verdict is infra" };
    if (u.family === "") return { cause: "infra", why: "red with no failing job" };
    if (u.infra) return { cause: "infra", why: u.infra };
    const twin = (bySha.get(r.sha) ?? []).find((o) => o !== r && o.name === r.name && verdictOn(o, u, unitSets) === "pass");
    if (twin) return { cause: "flaky", why: `the same commit's ${isMainVerdict(twin) ? "main" : "landing"} verdict passed it` };
    const ordered = orderedOf.get(r.name) ?? [];
    const mainAt = position.get(r);
    const baseAt = mainAt !== undefined ? mainAt - 1 : landingBase(ordered, r);
    const base = baseAt >= 0 ? below(ordered, baseAt, u) : null;
    if (!base) return { cause: "ambiguous", why: "no earlier main verdict ran its job" };
    if (base.v === "fail") return { cause: "main-red", why: `main already failed it at ${base.run.sha.slice(0, 10)}` };
    const change = history.touched(base.run.sha, r.sha);
    if (u.file && change?.includes(u.file)) return { cause: "own", why: "the change touched its file" };
    // The next verdict on the same change: main's next verdict with the job, or the landing branch's next run.
    let next: CiRunRow | null = null;
    if (mainAt !== undefined) {
      for (let k = mainAt + 1; k < ordered.length && !next; k++) if (verdictOn(ordered[k]!, u, unitSets)) next = ordered[k]!;
    } else if (r.landing) {
      next = runs.filter((o) => o.run_kind === "landing" && o.name === r.name && o.landing === r.landing && o.started_at > r.started_at && verdictOn(o, u, unitSets))
        .sort((a, b) => a.started_at - b.started_at)[0] ?? null;
    }
    if (!next) {
      return mainAt === undefined
        ? { cause: "own", why: "its base passed it and no retry of the change says otherwise" }
        : { cause: "ambiguous", why: "no later main verdict has run its job yet" };
    }
    if (verdictOn(next, u, unitSets) === "fail") return { cause: "own", why: `still failing at the next verdict ${next.sha.slice(0, 10)}` };
    const fix = history.touched(r.sha, next.sha);
    const scope = packageOf(u);
    if (fix && ((u.file && fix.includes(u.file)) || (change ?? []).some((f) => f.startsWith(scope) && fix.includes(f)))) {
      return { cause: "own", why: `fixed forward by ${next.sha.slice(0, 10)}` };
    }
    return { cause: "flaky", why: `passed again at ${next.sha.slice(0, 10)} with no change to its file${fix ? " or to the change's files in its package" : " (files unknown)"}` };
  };

  const out: ClassifiedRun[] = [];
  for (const r of runs) {
    if (!isRed(r)) continue;
    const raw = unitsByRun.get(r)!;
    const units: Unit[] = (raw.length ? raw : [{ key: "|", job: "", family: "", test: null, file: null, infra: null }])
      .map(({ infra, ...u }) => ({ ...u, ...classifyUnit(r, { ...u, infra }) }));
    const has = (c: Cause) => units.some((u) => u.cause === c);
    const cause: Cause = has("own") ? "own" : has("ambiguous") ? "ambiguous" : has("main-red") ? "main-red" : has("flaky") ? "flaky" : "infra";
    out.push({ sha: r.sha, name: r.name, run_kind: r.run_kind, run_id: r.run_id, host: r.host, started_at: r.started_at, landing: r.landing, cause, units });
  }
  return out;
}

export type Offender = { name: string; reds: number; examples: { sha: string; job: string; cause: Cause }[] };
export type KindSummary = { runs: number; red: number; by_cause: Record<Cause, number> };
export type FailureReport = {
  since: number;
  until: number;
  /** main: main's verdicts (main runs and the landing runs it took as its own); landing: every landing run. */
  kinds: Record<"main" | "landing", KindSummary>;
  top_jobs: Offender[];
  top_tests: Offender[];
  ambiguous: { sha: string; run_kind: string; why: string }[];
  runs: ClassifiedRun[];
  /** What the numbers cannot show, for a reader of --json. */
  caveats: string[];
};

/** The breakdown over runs started in [since, until): earlier and later runs serve only as bases and next verdicts. */
export function failureReport(verdicts: CiRunRow[], leases: CiLeaseRow[], history: History, since: number, until = Infinity, top = 10): FailureReport {
  const all = [...verdicts, ...noVerdictRuns(leases, verdicts)];
  const inWindow = (r: { started_at: number }) => r.started_at >= since && r.started_at < until;
  const classified = classify(all, history).filter(inWindow);
  const empty = (): KindSummary => ({ runs: 0, red: 0, by_cause: { own: 0, flaky: 0, "main-red": 0, infra: 0, ambiguous: 0 } });
  const kinds = { main: empty(), landing: empty() };
  for (const r of all) {
    if (!inWindow(r) || r.status !== "completed" || !r.conclusion) continue;
    // An adopted landing run is both: a landing candidate's verdict and main's.
    if (isMainVerdict(r)) kinds.main.runs++;
    if (r.run_kind === "landing") kinds.landing.runs++;
  }
  for (const r of classified) { kinds[r.run_kind].red++; kinds[r.run_kind].by_cause[r.cause]++; }
  // Offenders: each non-own red run counts once for every job and test whose unit made it red.
  const jobs = new Map<string, Offender & { seen: Set<string> }>();
  const tests = new Map<string, Offender & { seen: Set<string> }>();
  const bump = (m: typeof jobs, name: string, r: ClassifiedRun, u: Unit) => {
    const o = m.get(name) ?? { name, reds: 0, examples: [], seen: new Set<string>() };
    const id = `${r.sha}|${r.name}|${r.run_kind}`;
    if (!o.seen.has(id)) { o.seen.add(id); o.reds++; if (o.examples.length < 3) o.examples.push({ sha: r.sha, job: u.job, cause: u.cause }); }
    m.set(name, o);
  };
  for (const r of classified) {
    if (r.cause === "own" || r.cause === "ambiguous") continue;
    for (const u of r.units.filter((x) => x.cause === r.cause && x.family)) {
      bump(jobs, u.family, r, u);
      bump(tests, u.file || u.test ? `${u.file ?? "?"} › ${u.test ?? "(file)"}` : `${u.family}: ${u.key.split("|")[1] || "(no test parsed)"}`, r, u);
    }
  }
  const rank = (m: typeof jobs) => [...m.values()].map(({ seen: _s, ...o }) => o).sort((a, b) => b.reds - a.reds || a.name.localeCompare(b.name)).slice(0, top);
  return {
    since, until: Number.isFinite(until) ? until : Date.now(), kinds, top_jobs: rank(jobs), top_tests: rank(tests),
    ambiguous: classified.filter((r) => r.cause === "ambiguous").map((r) => ({ sha: r.sha, run_kind: r.run_kind, why: r.units.find((u) => u.cause === "ambiguous")!.why })),
    runs: classified,
    caveats: [FLAKY_CAVEAT],
  };
}

const pct = (n: number, d: number) => (d ? `${Math.round((100 * n) / d)}%` : "-");

export function failureLines(rep: FailureReport, repository: string): string[] {
  const out = [`${repository}: CI pool verdicts ${new Date(rep.since).toISOString().slice(0, 16)} to ${new Date(rep.until).toISOString().slice(0, 16)} UTC`, ""];
  for (const kind of ["main", "landing"] as const) {
    const k = rep.kinds[kind];
    out.push(`${kind.padEnd(8)} ${k.red}/${k.runs} red (${pct(k.red, k.runs)})   ` + CAUSES.map((c) => `${c} ${k.by_cause[c]} (${pct(k.by_cause[c], k.red)})`).join("  "));
  }
  out.push(`         (main counts the landing runs main took as its verdict; ${FLAKY_CAVEAT})`);
  for (const [title, list] of [["Top jobs by reds a change did not cause", rep.top_jobs], ["Top tests by reds a change did not cause", rep.top_tests]] as const) {
    out.push("", title + ":");
    if (!list.length) out.push("  none");
    for (const o of list) out.push(`  ${String(o.reds).padStart(4)}  ${o.name}   e.g. ${o.examples.map((e) => `${e.sha.slice(0, 10)} ${e.job} (${e.cause})`).join(", ")}`);
  }
  if (rep.ambiguous.length) {
    out.push("", `Could not place ${rep.ambiguous.length}:`);
    for (const a of rep.ambiguous.slice(0, 20)) out.push(`  ${a.sha.slice(0, 10)} ${a.run_kind}: ${a.why}`);
  }
  return out;
}

/**
 * A History read from a checkout's git: main's first-parent order from `ref` and each main commit's files, from one
 * `git log` over the window; a candidate off main reads its merge base and diff from git, each cached.
 */
export function gitHistory(ref: string, git: (args: string[]) => string | null, since: number): History {
  const order = new Map<string, number>();
  const files: string[][] = [];
  const log = git(["log", "--first-parent", "--reverse", "--diff-merges=first-parent", "--name-only", "--format=%x00%H", `--since=${Math.floor(since / 1000)}`, ref]) ?? "";
  for (const chunk of log.split("\0").slice(1)) {
    const [sha, ...rest] = chunk.split("\n");
    order.set(sha!, files.length);
    files.push(rest.filter(Boolean));
  }
  const list = [...order.keys()];
  const bases = new Map<string, string | null>();
  const diffs = new Map<string, string[] | null>();
  return {
    mainIndex: (sha) => order.get(sha) ?? null,
    baseOf(sha) {
      if (!bases.has(sha)) {
        // A candidate that landed is on main: its base is the commit below it there.
        const at = order.get(sha);
        bases.set(sha, at !== undefined ? (list[at - 1] ?? null) : (git(["merge-base", sha, ref])?.trim() || null));
      }
      return bases.get(sha)!;
    },
    touched(from, to) {
      const a = order.get(from), b = order.get(to);
      // Both on main: every file a commit in (from, to] touched, so a change undone again still counts.
      if (a !== undefined && b !== undefined) return a >= b ? [] : [...new Set(files.slice(a + 1, b + 1).flat())];
      const k = `${from}..${to}`;
      if (!diffs.has(k)) { const out = git(["diff", "--name-only", from, to]); diffs.set(k, out === null ? null : out.split("\n").filter(Boolean)); }
      return diffs.get(k)!;
    },
  };
}

/** No checkout of the repository here: main's order falls back to start times, and no change's files are known. */
export const NO_HISTORY: History = { mainIndex: () => null, baseOf: () => null, touched: () => null };
