// Whether a task carries a change its default branch does not hold yet. A review's approve closes a task with no code,
// but for one with a branch it says the change may land, not that it did: ct-104341 read Done for three weeks with its
// pull request open, and ct-114790 twice in a day after its landing had failed.
import type { Doc, Id } from "../_generated/dataModel";
import { flowRunAttr, sourceTakesSessionChange } from "@codecast/shared/contracts/flowPool";
import { handedUnmerged } from "@codecast/shared/contracts/mergeOff";
import { changeOpen, changesOfTask, type CodeChange } from "./codeChangeRead";
import { extractTaskShortIds, normalizeRepository, prByNumber } from "./gitRefs";
import { eventMadeAt } from "./lateNews";
import { sourceOf, takesChange } from "./runGraph";

type Ctx = { db: any };
type Run = Doc<"workflow_runs">;

const EVENTS_READ = 100;
const RUNS_READ = 5;
/** The events that put new code on a branch or a pull request. */
const CHANGE_EVENTS: ReadonlySet<string> = new Set(["commit", "pr_opened", "pr_reopened", "pr_synchronize"]);

export const recentRunsOf = (ctx: Ctx, task: Doc<"tasks">): Promise<Run[]> =>
  ctx.db.query("workflow_runs").withIndex("by_task", (q: any) => q.eq("task_id", task._id)).order("desc").take(RUNS_READ);

const sameRepo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The tasks whose runs were given this branch: its merge lands them, though neither its name nor its text says so. */
export async function tasksOnBranch(ctx: Ctx, branch: string | null | undefined, repository: string): Promise<Id<"tasks">[]> {
  if (!branch) return [];
  const runs: Run[] = await ctx.db.query("workflow_runs").withIndex("by_branch", (q: any) => q.eq("branch", branch)).order("desc").take(RUNS_READ);
  return runs.flatMap((r) => (r.task_id && r.repository && sameRepo(r.repository, repository) ? [r.task_id] : []));
}

/** A commit or pull request, by what git says of it: the branch it was made on, its sha, a commit's whole message, a pull request's number. */
export type GitWork = { branch?: string | null; sha?: string | null; message?: string | null; repository?: string | null; pr_number?: number | null };

/**
 * The tasks a landing says it carries: a `Task: ct-9` trailer (or `Codecast-Task:`, which agents are told to write), a line of its own in the message's last paragraph, or a
 * `Line task: ct-9` line anywhere, which Union's landing step writes above the trailers, one per task.
 */
function trailerTasks(message: string | null | undefined): string[] {
  const last = (message ?? "").trim().split(/\n\s*\n/).slice(1).pop() ?? "";
  const trailers = last.split("\n").filter((line) => /^(?:Codecast-)?Task:\s*ct-\d+(\s*,\s*ct-\d+)*\s*$/i.test(line));
  return [...trailers, ...((message ?? "").match(/^Line task:[ \t]*ct-\d+[ \t]*\r?$/gim) ?? [])].flatMap(extractTaskShortIds);
}

/**
 * The one rule for whose change git work is: a merge lands a task only when it carries that task's own change. That is
 * a branch named for the task or given to its run, what the task's own run pushed or opened, or a commit whose `Task:`
 * trailer or `Line task:` line names it. A title, body or message that only mentions a task ("Follows ct-9", "Fix the race (ct-9)") says nothing of its change.
 * Every caller goes through it: a push and a merged pull request (lib/taskLanded), an approve and a run's end (changeStands).
 */
export function ownChange(task: Doc<"tasks">, runs: Run[], work: GitWork): boolean {
  const id = task.short_id?.toLowerCase();
  if (!id) return false;
  return extractTaskShortIds(work.branch).includes(id) || trailerTasks(work.message).includes(id)
    || runs.some((r) => (!!work.branch && r.branch === work.branch && (!r.repository || !work.repository || sameRepo(r.repository, work.repository))) || (!!work.sha && r.landing?.sha === work.sha) || (work.pr_number != null && r.pr?.number === work.pr_number && r.pr.repository === work.repository));
}

