// What a run reads and says about the change it carries (docs/architecture/changes.md CH10, CH11): the variables its
// prompts, scripts and edges read, the verdict its reviewer filed on the run, and where its notes go. A run with a task
// and no change reads and writes the task alone, as it always has.
import type { CodeChangeDetail, CodeChangeRun } from "@codecast/shared/contracts/codeChange";
import { capForeignText, escapeForeignControlChars, FOREIGN_TEXT_CAPS, inlineForeignText } from "@codecast/shared/contracts";
import { spawnSync } from "../proc.js";
import { contextVar } from "./commandStation.js";
import { freshVerdict } from "./queuedStop.js";
import { splitReviewNote } from "./reviewNote.js";

export type RunCall = (route: string, body: Record<string, any>) => Promise<any>;
/** The run's own identity: its row, its change and its task. */
export type RunIdentity = { runId?: string; changeId?: string; taskId?: string };

/** A reviewer's three answers as `cast flow review-verdict` files them, and as the flows' edges read them. */
const VERDICT_ON_TASK: Record<string, string> = { ship: "approve", rejected: "reject", changes: "changes" };
/** The id a run goes by in words and in commands that take either: its change, else its task. */
export const runRefOf = (run: RunIdentity): string | undefined => run.changeId || run.taskId || undefined;
type HeldVerdict = { verdict: string; at: number; note?: string; by_conversation_id?: string };

/** A run's verdict on its change, in the shape a task holds one. */
export function heldVerdictOf(detail: Pick<CodeChangeDetail, "runs" | "notes">, runId: string | undefined): HeldVerdict | null {
  const run = detail.runs.find((r): r is CodeChangeRun => !("private" in r) && r._id === runId);
  const v = run?.review_verdict;
  if (!v) return null;
  const note = v.note_id ? detail.notes.find((n) => n._id === v.note_id)?.text : undefined;
  return { verdict: VERDICT_ON_TASK[v.verdict] ?? v.verdict, at: v.at, ...(note ? { note } : {}) };
}

/** The run's review verdict now, `{ review_verdict }`: its own when it has a change, else its task's. Null when it cannot be read. */
export async function readVerdict(call: RunCall, run: RunIdentity): Promise<{ review_verdict: HeldVerdict | null } | null> {
  if (!run.changeId) return run.taskId ? call("/cli/work/get", { short_id: run.taskId, standing: true }) : null;
  const detail = await call("/cli/code-changes/get", { change: run.changeId });
  return detail ? { review_verdict: heldVerdictOf(detail, run.runId) } : null;
}

/**
 * The review's variables. The question and document are the decide gate's card, which a person reads whole, so they
 * split from the uncapped note; agents see review_body fenced. A note with no words still asks something the person
 * can place.
 */
export function reviewVars(holder: { review_verdict?: HeldVerdict | null }, title: string, freshSince: number): Record<string, string> {
  const note = holder.review_verdict?.note ? escapeForeignControlChars(String(holder.review_verdict.note)) : "";
  const card = splitReviewNote(note);
  return {
    review_verdict: freshVerdict(holder, freshSince),
    review_note: capForeignText(note, FOREIGN_TEXT_CAPS.descriptionChars),
    review_question: card.question.replace(/\s+/g, " ") || `Ship "${title}"?`,
    review_body: card.body,
  };
}

/** The commit a reviewer's verdict and a gate's card speak for: the pull request's head this round, else the branch as it stands. */
export function headOf(context: Record<string, string>, cwd: string): string | null {
  const pushed = contextVar(context, "pr.json.head_sha");
  if (pushed) return pushed;
  const branch = context["branch"];
  const r = branch ? spawnSync("git", ["-C", cwd, "rev-parse", "--verify", "--quiet", `${branch}^{commit}`], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }) : null;
  return (r?.status === 0 && r.stdout.trim()) || null;
}

/** Names a run says itself by: `$run_ref` for a command that takes either id, `$work_ref` in prose, `$work_command` to read it, and the line a review ends on. */
export function runRefVars(run: RunIdentity, context: Record<string, string>, cwd: string): Record<string, string> {
  return {
    task_id: run.taskId ?? "",
    change_id: run.changeId ?? "",
    run_ref: runRefOf(run) ?? "",
    work_command: run.taskId ? `cast task context ${run.taskId}` : `cast change show ${run.changeId ?? ""}`,
    work_ref: run.taskId ? `task ${run.taskId}` : run.changeId ? `change ${run.changeId}` : "",
    verdict_verb: run.changeId ? "cast flow review-verdict" : "cast task verdict",
    verdict_command: run.changeId
      ? `cast flow review-verdict --verdict approve|changes|reject --head ${headOf(context, cwd) ?? "<the commit you read>"} --note -`
      : `cast task verdict ${run.taskId ?? ""} approve|changes|reject --note -`,
  };
}

/** The change's fields, and for a run with no task the task fields a prompt names, said by the change. */
export async function loadChangeContext(call: RunCall, run: RunIdentity, context: Record<string, string>, freshSince = 0): Promise<CodeChangeDetail | null> {
  if (!run.changeId) return null;
  const detail: CodeChangeDetail | null = await call("/cli/code-changes/get", { change: run.changeId });
  if (!detail) return null;
  context["change_title"] = inlineForeignText(detail.title);
  context["change_summary"] = capForeignText(escapeForeignControlChars(detail.summary ?? ""), FOREIGN_TEXT_CAPS.descriptionChars);
  if (!run.taskId) {
    Object.assign(context, { task_title: context["change_title"], task_name: "", task_source: `change ${run.changeId}`, task_description: context["change_summary"], acceptance_criteria: "", task_status: "", execution_status: "", handoff: "none", handoff_note: "" });
  }
  Object.assign(context, reviewVars({ review_verdict: heldVerdictOf(detail, run.runId) }, context["task_title"] || context["change_title"], freshSince));
  return detail;
}

/** `from`: the session it is said by. `toOwner`: on the task, for the run's owner alone and not its followers. */
export type RunNote = { kind: "blocker" | "progress" | "review" | "note"; text: string; from?: string; toOwner?: boolean };

/**
 * Say something about the run's work. It goes on the change, and the server copies to a linked task what its followers
 * hear: a note it does not take is said nowhere, since only the server knows who still reads that task. A run with no
 * change writes to its task.
 */
export async function sayOnRun(call: RunCall, run: RunIdentity, note: RunNote): Promise<"change" | "task" | "both" | null> {
  const from = note.from ? { conversation_id: note.from } : {};
  if (run.changeId) {
    const noted = await call("/cli/code-changes/note", { change: run.changeId, kind: note.kind, text: note.text, ...(run.runId ? { run_id: run.runId } : {}), ...from, ...(note.toOwner ? { to_owner: true } : {}) });
    return noted ? (noted.on_task ? "both" : "change") : null;
  }
  if (!run.taskId) return null;
  const comment = { short_id: run.taskId, comment_type: note.kind, text: note.text, ...from };
  // A backend from before `to_owner` refuses the call whole; the note then posts plainly.
  const onTask = (!!note.toOwner && !!note.from && !!(await call("/cli/work/comment", { ...comment, to_owner: true }))) || !!(await call("/cli/work/comment", comment));
  return onTask ? "task" : null;
}
