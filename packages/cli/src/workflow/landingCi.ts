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
// blocker. infra, refused and not_triggered say nothing about the change, so the pool is asked again, and never send the
// session a brief. The wait has a budget of its own: the stall detector reads the gap between steps as idle, so a wait
// that never ended would hold the lease while every landing behind it waited. Past it nothing lands, the lease goes to
// the next in line, and the line says the pool did not answer.
import type { Exec } from "../lineMerge.js";

export type LandingCiArgs = {
  repository: string | null | undefined;
  runId: string;
  /** The rebased commit about to land, and the default branch's tip it sits on. */
  tip: string;
  /** The tip before Land put its run's trailer on it (landBatch.ts): the same tree on the same parent, so CI's pass
   *  of it is a pass of the tip. */
  unmarked?: string;
  /** The gate as the batch read it (landBatch.ts batchMates): a batch stacked because the gate was on is judged by
   *  that answer, never landed untested because a second read said off. */
  gate?: { on: boolean; name: string | null };
  /** The landings stacked with this one (landBatch.ts), named in the brief: until a red batch is split, its red may be
   *  another landing's. */
  batch?: string;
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

/** null: the tip may land (CI passed it, or the repository's gate is off). Otherwise the station's exit and line. */
export type LandingCiResult = null | { code: 2 | 7; line: string };

/** The whole wait, every run of the tip included: inside ship.cast's Land timeout with the lease's line and a deploy. */
export const LANDING_CI_MS = 25 * 60_000;
const POLL_MS = 15_000;
/** How often the pool may end without a verdict (infra, refused, not_triggered) before Land stops asking. */
const UNJUDGED_ASKS = 3;

const short = (sha: string) => sha.slice(0, 10);
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const sleeping = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type Show = { requests?: any[]; runs?: any[] };
const landingRequest = (r: Show) => (r.requests ?? []).find((q) => q.run_kind === "landing" && (q.lane ?? "linux") === "linux");

/** CI already passed the tip: a landing run, or the default branch's own run of the same sha. */
export function passed(r: Show, runner: string | null): boolean {
  if ((r.requests ?? []).some((q) => q.status === "completed" && q.conclusion === "success" && (q.lane ?? "linux") === "linux")) return true;
  return (r.runs ?? []).some((x) => x.kind === "runner" && (!runner || x.name === runner) && x.status === "completed" && x.conclusion === "success");
}

/** What the pool found on the tip's last landing run, as the session's brief. */
export function redBrief(r: Show, a: Pick<LandingCiArgs, "tip" | "onto" | "batch">, runner: string): string {
  const run = (r.runs ?? []).filter((x) => x.kind === "runner" && x.run_kind === "landing").sort((x, y) => y.started_at - x.started_at)[0];
  const failing = (run?.jobs ?? []).filter((j: any) => j.conclusion === "failure");
  const lines = a.batch
    ? [`CI (${runner}) failed twice on a batch of landings stacked onto main at ${short(a.onto)} (${short(a.tip)}), so nothing landed: ${a.batch}. The red may be another landing's in the batch, not this change's.`, ""]
    : [`CI (${runner}) failed twice on this change rebased onto main at ${short(a.onto)} (${short(a.tip)}), so nothing landed.`, ""];
  for (const j of failing) {
    lines.push(`${j.name}${j.counts === false ? " (does not count)" : ""}`);
    for (const f of (j.failing ?? []).slice(0, 10)) lines.push(`  ${f.file ?? "?"}${f.line ? `:${f.line}` : ""}  ${f.test ?? ""}${f.assertion ? `: ${f.assertion}` : ""}`);
  }
  if (!failing.length) lines.push("The verdict names no failing job.");
  lines.push("", `A job's log: \`cast ci log ${a.tip} <job>\`. The whole verdict: \`cast ci show ${a.tip}\`.`);
  return lines.join("\n");
}

/** The failing tests of the tip's last landing run, one line, for the note on a run that passed the second time. */
const failingTests = (r: Show) => {
  const run = (r.runs ?? []).filter((x) => x.kind === "runner" && x.run_kind === "landing").sort((x, y) => y.started_at - x.started_at)[0];
  const tests = (run?.jobs ?? []).filter((j: any) => j.conclusion === "failure").flatMap((j: any) => (j.failing?.length ? j.failing.map((f: any) => `${j.name}: ${f.file ?? "?"} ${f.test ?? ""}`.trim()) : [j.name]));
  return tests.slice(0, 5).join("; ") || "no failing test named";
};

export async function landingCi(a: LandingCiArgs): Promise<LandingCiResult> {
  if (!a.repository) return null;
  const repository = a.repository;
  const git = (...args: string[]) => a.exec("git", args, a.at);
  const sleep = a.sleep ?? sleeping;
  const now = a.now ?? Date.now;
  const refuse = (line: string): LandingCiResult => ({ code: 2, line: `${line}; nothing landed` });
  const comment = (text: string, kind: string) => { if (a.taskId) a.exec("cast", ["task", "comment", a.taskId, text, "-t", kind], a.at); };

  let gate: any = a.gate;
  if (!gate) try { gate = await a.post("/cli/ci/gate", { repository }); } catch (err) {
    // A backend from before the gate has none to switch on.
    if (/has no \/cli\/ci\/gate route/.test(message(err))) return null;
    return refuse(`could not read whether ${repository} lands only on green CI (${message(err)})`);
  }
  if (gate?.on !== true) return null;
  const runner: string = gate.name ?? "the CI pool";
  const show = async (): Promise<Show> => a.post("/cli/ci/show", { repository, sha: a.tip });

  try {
    if (passed(await show(), gate.name ?? null)) { a.log(`CI (${runner}) already passed ${short(a.tip)}`); return null; }
    if (a.unmarked && passed(await a.post("/cli/ci/show", { repository, sha: a.unmarked }), gate.name ?? null)) {
      a.log(`CI (${runner}) already passed ${short(a.unmarked)}, which ${short(a.tip)} is with its run's trailer`);
      return null;
    }
  } catch (err) { return refuse(`could not read CI on ${short(a.tip)} (${message(err)})`); }

  const branch = `land/${a.runId}`;
  const pushed = git("push", "--no-verify", "--force", "origin", `${a.tip}:refs/heads/${branch}`);
  if (pushed.status !== 0) return refuse(`could not push ${short(a.tip)} to ${branch} for CI (${(pushed.stderr || pushed.stdout).trim().split("\n").pop()})`);
  const until = now() + (a.budgetMs ?? LANDING_CI_MS);
  let reds = 0, unjudged = 0, again = false, redTests = "";
  try {
    for (;;) {
      let state: { status: string; conclusion: string | null };
      try {
        state = await a.post("/cli/ci/request", { repository, sha: a.tip, landing: branch, ...(again ? { again: true } : {}) });
        a.log(`CI (${runner}) on ${short(a.tip)} as ${branch}: ${state.status}`);
        while (state.status !== "completed") {
          if (now() >= until) return refuse(`the CI pool (${runner}) did not answer on ${short(a.tip)} within ${Math.round((a.budgetMs ?? LANDING_CI_MS) / 60_000)} min, so the lease goes to the next landing`);
          await sleep(POLL_MS);
          state = landingRequest(await show()) ?? state;
        }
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
        if (++reds >= 2) {
          const brief = redBrief(r, a, runner);
          comment(brief, "blocker");
          return { code: 7, line: brief };
        }
        redTests = failingTests(r);
        a.log(`CI (${runner}) failed on ${short(a.tip)} (${redTests}); running it once more`);
        continue;
      }
      if (++unjudged >= UNJUDGED_ASKS) return refuse(`the CI pool (${runner}) ended ${unjudged} runs of ${short(a.tip)} without a verdict (last: ${state.conclusion ?? "none"})`);
      a.log(`CI (${runner}) ended ${short(a.tip)}'s run ${state.conclusion ?? "without a conclusion"}, which says nothing about the change; asking again`);
    }
  } finally {
    git("push", "--no-verify", "origin", "--delete", branch);
  }
}