type Event = Doc<"external_events">;
/** What git last did under the task's name, newest first by when it was made (a late delivery tells of an old push): the events that name it first, and those that name it after another task. */
async function eventsOf(ctx: Ctx, task: Doc<"tasks">): Promise<Event[]> {
  const first: Event[] = await ctx.db.query("external_events").withIndex("by_task_created", (q: any) => q.eq("task_id", task._id)).order("desc").take(EVENTS_READ);
  const links: Doc<"external_event_tasks">[] = await ctx.db.query("external_event_tasks").withIndex("by_task_created", (q: any) => q.eq("task_id", task._id)).order("desc").take(EVENTS_READ);
  const later: Array<Event | null> = await Promise.all(links.map((l) => ctx.db.get(l.event_id)));
  return [...first, ...later.filter((e): e is Event => !!e)].sort((a, b) => eventMadeAt(b) - eventMadeAt(a));
}
// A push to the default branch is a landing (lib/taskLanded), not a change waiting for one.
const newestPush = (task: Doc<"tasks">, runs: Run[], events: Event[], into = task.landed?.branch): Event | undefined =>
  events.find((e) => CHANGE_EVENTS.has(e.kind) && (!e.branch || e.branch !== into) && ownChange(task, runs, e));

/** Whether a commit on `into` is the task's newest pushed commit again, under the sha a rebase by hand gave it: the same subject line. */
export async function rebasedPush(ctx: Ctx, task: Doc<"tasks">, runs: Run[], message: string | null | undefined, into: string): Promise<boolean> {
  const subject = (message ?? "").split("\n")[0].slice(0, 200);
  if (!subject) return false;
  const pushed = newestPush(task, runs, await eventsOf(ctx, task), into);
  return pushed?.kind === "commit" && pushed.title === subject;
}

/** The pull requests that link the task, as their rows stand now. */
async function linkedPullRequests(ctx: Ctx, task: Doc<"tasks">, events: Event[]): Promise<Doc<"pull_requests">[]> {
  const ids = new Set(events.flatMap((e) => (e.pr_id && e.kind.startsWith("pr_") ? [e.pr_id] : [])));
  const rows: Array<Doc<"pull_requests"> | null> = await Promise.all([...ids].map((id) => ctx.db.get(id)));
  return rows.filter((pr): pr is Doc<"pull_requests"> => !!pr?.task_ids?.includes(task._id));
}

/**
 * Whether a pull request still holds the task: an open one that links it, whenever it was opened, or one opened since
 * the task's last landing that its title or branch names and that closed with nothing on main, until another it names is
 * merged there. That second kind may be the task's own abandoned change, so a later mention must not close over it.
 */
async function heldByPullRequest(ctx: Ctx, task: Doc<"tasks">, events: Event[], since: number): Promise<boolean> {
  const linked = await linkedPullRequests(ctx, task, events);
  if (linked.some((pr) => pr.state === "open")) return true;
  const named = linked.filter((pr) => extractTaskShortIds(`${pr.title} ${pr.head_ref ?? ""}`).includes(task.short_id?.toLowerCase() ?? ""));
  const onMain = (pr: Doc<"pull_requests">) => pr.state === "merged" && !pr.merged_off_main;
  return named.some((pr) => !onMain(pr) && pr.created_at > since && !named.some((other) => onMain(other) && (other.merged_at ?? 0) > pr.created_at));
}

/**
 * The task's own changes that started (changes.md CH8), newest first. One
 * only reserved, or named by a person with no code yet, holds nothing. A change made for a pull
 * request nobody shipped through a run is the task's only when the pull request is (ownChange): one whose text mentions
 * the task says nothing of its work. A problem of the line has none here: it closes by its run (LE16).
 */
export async function ownChangesOfTask(ctx: Ctx, task: Doc<"tasks">, runs?: Run[]): Promise<CodeChange[]> {
  if (task.cause) return [];
  const changes = (await changesOfTask(ctx, task._id)).filter((c) => c.started_at);
  if (!changes.some((c) => c.source === "pr")) return changes;
  const recent = runs ?? (await recentRunsOf(ctx, task));
  const own: CodeChange[] = [];
  for (const c of changes) {
    if (c.source !== "pr" || ownChange(task, recent, { branch: c.branch, repository: c.repository, pr_number: c.pr_number })
      || (await ctx.db.query("workflow_runs").withIndex("by_change", (q: any) => q.eq("change_id", c._id)).first())) own.push(c);
  }
  return own;
}

/** Whether an open change holds its task: not once its pull request is closed. */
async function openChangeHolds(ctx: Ctx, change: CodeChange): Promise<boolean> {
  if (!changeOpen(change)) return false;
  const pull = change.repository && change.pr_number ? await prByNumber(ctx as any, change.repository, change.pr_number) : null;
  return !pull || pull.state === "open";
}

