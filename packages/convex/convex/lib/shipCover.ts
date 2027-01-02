// What a person's Ship covers (docs/architecture/changes.md CH10, rule 12): the commit its card showed, rebases of that
// commit which a run of the change recorded, and for the run that asked, what its own review passed after it.
import type { Doc } from "../_generated/dataModel";
import { reviewersBefore, runWorkflowOf } from "./runGraph";

type Ctx = { db: any };
type Run = Doc<"workflow_runs">;
export type RebaseLink = { from: string; to: string };
/** The commit a Ship covers by itself, the one its card showed or the one its run's review passed, and the recorded rebases from it to the one landing. Land checks each in git before it trusts one. */
export type Shown = { head_sha: string; rebases: RebaseLink[] };

/** The commit a run stands at, as its stations last reported it. */
export function headOfRun(run: Partial<Pick<Run, "landing" | "pr" | "ci_verdict" | "review_verdict" | "station_rebases">>): string | undefined {
  const rebase = run.station_rebases?.at(-1);
  const said = [
    { sha: run.landing?.sha, at: run.landing?.at }, { sha: rebase?.to, at: rebase?.at }, { sha: run.pr?.head_sha, at: run.pr?.at },
    { sha: run.ci_verdict?.head_sha, at: run.ci_verdict?.at }, { sha: run.review_verdict?.head_sha, at: run.review_verdict?.at },
  ].filter((h) => h.sha);
  return said.sort((a, b) => (b.at ?? 0) - (a.at ?? 0))[0]?.sha;
}

/** The recorded rebases that lead from one commit to another, in order, or null when none do. */
export function rebasePath(links: ReadonlyArray<RebaseLink>, from: string, to: string): RebaseLink[] | null {
  const paths = new Map<string, RebaseLink[]>([[from, []]]);
  for (const queue = [from]; queue.length; ) {
    const at = queue.shift()!;
    if (at === to) return paths.get(at)!;
    for (const l of links) if (l.from === at && !paths.has(l.to)) { paths.set(l.to, [...paths.get(at)!, { from: l.from, to: l.to }]); queue.push(l.to); }
  }
  return null;
}

/**
 * Whether a person's Ship on `card` covers the commit a run would land, or null. `own`: this run asked it. Then it
 * covers what the run does next as its flow allows: whatever its reviewer passed, and everything where the run has no
 * reviewer. `shown` is what git must still confirm, null when nothing: a recorded rebase is the runner's word, whichever
 * commit it starts from.
 */
export async function shipCovers(ctx: Ctx, run: Run, card: Pick<Doc<"session_decisions">, "shown_head">, own: boolean, head?: string | null): Promise<{ shown: Shown | null } | null> {
  // An older cast names no commit: it is asked about the one its stations last said.
  const landing = head || headOfRun(run);
  if (own) {
    const review = run.review_verdict;
    if (!landing || !card.shown_head) return { shown: null };
    // A reviewer that has not spoken has passed nothing, wherever the run stands.
    if (!review && !reviewersBefore(await runWorkflowOf(ctx, run), undefined).length) return { shown: null };
    const passed = reviewPassed(run, landing);
    if (passed) return passed;
  }
  return showed(ctx, run, card, landing);
}

/** Whether a run's own reviewer said ship on a commit, or on one its recorded rebases made it from. */
export function reviewPassed(run: Run, landing: string): { shown: Shown | null } | null {
  const review = run.review_verdict;
  const rebases = review?.verdict === "ship" ? rebasePath(run.station_rebases ?? [], review.head_sha, landing) : null;
  if (!review || !rebases) return null;
  return { shown: rebases.length ? { head_sha: review.head_sha, rebases } : null };
}

/** Whether a card showed a commit, or one that a rebase recorded by any run of the change made it from. */
export async function showed(ctx: Ctx, run: Run, card: Pick<Doc<"session_decisions">, "shown_head">, landing: string | undefined): Promise<{ shown: Shown | null } | null> {
  if (!card.shown_head || !landing || !run.change_id) return null;
  if (card.shown_head === landing) return { shown: null };
  const runs: Run[] = await ctx.db.query("workflow_runs").withIndex("by_change", (q: any) => q.eq("change_id", run.change_id)).collect();
  const rebases = rebasePath(runs.flatMap((r) => r.station_rebases ?? []), card.shown_head, landing);
  return rebases && { shown: { head_sha: card.shown_head, rebases } };
}
