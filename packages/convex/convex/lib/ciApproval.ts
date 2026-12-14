// A person's approval of a change that edits CI (flows.md FL4). CI cannot vouch for a change to CI itself, so the change
// flow asks a person; once a person answered Ship on such a card of a task, the approval holds for the task's later
// rounds and runs (review fixes, CI fixes, conflict resolutions, rebases) until the change it was given on merges.
// Everything here reads the server's own record: the CI station's verdict (`ci_verdict.ci_files`) and the stamp a
// person's answer put on the card the run was paused on (`session_decisions.ci_edit`), never a file in the run's directory.
import type { Id } from "../_generated/dataModel";
import { byPerson, cardRef, isShipAnswer, taskShipCards, verdictAt, verdictLabel } from "./taskVerdicts";

/** The CI edit a card was answered on: the head CI judged and the CI files it edits (absent when the CI station could not read them). */
export type CiEditStamp = { head_sha: string; files?: string[] };

/**
 * What an answer stamps on the card its run is paused on (sessionDecisions settleGateRun) when the run's CI verdict in
 * this attempt says the change edits CI, or null: the card is then a CI-edit card, and its Ship approves exactly these
 * CI files. The run is paused at the card from the ask to the answer, so the verdict is the one it was asked on.
 */
export function ciEditStamp(run: any): CiEditStamp | null {
  const verdict = run.ci_verdict;
  if (!verdict?.ci_changed || verdict.attempt !== (run.visits_reset_at ?? run.created_at)) return null;
  return { head_sha: verdict.head_sha, ...(Array.isArray(verdict.ci_files) ? { files: verdict.ci_files } : {}) };
}

/**
 * Whether a person's approval of a CI edit holds for the run's change as CI judged it in this attempt. `card` names the
 * approval read (absent when no person ever approved a CI edit of the task), `head_sha` the head it was asked on, and
 * `grown` the CI files the change edits now that it did not then. `why` says it in words a card can carry.
 */
export type CiApproval = { held: boolean; why: string; card?: string; head_sha?: string; grown?: string[] };

/**
 * The newest Ship a person gave on a CI-edit card of the run's task, from any run or attempt, holds unless:
 * a person gave any other verdict on one of the task's approval cards after it (Revise, Drop, a dismissal); a run of the
 * task merged a change after it (a task carries several changes, and each needs its own approval); or the change now
 * edits a CI file the approved change did not. Editing the same CI files more is not a new question. Anything it cannot
 * read (the CI files this head edits, the files the approval covered) does not hold.
 */
export async function heldCiApproval(ctx: any, run: any): Promise<CiApproval> {
  const attempt = run.visits_reset_at ?? run.created_at;
  const verdict = run.ci_verdict?.attempt === attempt ? run.ci_verdict : null;
  if (!Array.isArray(verdict?.ci_files)) return { held: false, why: "The server holds no list of the CI files this change edits, so no earlier approval can stand for it." };
  if (!run.task_id) return { held: false, why: "The run has no task, so no earlier approval can stand for it." };
  const verdicts = (await taskShipCards(ctx, run.task_id as Id<"tasks">, ["answered", "dismissed"])).filter((d) => d.workflow_run_id && byPerson(d));
  const at = verdicts.findIndex((d) => isShipAnswer(d) && d.ci_edit);
  if (at < 0) return { held: false, why: "No person has let a CI edit of this task merge." };
  const approval = verdicts[at];
  const ref = cardRef(approval);
  const base = { card: ref, head_sha: approval.ci_edit.head_sha as string };
  const no = (why: string, grown?: string[]) => ({ held: false, why: `The approval at ${ref} does not hold: ${why}.`, ...base, ...(grown ? { grown } : {}) });
  const after = verdicts.slice(0, at).find((d) => !isShipAnswer(d));
  if (after) return no(after.status === "dismissed" ? `a person dismissed ${cardRef(after)} after it` : `a person answered ${verdictLabel(after)} on ${cardRef(after)} after it`);
  const runs: any[] = await ctx.db.query("workflow_runs").withIndex("by_task", (q: any) => q.eq("task_id", run.task_id)).collect();
  if (runs.some((r) => mergedAfter(r, verdictAt(approval)))) return no("a change of this task merged since, and an approval covers only the change it was given on");
  const approved: unknown = approval.ci_edit.files;
  if (!Array.isArray(approved)) return no("which CI files it approved could not be read");
  const grown = (verdict.ci_files as string[]).filter((f) => !approved.includes(f)).sort();
  if (grown.length) return no(`the change now edits ${grown.join(", ")}, which the change it approved did not`, grown);
  return { held: true, why: `A person let this task's edit to CI merge at ${ref}, and the change edits no CI file it did not then.`, ...base };
}

/** A run merged its change after `at`: the server recorded its merge, or a station that ends in a merge completed. */
function mergedAfter(run: any, at: number): boolean {
  if ((run.merge?.at ?? 0) > at) return true;
  return (run.node_statuses ?? []).some((n: any) => n.status === "completed" && (n.completed_at ?? 0) > at
    && (n.node_id === "landed" || /__(landed|shipped)$/.test(String(n.node_id))));
}
