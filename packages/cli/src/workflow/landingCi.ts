// Land's CI gate (ct-112400): with a repository's landing gate on (`cast ci gate on`, ci_pools.landing_gate), the
// change flow's Land (`cast ship land`, mergeStation.ts) pushes onto the default branch only a commit its CI pool passed
// as a landing run. Under the repository's lease, after the rebase and before any before-merge step (so a red run never
// leaves a backend deployed that main does not hold), it pushes the rebased tip to a landing branch, asks the pool
// (`cast ci request <tip> --landing <branch>`) and waits for the verdict.
//
// What the verdict proves. The pool merges the tip --no-ff onto the default branch's tip as it starts (ciRun/run.ts),
// and the default branch only fast-forwards. A base that is an ancestor of the tip gives a merge whose tree is the
// tip's own; a base past the tip's parent means the default branch moved, and then the fast-forward push of the tip is
// refused and Land goes round onto the new tip, a new sha with a run of its own. So a green landing run on the sha that
// is pushed tested exactly the tree that lands. A green run of the default branch's own (a push run) on the same sha
// tested the sha itself and counts the same.
//
// Only a failure is red: CI runs once more, and red twice is exit 7, its brief the session's next turn and the task's
// blocker. A run whose job saw a test fail, and fail again when it ran that file once more, is red twice by itself
// (provenRed): a second whole run held the line 7 minutes for a known answer (chg-166, 2027-01-01). infra, refused and not_triggered say nothing about the change, so the pool is asked again (a split's probes
// as its top is), and never send the session a brief. The wait has a budget of its own: the stall detector reads the gap
// between steps as idle, so a wait that never ended would hold the lease while every landing behind it waited. A pool
// that gives no verdict within its asks or the budget is exit 4: nothing lands, the lease goes to the next in line and
// the run keeps its place (landSplit.ts poolHold), since a broken host says nothing about the change.
import { GIT_PUSH } from "../gitPush.js";
import { jobFamily, realFailures } from "../ciFailures.js";
import { FAILED_AGAIN } from "@codecast/shared/contracts/ciFailures";
import type { Exec } from "../lineMerge.js";
import { noteCommand } from "./runNoteCmd.js";

export type LandingCiArgs = {
  repository: string | null | undefined;
  runId: string;
  /** The rebased commit about to land, and the default branch's tip it sits on. */
  tip: string;
  /** The holder's tip before Land put its run's trailer on it (landBatch.ts): the same tree on the same parent, so CI's
   *  pass of it is a pass of the tip (of the first probe's, in a batch). */
  unmarked?: string;
  /** The gate as the batch read it (landBatch.ts batchMates): a batch stacked because the gate was on is judged by
   *  that answer, never landed untested because a second read said off. */
  gate?: Gate;
  /** A batch's shorter stacks, the holder's own tip first: at the top's first red, CI runs on them (probes, in rounds:
   *  splitPoints) beside the top's rerun to find the first red one. The holder's own is asked for ahead of the rerun: with one CI machine they
   *  queue one behind another, and it is the run that can land something. The station gets them (`split`) in place of a
   *  brief and blames by them (landSplit.ts) once they say whose the red is, the top is red again, or the budget ends;
   *  a rerun that passes first lands the whole batch and drops them. */
  prefixes?: string[];
  onto: string;
  /** The tree the tip is checked out in, which pushes the landing branch. */
  at: string;
  post: (path: string, body: Record<string, unknown>) => Promise<any>;
  exec: Exec;
  log: (line: string) => void;
  /** What a red verdict is a blocker on: the run's change (chg-N), else its task. */
  taskId?: string;
  /** The branch the tip is tested from: `land/<runId>`, Land's own, unless named (the round's early run, checkCi.ts). */
  branch?: string;
  /** How many red runs make the verdict red: two, unless the caller has a later run to settle a flaky test (checkCi.ts). */
  maxReds?: 1 | 2;
  /** Ask for a new run even where the tip has a finished one that did not pass. */
  again?: boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  budgetMs?: number;
  /** How much longer than the budget to wait once a host has started the run: giving up then wastes the run (checkCi.ts). */
  finishMs?: number;
};