/** Whether the task has another open pull request of its own. One a change has is that change's to answer for. */
async function ownPullHolds(ctx: Ctx, task: Doc<"tasks">, runs: Run[]): Promise<boolean> {
  for (const pr of await linkedPullRequests(ctx, task, await eventsOf(ctx, task))) {
    if (pr.state !== "open" || !ownChange(task, runs, { branch: pr.head_ref, repository: pr.repository, pr_number: pr.number })) continue;
    if (!(await ctx.db.query("code_changes").withIndex("by_repository_pr", (q: any) => q.eq("repository", normalizeRepository(pr.repository)).eq("pr_number", pr.number)).first())) return true;
  }
  return false;
}

/** Where a task with changes stands (rule 19): landed once one is on main and still there, and nothing of the task's own is open. */
async function ownChangesStand(ctx: Ctx, task: Doc<"tasks">, changes: CodeChange[], runs: Run[]): Promise<"landed" | "unlanded"> {
  if (!changes.some((c) => c.landed_at && !c.reverted_at)) return "unlanded";
  for (const change of changes) if (await openChangeHolds(ctx, change)) return "unlanded";
  return (await ownPullHolds(ctx, task, runs)) ? "unlanded" : "landed";
}

/** When the task's own change last landed. A stamp from before `own_at` was kept may be a mention's, so it answers nothing. */
export const ownLandedAt = (task: Doc<"tasks">): number => task.landed?.own_at ?? 0;

/**
 * Where the task's code stands: "unlanded" while the newest of its own pushes is newer than its own newest landing, or
 * a run was given its branch since (a push may not be on record: no GitHub app there, a branch that does not name the
 * task, or one not pushed yet), or a pull request holds it (heldByPullRequest). "landed" once none is so, null when it
 * has no code. A linked pull request may only cite the task, so its merge lands nothing (ownChange); it ends the hold
 * (lib/taskLanded releaseHeld). A task with changes is answered by them (ownChangesStand).
 */
export async function changeStands(ctx: Ctx, task: Doc<"tasks">): Promise<"landed" | "unlanded" | null> {
  const runs = await recentRunsOf(ctx, task);
  const changes = await ownChangesOfTask(ctx, task, runs);
  if (changes.length) return ownChangesStand(ctx, task, changes, runs);
  const events = await eventsOf(ctx, task);
  let landed = Math.max(ownLandedAt(task), ...runs.map((r) => r.merge?.at ?? 0));
  const pushed = newestPush(task, runs, events);
  if (pushed && eventMadeAt(pushed) > landed) return "unlanded";
  for (const run of runs) {
    if (run.created_at <= landed) break;
    const source = await sourceOf(ctx, run);
    if (!/\bbranch\b/.test(flowRunAttr(source, "takes") ?? "")) continue;
    // The newest run given the branch: one that lands changes and completed did land it, unless it handed the merge on;
    // one that waits for the deploy completes only on a change already landed.
    const lands = sourceTakesSessionChange(source) || /\bawait-deploy\b/.test(source ?? "");
    if (run.status !== "completed" || !lands || handedUnmerged(run)) return "unlanded";
    landed = run.created_at;
    break;
  }
  if (await heldByPullRequest(ctx, task, events, landed)) return "unlanded";
  return landed ? "landed" : null;
}

/** Whether the change of a run without its own record reached main since the run began, by the run or by hand, with nothing of it pushed after. */
export const landedSince = async (ctx: Ctx, run: Pick<Run, "created_at" | "merge">, task: Doc<"tasks">): Promise<boolean> =>
  Math.max(ownLandedAt(task), run.merge?.at ?? 0) > run.created_at && (await changeStands(ctx, task)) === "landed";

export const unlandedChange = async (ctx: Ctx, task: Doc<"tasks">): Promise<boolean> => (await changeStands(ctx, task)) === "unlanded";

/**
 * Whether a completed run leaves its approve waiting: a pull request other than its own is still open on the task, or it
 * only judged the change (it merged nothing, its flow lands nothing, and the change is not on the default branch).
 */
export async function approveHeld(ctx: Ctx, task: Doc<"tasks">, run: Run): Promise<boolean> {
  const linked = await linkedPullRequests(ctx, task, await eventsOf(ctx, task));
  if (linked.some((pr) => pr.state === "open" && !(run.pr?.number === pr.number && run.pr.repository === pr.repository))) return true;
  return !run.merge && !(await takesChange(ctx, run)) && (await unlandedChange(ctx, task));
}
