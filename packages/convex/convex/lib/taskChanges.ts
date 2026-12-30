// When a task is done by its changes (docs/architecture/changes.md CH8, rule 19). A task may have several, so one landing,
// one approve or one finished run never closes it alone.
import { deployStopOf } from "@codecast/shared/contracts/deployStop";
import { isTerminalTaskStatus } from "@codecast/shared/tasks";
import type { Doc, Id } from "../_generated/dataModel";
import { holdingDecisionFor, moveTaskStatus } from "../tasks";
import { liveRunsOfTask } from "./changeTasks";
import type { CodeChange } from "./codeChangeRead";
import { shipCovers } from "./shipCover";
import { REVIEWED, reviewsOnce, runWorkflowOf } from "./runGraph";
import { personVerdict, cardsOfChange, isShipAnswer, shipCards } from "./taskVerdicts";
import { changeStands, ownChangesOfTask } from "./unlandedChange";

type Ctx = { db: any; runMutation?: any; scheduler?: any };
type Task = Doc<"tasks">;
type Run = Doc<"workflow_runs">;

/** The verdicts of a run that let its change land. */
const PASSED: ReadonlySet<string> = new Set(["ship", "approve"]);
/** Its reviewer asked for changes, and its own Land then landed the fix in a flow that reviews once. */
const landedFixed = async (ctx: Ctx, run: Run): Promise<boolean> =>
  !!run.merge && !run.merge.outside && REVIEWED.has(run.review_verdict!.verdict) && run.review_verdict!.at <= run.merge.at && reviewsOnce(await runWorkflowOf(ctx, run), run.current_node_id);

/** When the task last made a status move of this kind, or 0. */
async function lastMoved(ctx: Ctx, task: Task, is: (move: Doc<"task_history">) => boolean): Promise<number> {
  const moves: AsyncIterable<Doc<"task_history">> = ctx.db.query("task_history").withIndex("by_task_field", (q: any) => q.eq("task_id", task._id).eq("field", "status")).order("desc");
  for await (const m of moves) if (is(m)) return m.created_at;
  return 0;
}

/** A person's Ship that covers what landed: the change's newest answer, when the run that landed it did so on that person's word or the Ship covers the landed commit or the branch head it brought. */
async function shippedByPerson(ctx: Ctx, change: CodeChange, run: Run | undefined): Promise<boolean> {
  if (!run) return false;
  const card = shipCards(await cardsOfChange(ctx, run, ["answered", "dismissed"])).find((d) => personVerdict(run, d));
  if (!card || !isShipAnswer(card)) return false;
  // Land's own last question found it covered, before the rebase that gave the commit its landed sha.
  if (run.merge?.authorized) return true;
  for (const head of [change.landed_sha, change.head_sha]) if (head && (await shipCovers(ctx, run, card, false, head))) return true;
  return false;
}

/** What a landed change's runs say of it: "failed" when the run that landed it stopped before its end, so its deploy is still owed (one that stopped before someone else merged for it owes none); "good" when the newest review of its runs passed it or a person's Ship covers it; else "unseen". */
async function landedAs(ctx: Ctx, change: CodeChange): Promise<"failed" | "good" | "unseen"> {
  const runs: Run[] = await ctx.db.query("workflow_runs").withIndex("by_change", (q: any) => q.eq("change_id", change._id)).order("desc").take(20);
  const lander = runs.find((r) => r.merge || (!!r.landing && r.landing.sha === change.landed_sha));
  if (lander?.status === "failed" && !(lander.merge?.outside && !deployStopOf(lander))) return "failed";
  const newest = runs.filter((r) => r.review_verdict).sort((a, b) => b.review_verdict!.at - a.review_verdict!.at)[0];
  return (newest && (PASSED.has(newest.review_verdict!.verdict) || (newest === lander && (await landedFixed(ctx, newest))))) || (await shippedByPerson(ctx, change, lander ?? runs[0])) ? "good" : "unseen";
}

