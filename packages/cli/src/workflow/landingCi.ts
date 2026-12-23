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
// blocker. infra, refused and not_triggered say nothing about the change, so the pool is asked again (a split's probes
// as its top is), and never send the session a brief. The wait has a budget of its own: the stall detector reads the gap
// between steps as idle, so a wait that never ended would hold the lease while every landing behind it waited. A pool
// that gives no verdict within its asks or the budget is exit 4: nothing lands, the lease goes to the next in line and
// the run keeps its place (landSplit.ts poolHold), since a broken host says nothing about the change.
import type { Exec } from "../lineMerge.js";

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
  /** A batch's shorter stacks, the holder's own tip first: at the top's first red, CI runs on each (probes) beside the
   *  top's rerun to find the first red one. Red twice on the top, the station gets them (`split`) in place of a brief,
   *  blaming by them (landSplit.ts); a rerun that passes lands the whole batch and drops them. */
  prefixes?: string[];
  onto: string;
  /** The tree the tip is checked out in, which pushes the landing branch. */
  at: string;
  post: (path: string, body: Record<string, unknown>) => Promise<any>;
  exec: Exec;
  log: (line: string) => void;
  /** The task a red verdict is a blocker on. */
  taskId?: string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  budgetMs?: number;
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
/** null: the tip may land (CI passed it, or the repository's gate is off). `split`: a batch red twice on its top, with
 *  its probes. Otherwise the station's exit and line: 4 when the pool gave no verdict. */
export type LandingCiResult = null | { code: 2 | 4 | 7; line: string } | { split: { top: Show; probes: Probe[]; runner: string } };

/** The whole wait, every run of the tip included: inside ship.cast's Land timeout with the lease's line and a deploy. */
export const LANDING_CI_MS = 25 * 60_000;
const POLL_MS = 15_000;
/** How often the pool may end a run of one stack without a verdict (infra, refused, not_triggered) before Land stops asking. */
const UNJUDGED_ASKS = 3;

const short = (sha: string) => sha.slice(0, 10);
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const sleeping = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export type Show = { requests?: any[]; runs?: any[] };
const landingRequest = (r: Show) => (r.requests ?? []).find((q) => q.run_kind === "landing" && (q.lane ?? "linux") === "linux");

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