/** Whether a repository lands only what its CI pool passed, and the pool's name (readGate). */
export type Gate = { on: boolean; name: string | null };

/** The repository's landing gate. A backend from before the gate has none to switch on: off. */
export async function readGate(post: LandingCiArgs["post"], repository: string): Promise<Gate | { refused: string }> {
  try {
    const g = await post("/cli/ci/gate", { repository });
    return { on: g?.on === true, name: g?.name ?? null };
  } catch (err) {
    if (/has no \/cli\/ci\/gate route/.test(message(err))) return { on: false, name: null };
    return { refused: `could not read whether ${repository} lands only on green CI (${message(err)}); nothing landed` };
  }
}

/** What CI said about one shorter stack of a red batch: `unjudged` (no verdict within the budget, or the pool refused)
 *  says nothing about any landing in it. */
export type Probe = { sha: string; branch: string; state: "passed" | "failed" | "unjudged"; show: Show; why?: string };
/** null: the tip may land (CI passed it, or the repository's gate is off). `split`: a batch red on its top, `reds`
 *  times, with its probes. Otherwise the station's exit and line: 4 when the pool gave no verdict. */
export type LandingCiResult = null | { code: 2 | 4 | 7; line: string } | { split: Split };
export type Split = { top: Show; reds: number; probes: Probe[]; runner: string };
/** How many landings the longest stack CI passed holds, 0 with none, in `stacks` from the shortest up: what a red batch lands. */
export const greenLength = (stacks: Probe[]) => stacks.map((p) => p.state).lastIndexOf("passed") + 1;

/** How many of a red batch's shorter stacks CI runs on in one round, beside the top's rerun: the pool has four machines. */
export const PROBES_AT_ONCE = 7;
/** Which of a red batch's shorter stacks to ask CI for next, by index: of those not `tried` between the longest green
 *  one and the shortest red one above it, all when they fit in one round, else a round's worth spread evenly, so two
 *  rounds find the red landing among 24. None once nothing is left between the two. */
export function splitPoints(probes: Array<Pick<Probe, "state">>, tried: ReadonlySet<number>): number[] {
  const green = probes.map((p) => p.state).lastIndexOf("passed") + 1;
  const red = probes.findIndex((p, i) => i >= green && p.state === "failed");
  const open = probes.map((_, i) => i).slice(green, red < 0 ? undefined : red).filter((i) => !tried.has(i));
  if (open.length <= PROBES_AT_ONCE) return open;
  return Array.from({ length: PROBES_AT_ONCE }, (_, k) => open[Math.floor(((k + 1) * open.length) / (PROBES_AT_ONCE + 1))]);
}

/** The whole wait, every run of the tip included: inside ship.cast's Land timeout with the lease's line and a deploy. */
export const LANDING_CI_MS = 25 * 60_000;
const POLL_MS = 15_000;
/** How often the pool may end a run of one stack without a verdict (infra, refused, not_triggered) before Land stops asking. */
const UNJUDGED_ASKS = 3;

const short = (sha: string) => sha.slice(0, 10);
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const sleeping = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export type Show = { requests?: any[]; runs?: any[] };
export const landingRequest = (r: Show) => (r.requests ?? []).find((q) => q.run_kind === "landing" && (q.lane ?? "linux") === "linux");

/** CI already passed the tip: a landing run, or the default branch's own run of the same sha. */
export function passed(r: Show, runner: string | null): boolean {
  if ((r.requests ?? []).some((q) => q.status === "completed" && q.conclusion === "success" && (q.lane ?? "linux") === "linux")) return true;
  return (r.runs ?? []).some((x) => x.kind === "runner" && (!runner || x.name === runner) && x.status === "completed" && x.conclusion === "success");
}