/** What a run that stopped left on a task its landed change then finishes. */
const unblocked = (task: Task) => (task.execution_status === "blocked" ? { extra: { execution_status: undefined, execution_concerns: undefined } } : {});

/**
 * The one place a task closes by its changes (rule 19). Nothing may hold it: a live run, an open change or another open
 * pull request of its own (changeStands), or a question a person has not answered. It closes when what landed since it
 * was last reopened is still there and was reviewed, shipped by a person, or approved on the task. With only that missing
 * it goes to review, once: a person who moves it on from there has the last word. Says whether it moved.
 */
export async function settleTask(ctx: Ctx, taskId: Id<"tasks">, now = Date.now()): Promise<boolean> {
  const task: Task | null = await ctx.db.get(taskId);
  if (!task || task.carrier_of || isTerminalTaskStatus(task.status)) return false;
  const changes = await ownChangesOfTask(ctx, task);
  if (!changes.length || (await liveRunsOfTask(ctx, task._id)).length || (await changeStands(ctx, task)) !== "landed") return false;
  const reopened = await lastMoved(ctx, task, (m) => isTerminalTaskStatus(m.old_value) && !isTerminalTaskStatus(m.new_value));
  const landed = changes.filter((c) => c.landed_at && c.landed_at > reopened && !c.reverted_at);
  if (!landed.length) return false;
  const as = await Promise.all(landed.map((c) => landedAs(ctx, c)));
  if (as.includes("failed")) return false;
  const approved = task.review_verdict?.verdict === "approve" && task.review_verdict.at > reopened;
  const next = approved || !as.includes("unseen") ? "done" : "in_review";
  if (next === "in_review") {
    const since = Math.max(...landed.map((c) => c.landed_at!));
    // Only what someone did counts: a run that starts takes its task out of review too, by the system.
    if (task.status === next || (await lastMoved(ctx, task, (m) => m.old_value === "in_review" && m.actor_type !== "system")) > since) return false;
  }
  if (await holdingDecisionFor(ctx, task, next)) return false;
  return moveTaskStatus(ctx, task, next, { actorUserId: task.user_id, now, ...unblocked(task) });
}

/** The tasks that exist only because a run of this change needed one: they end with it, whatever their own verdict says. */
async function settleCarriers(ctx: Ctx, change: CodeChange, now: number): Promise<void> {
  if (!change.landed_at && !change.closed_at) return;
  const carriers: Task[] = await ctx.db.query("tasks").withIndex("by_carrier_of", (q: any) => q.eq("carrier_of", change._id)).collect();
  for (const task of carriers) {
    if (isTerminalTaskStatus(task.status) || (await liveRunsOfTask(ctx, task._id)).length) continue;
    await moveTaskStatus(ctx, task, change.landed_at ? "done" : "dropped", { actorUserId: task.user_id, now });
  }
}

/** Run after every landing, Drop, pull request end and run end of a change, and each day: its carriers and its task follow it. Says whether its task moved. */
export async function settleTaskOfChange(ctx: Ctx, changeId: Id<"code_changes">, now = Date.now()): Promise<boolean> {
  const change: CodeChange | null = await ctx.db.get(changeId);
  if (!change) return false;
  await settleCarriers(ctx, change, now);
  return !!change.task_id && settleTask(ctx, change.task_id, now);
}

/** What a run's end, or a merge someone made for it, may finish: its change's task, and its own when the change has left that one, which the run held open until now. Says whether the task it speaks for moved. */
export async function settleWorkOf(ctx: Ctx, run: Pick<Run, "change_id" | "task_id">, now = Date.now()): Promise<boolean> {
  const change: CodeChange | null = run.change_id ? await ctx.db.get(run.change_id) : null;
  const moved = !!run.change_id && (await settleTaskOfChange(ctx, run.change_id, now));
  if (!run.task_id || String(run.task_id) === String(change?.task_id)) return moved;
  const own = await settleTask(ctx, run.task_id, now);
  return run.change_id ? moved : own;
}