/** Each failing test, as `job: file test`; a job that names none counts as itself. */
export const failureLabels = (jobs: any[]): string[] => jobs.flatMap((j: any) => (j.failing?.length ? j.failing.map((f: any) => `${j.name}: ${f.file ?? "?"} ${f.test ?? ""}`.trim()) : [j.name]));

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
  const comment = (text: string, kind: string) => { if (a.taskId) a.exec("cast", ["task", "comment", a.taskId, text, "-t", kind], a.at); };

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

  const branch = `land/${a.runId}`;
  const push = (sha: string, to: string) => {
    const pushed = git("push", "--no-verify", "--force", "origin", `${sha}:refs/heads/${to}`);
    return pushed.status === 0 ? null : `could not push ${short(sha)} to ${to} for CI (${(pushed.stderr || pushed.stdout).trim().split("\n").pop()})`;
  };
  const pushFailed = push(a.tip, branch);
  if (pushFailed) return refuse(pushFailed);
  const minutes = Math.round((a.budgetMs ?? LANDING_CI_MS) / 60_000);
  const until = now() + (a.budgetMs ?? LANDING_CI_MS);
  /** One landing run of `sha` on `to`, waited for until the budget ends or `dropped` says nobody needs it: its state
   *  then, or null. */
  const ask = async (sha: string, to: string, again: boolean, dropped = () => false): Promise<{ status: string; conclusion: string | null } | null> => {
    let state = await a.post("/cli/ci/request", { repository, sha, landing: to, run_id: a.runId, ...(again ? { again: true } : {}) });
    a.log(`CI (${runner}) on ${short(sha)} as ${to}: ${state.status}`);
    while (state.status !== "completed") {
      if (now() >= until || dropped()) return null;
      await sleep(POLL_MS);
      if (dropped()) return null;
      state = landingRequest(await a.post("/cli/ci/show", { repository, sha })) ?? state;
    }
    return state;
  };
  let reds = 0, unjudged = 0, again = false, redTests = "";
  // A batch's probes, asked for at its top's first red, beside the rerun: on 2026-12-22 they waited for the rerun to end
  // and the split of a red batch held the line 18 minutes. `probesOver`: the top was judged without them.
  let probing: Promise<Probe[]> | null = null, probesOver = false;
  /** The probes' branches on origin now. */
  const probeBranches = new Set<string>();
  try {
    for (;;) {
      let state: { status: string; conclusion: string | null };
      try {
        const asked = await ask(a.tip, branch, again);
        if (!asked) return hold(`the CI pool (${runner}) did not answer on ${short(a.tip)} within ${minutes} min`);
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
        const r = await show().catch((): Show => ({}));
        if (++reds >= 2 && probing) {
          a.log(`CI (${runner}) failed twice on the batch's top ${short(a.tip)}; its shorter stacks say which landing made it red`);
          return { split: { top: r, probes: await probing, runner } };
        }
        if (reds >= 2) {
          const brief = redBrief(r, a, runner);
          comment(brief, "blocker");
          return { code: 7, line: brief };
        }
        redTests = failingTests(r);
        a.log(`CI (${runner}) failed on ${short(a.tip)} (${redTests}); running it once more${a.prefixes?.length ? `, and on ${a.prefixes.map((_, i) => `the first ${i + 1}`).join(", ")} of the batch beside it, to find which landing made it red if it is` : ""}`);
        // The rerun is asked for first (a probe reads the pool before it asks), so a pool short of hosts serves it first.
        if (a.prefixes?.length) probing = Promise.all(a.prefixes.map((sha, i) => probe(sha, i + 1)));
        continue;
      }
      if (++unjudged >= UNJUDGED_ASKS) return hold(`the CI pool (${runner}) ended ${unjudged} runs of ${short(a.tip)} without a verdict (last: ${state.conclusion ?? "none"})`);
      a.log(`CI (${runner}) ended ${short(a.tip)}'s run ${state.conclusion ?? "without a conclusion"}, which says nothing about the change; asking again`);
    }
  } finally {
    git("push", "--no-verify", "origin", "--delete", branch);
    // Probes still waiting (the rerun passed, or gave no verdict) are nobody's now: with its branch gone, one no host
    // has started yet ends at once on the host that takes it. Each stops at its next poll.
    probesOver = true;
    if (probeBranches.size) git("push", "--no-verify", "origin", "--delete", ...probeBranches);
    probeBranches.clear();
  }

  /** CI on the batch's first `n` landings (`sha`), on a branch of its own, inside the same budget: a commit CI passed
   *  already (the holder's own tip, marked or not) counts as passed, and a run with no verdict is asked again, as the
   *  top's is, UNJUDGED_ASKS times at most. */
  async function probe(sha: string, n: number): Promise<Probe> {
    const to = `land-probe/${a.runId}/${n}`;
    const unjudged = (why: string, r: Show = {}): Probe => ({ sha, branch: to, state: "unjudged", show: r, why });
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
        const state = await ask(sha, to, again, () => probesOver);
        if (!state) return unjudged(`the CI pool (${runner}) did not answer within ${minutes} min`);
        const r = await a.post("/cli/ci/show", { repository, sha });
        if (state.conclusion === "success") return { sha, branch: to, state: "passed", show: r };
        if (state.conclusion === "failure") return { sha, branch: to, state: "failed", show: r };
        if (asks >= UNJUDGED_ASKS) return unjudged(`the CI pool (${runner}) ended ${asks} runs without a verdict (last: ${state.conclusion ?? "none"})`, r);
        a.log(`CI (${runner}) ended the first ${n}'s run ${state.conclusion ?? "without a conclusion"}, which says nothing about them; asking again`);
      }
    } catch (err) {
      return unjudged(`could not ask the CI pool (${message(err)})`);
    } finally {
      if (probeBranches.delete(to)) git("push", "--no-verify", "origin", "--delete", to);
    }
  }
}