/** What the pool found on the tip's last landing run, as the session's brief; `foot` in place of where to read its logs. */
export function redBrief(r: Show, a: Pick<LandingCiArgs, "tip" | "onto">, runner: string, head?: string, foot?: string): string {
  const failing = failingJobs(r);
  const lines = [head ?? `CI (${runner}) failed twice on this change rebased onto main at ${short(a.onto)} (${short(a.tip)}), so nothing landed.`, ""];
  for (const j of failing) {
    lines.push(`${j.name}${j.counts === false ? " (does not count)" : ""}`);
    for (const f of (j.failing ?? []).slice(0, 10)) lines.push(`  ${f.file ?? "?"}${f.line ? `:${f.line}` : ""}  ${f.test ?? ""}${f.assertion ? `: ${f.assertion}` : ""}`);
  }
  if (!failing.length) lines.push("The verdict names no failing job.");
  lines.push("", foot ?? `A job's log: \`cast ci log ${a.tip} <job>\`. The whole verdict: \`cast ci show ${a.tip}\`.`);
  return lines.join("\n");
}

/** The failing jobs of a sha's last red run of `kind` (a landing run, or the default branch's own push run). */
export function failingJobs(r: Show, kind = "landing"): any[] {
  const run = (r.runs ?? []).filter((x) => x.kind === "runner" && x.run_kind === kind && x.conclusion === "failure").sort((x, y) => y.started_at - x.started_at)[0];
  return (run?.jobs ?? []).filter((j: any) => j.conclusion === "failure");
}

/** Whether a red run holds a test that failed twice in it: one that failed again in its job's own second run of the file. */
export const provenRed = (r: Show): boolean => failingJobs(r).some((j: any) => j.counts !== false && typeof j.note === "string" && j.note.includes(FAILED_AGAIN));

/** Each failing test, as `job: file test`; a job that names none counts as itself. */
export const failureLabels = (jobs: any[]): string[] => jobs.flatMap((j: any) => (j.failing?.length ? j.failing.map((f: any) => `${j.name}: ${f.file ?? "?"} ${f.test ?? ""}`.trim()) : [j.name]));

/** What a red run failed on: each failing test, itself whatever shard ran it, and each job that names none. */
const failuresOf = (r: Show): string[] => realFailures(failingJobs(r)).flatMap((j: any) => {
  const named = (j.failing ?? []).filter((f: any) => f.file || f.test);
  return named.length ? named.map((f: any) => `${f.file ?? "?"} ${f.test ?? ""}`) : [`job ${jobFamily(j.name)}`];
});

/** Whether two red runs have a failure in common. */
export function shareFailure(a: Show, b: Show): boolean {
  const among = failuresOf(b);
  return failuresOf(a).some((f) => among.includes(f));
}

/** Whether CI passed the holder's own tip already, in an earlier turn or in a batch it was stacked in (the same commit,
 *  landBatch.ts carryCommits): with few behind it, it lands now rather than wait for a run of the batch (landSplit.ts). */
export async function ownPass(o: Pick<LandingCiArgs, "post" | "tip" | "unmarked"> & { repository: string; runner: string | null }): Promise<boolean> {
  const show = (sha: string): Promise<Show> => o.post("/cli/ci/show", { repository: o.repository, sha });
  try {
    if (passed(await show(o.tip), o.runner)) return true;
    return !!o.unmarked && passed(await show(o.unmarked), o.runner);
  } catch { return false; } // landingCi reads it again, and refuses on what it cannot read
}

/** The failing tests of the tip's last landing run, one line, for the note on a run that passed the second time. */
const failingTests = (r: Show) => failureLabels(failingJobs(r)).slice(0, 5).join("; ") || "no failing test named";

export async function landingCi(a: LandingCiArgs): Promise<LandingCiResult> {
  if (!a.repository) return null;
  const repository = a.repository;
  const git = (...args: string[]) => a.exec("git", args, a.at);
  const sleep = a.sleep ?? sleeping;
  const now = a.now ?? Date.now;
  const refuse = (line: string): LandingCiResult => ({ code: 2, line: `${line}; nothing landed` });
  const hold = (line: string): LandingCiResult => ({ code: 4, line: `${line}; nothing landed` });
  const comment = (text: string, kind: string) => { if (a.taskId) a.exec("cast", noteCommand(a.taskId, text, kind), a.at); };

  const read = a.gate ?? (await readGate(a.post, repository));
  if ("refused" in read) return { code: 2, line: read.refused };
  const gate: Gate = read;
  if (!gate.on) return null;
  const runner: string = gate.name ?? "the CI pool";
  const show = async (): Promise<Show> => a.post("/cli/ci/show", { repository, sha: a.tip });

  try {
    if (passed(await show(), gate.name ?? null)) { a.log(`CI (${runner}) already passed ${short(a.tip)}`); return null; }
    if (a.unmarked && !a.prefixes && passed(await a.post("/cli/ci/show", { repository, sha: a.unmarked }), gate.name ?? null)) {
      a.log(`CI (${runner}) already passed ${short(a.unmarked)}, which ${short(a.tip)} is with its run's trailer`);
      return null;
    }
  } catch (err) { return refuse(`could not read CI on ${short(a.tip)} (${message(err)})`); }

  const branch = a.branch ?? `land/${a.runId}`;
  const maxReds = a.maxReds ?? 2;
  const push = (sha: string, to: string) => {
    const pushed = git(...GIT_PUSH, "--no-verify", "--force", "origin", `${sha}:refs/heads/${to}`);
    return pushed.status === 0 ? null : `could not push ${short(sha)} to ${to} for CI (${(pushed.stderr || pushed.stdout).trim().split("\n").pop()})`;
  };
  const pushFailed = push(a.tip, branch);
  if (pushFailed) return refuse(pushFailed);
  const minutes = Math.round((a.budgetMs ?? LANDING_CI_MS) / 60_000);
  const until = now() + (a.budgetMs ?? LANDING_CI_MS);
  /** One landing run of `sha` on `to`, waited for until the budget ends or `dropped` says nobody needs it: its state
   *  then, or null. */
  const ask = async (sha: string, to: string, again: boolean, dropped = () => false, asked = () => {}): Promise<{ status: string; conclusion: string | null } | null> => {
    if (dropped()) return null;
    let state = await a.post("/cli/ci/request", { repository, sha, landing: to, run_id: a.runId, ...(again ? { again: true } : {}) });
    asked();
    a.log(`CI (${runner}) on ${short(sha)} as ${to}: ${state.status}`);
    while (state.status !== "completed") {
      if (now() >= until + (state.status === "in_progress" ? a.finishMs ?? 0 : 0) || dropped()) return null;
      await sleep(POLL_MS);
      if (dropped()) return null;
      state = landingRequest(await a.post("/cli/ci/show", { repository, sha })) ?? state;
    }
    return state;
  };
  let reds = 0, unjudged = 0, again = a.again ?? false, redTests = "";
  // A batch's probes, asked for at its top's first red, beside the rerun: on 2026-12-22 they waited for the rerun to end
  // and the split of a red batch held the line 18 minutes. `probesOver`: the top was judged without them.
  let probing: Promise<void> | null = null, probesOver = false;
  /** Each probe as it stands (unjudged until it ends), and the top's last red run. */
  let probes: Probe[] = [], topRed: Show = {};
  /** The first stack above the longest green one is red on a test the top failed: that landing's change has failed CI
   *  twice, in two stacks, so neither the top's rerun nor a longer stack can say more. */
  const blamed = () => {
    const first = probes[greenLength(probes)];
    return first?.state === "failed" && shareFailure(first.show, topRed);
  };
  /** Whether the split ends early on that. Only after one more look at the whole batch's rerun and the longer stacks: a
   *  run that passed since its last poll would land the change about to be blamed. */
  let settled = false;
  const decided = () => settled;
  const confirmBlame = async () => {
    if (settled || !blamed()) return;
    // The batch passed when run again: left undecided, the wait on it reads that at its next poll and lands them all.
    const top = landingRequest(await show().catch((): Show => ({})));
    if (top?.status === "completed" && top.conclusion === "success") return;
    const open = [...probes.entries()].filter(([i, p]) => p.state === "unjudged" && i >= greenLength(probes));
    if (open.length) await Promise.all(open.map(async ([i, p]) => {
      const r: Show = await a.post("/cli/ci/show", { repository, sha: p.sha }).catch(() => ({}));
      const request = landingRequest(r);
      if (passed(r, gate.name ?? null) || (request?.status === "completed" && request.conclusion === "success")) probes[i] = { ...p, state: "passed", show: r };
    }));
    settled = blamed();
  };
  /** Asks for the stacks longer than the holder's own, once, when the pool has the top's rerun. */
  let longer = () => {};
  const startProbes = async (prefixes: string[]) => {
    probes = prefixes.map((sha, i) => ({ sha, branch: `land-probe/${a.runId}/${i + 1}`, state: "unjudged", show: {}, why: "the batch was judged without it" }));
    let settle = () => {};
    const enough = new Promise<void>((r) => { settle = r; });
    const run = (i: number, asked?: () => void) => probe(prefixes[i], i + 1, asked).then(async (p) => { probes[i] = p; await confirmBlame(); if (decided()) settle(); });
    let own: Promise<void> = Promise.resolve();
    await new Promise<void>((asked) => { own = run(0, asked).then(asked); });
    const tried = new Set([0]);
    const rounds = async () => {
      for (let next = splitPoints(probes, tried); next.length && !probesOver && !settled; next = splitPoints(probes, tried)) {
        next.forEach((i) => tried.add(i));
        await Promise.all(next.map((i) => run(i)));
      }
    };
    const rest = new Promise<void>((done) => { longer = () => { longer = () => {}; void rounds().then(() => done()); }; });
    probing = Promise.race([enough, Promise.all([own, rest]).then(() => {})]);
  };
  /** The top got no second verdict: a batch goes by its probes, a landing alone holds. */
  const noVerdict = async (line: string): Promise<LandingCiResult> => {
    if (!probing) return hold(line);
    await probing;
    a.log(decided() ? `CI (${runner}) says which landing made the batch red without the top's second run` : `${line}; the batch goes by its shorter stacks`);
    return { split: { top: topRed, reds, probes: [...probes], runner } };
  };
  /** The probes' branches on origin now. */
  const probeBranches = new Set<string>();
  try {
    for (;;) {
      let state: { status: string; conclusion: string | null };
      try {
        const asked = await ask(a.tip, branch, again, decided, () => longer());
        if (!asked) return await noVerdict(`the CI pool (${runner}) did not answer on ${short(a.tip)} within ${minutes} min`);
        state = asked;
      } catch (err) { return refuse(`could not ask the CI pool about ${short(a.tip)} (${message(err)})`); }
      again = true;
      if (state.conclusion === "success") {
        if (reds) {
          const note = `CI (${runner}) failed on ${short(a.tip)} and passed when run again, so it landed; a test that does both is flaky (QUARANTINE.md): ${redTests}`;
          a.log(note);
          comment(note, "progress");
        }
        a.log(`CI (${runner}) passed ${short(a.tip)}`);
        return null;
      }
      if (state.conclusion === "failure") {
        const r = topRed = await show().catch((): Show => ({}));
        reds++;
        if (reds < maxReds && provenRed(r)) {
          reds = maxReds;
          a.log(`CI (${runner}) failed on ${short(a.tip)}, and again when its job ran the failed tests once more (${failingTests(r)})`);
          // The top needs no rerun, so its longer stacks go beside the holder's own at once.
          if (a.prefixes?.length) { await startProbes(a.prefixes); longer(); }
        }
        if (reds >= 2 && probing) {
          a.log(`CI (${runner}) failed twice on the batch's top ${short(a.tip)}; its shorter stacks say which landing made it red`);
          await probing;
          return { split: { top: r, reds, probes: [...probes], runner } };
        }
        if (reds >= maxReds) {
          const brief = redBrief(r, a, runner, maxReds === 1 ? `CI (${runner}) failed on this change merged onto main (${short(a.tip)}).` : undefined);
          comment(brief, "blocker");
          return { code: 7, line: brief };
        }
        redTests = failingTests(r);
        a.log(`CI (${runner}) failed on ${short(a.tip)} (${redTests}); running it once more${a.prefixes?.length ? `, and on ${a.prefixes.map((_, i) => `the first ${i + 1}`).join(", ")} of the batch beside it, to find which landing made it red if it is` : ""}`);
        // The pool serves the holder's runs in the order asked: its own tip, the rerun, then the longer stacks. The split
        // goes ahead of the flake check because 43 of the 46 red landing runs of 2026-12-21 and 22 were a change's own.
        if (a.prefixes?.length) await startProbes(a.prefixes);
        continue;
      }
      if (++unjudged >= UNJUDGED_ASKS) return await noVerdict(`the CI pool (${runner}) ended ${unjudged} runs of ${short(a.tip)} without a verdict (last: ${state.conclusion ?? "none"})`);
      a.log(`CI (${runner}) ended ${short(a.tip)}'s run ${state.conclusion ?? "without a conclusion"}, which says nothing about the change; asking again`);
    }
  } finally {
    git(...GIT_PUSH, "--no-verify", "origin", "--delete", branch);
    // Probes still waiting (the rerun passed, or gave no verdict) are nobody's now: with its branch gone, one no host
    // has started yet ends at once on the host that takes it. Each stops at its next poll.
    probesOver = true;
    if (probeBranches.size) git(...GIT_PUSH, "--no-verify", "origin", "--delete", ...probeBranches);
    probeBranches.clear();
  }

  /** CI on the batch's first `n` landings (`sha`), on a branch of its own, inside the same budget: a commit CI passed
   *  already (the holder's own tip, marked or not) counts as passed, and a run with no verdict is asked again, as the
   *  top's is, UNJUDGED_ASKS times at most. A red one that shares no failure with the top's runs once more. `asked`: told once the pool has the request. */
  async function probe(sha: string, n: number, asked?: () => void): Promise<Probe> {
    const to = `land-probe/${a.runId}/${n}`;
    // Red once, a second run that gives no verdict leaves it red.
    let red: Probe | null = null;
    const unjudged = (why: string, r: Show = {}): Probe => red ?? { sha, branch: to, state: "unjudged", show: r, why };
    try {
      const before = await a.post("/cli/ci/show", { repository, sha });
      const unmarked = n === 1 && a.unmarked ? await a.post("/cli/ci/show", { repository, sha: a.unmarked }) : {};
      if (passed(before, gate.name ?? null) || passed(unmarked, gate.name ?? null)) return { sha, branch: to, state: "passed", show: before };
      if (probesOver) return unjudged("the batch was judged without it");
      const pushFailed = push(sha, to);
      if (pushFailed) return unjudged(pushFailed);
      probeBranches.add(to);
      // A verdict already there (an earlier attempt's red or infra on the same stack) is asked again, never reused.
      let again = landingRequest(before)?.status === "completed";
      for (let asks = 1; ; asks++, again = true) {
        if (probesOver) return unjudged("the batch was judged without it");
        const state = await ask(sha, to, again, () => probesOver, asked);
        if (!state) return unjudged(`the CI pool (${runner}) did not answer within ${minutes} min`);
        if (state.conclusion === "success") return { sha, branch: to, state: "passed", show: {} };
        const r = await a.post("/cli/ci/show", { repository, sha });
        if (state.conclusion === "failure") {
          // Red on nothing the batch's top failed is most likely a flaky test, and it hides which landing broke the
          // batch: on 2026-12-30 two such stacks of seven landed nothing. Only its own second run can say it passes.
          const rerun = !red && failingJobs(topRed).length > 0 && !shareFailure(r, topRed);
          red = { sha, branch: to, state: "failed", show: r };
          if (!rerun) return red;
          a.log(`CI (${runner}) failed the first ${n} on tests the whole batch did not fail (${failingTests(r)}); running them once more`);
          continue;
        }
        if (asks >= UNJUDGED_ASKS) return unjudged(`the CI pool (${runner}) ended ${asks} runs without a verdict (last: ${state.conclusion ?? "none"})`, r);
        a.log(`CI (${runner}) ended the first ${n}'s run ${state.conclusion ?? "without a conclusion"}, which says nothing about them; asking again`);
      }
    } catch (err) {
      return unjudged(`could not ask the CI pool (${message(err)})`);
    } finally {
      if (probeBranches.delete(to)) git(...GIT_PUSH, "--no-verify", "origin", "--delete", to);
    }
  }
}
