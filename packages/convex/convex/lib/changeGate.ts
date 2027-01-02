// The questions every door to the default branch asks (docs/architecture/changes.md CH10): whose a branch is, whether a
// run is the one that ships its change now, and whether it may land. A leaf: codeChanges.ts loads it.
import type { Doc } from "../_generated/dataModel";
import { resolveWorkspaceKey } from "./accessKeys";
import { onBranch, branchOfRun, pullBranch, repositoryOfRun } from "./changeBranch";
import { changeOpen, type CodeChange } from "./codeChangeRead";
import { normalizeRepository, prByNumber } from "./gitRefs";
import { runLive } from "./runLive";
import { runBehindPullRequest } from "./runRepository";
import { shipOption } from "@codecast/shared/contracts/shipAnswer";

type Ctx = { db: any };
type Run = Doc<"workflow_runs">;
type RunPlace = Pick<Run, "created_at" | "workspace" | "user_id"> & Partial<Pick<Run, "change_id" | "branch" | "repository" | "pr" | "landing" | "merge">>;

const same = (a: unknown, b: unknown) => String(a ?? "") === String(b ?? "");
/** Changes of one branch that are read past to find the one that took it: the ones no run or pull request started. */
const RESERVATIONS_READ = 20;

/** When a change took its branch: with its start, or later when its run first said one. */
const tookBranchAt = (c: CodeChange): number => Math.max(c.started_at!, c.branch_at ?? 0);

/**
 * The change a branch belongs to, in whatever workspace: the last that took it for a run or a pull request, which need
 * not be the last one made. Open, it holds the branch. Dropped, it holds it for good. Landed, the name is free for a new
 * change.
 */
export async function holderOf(ctx: Ctx, repository: string, branch: string): Promise<CodeChange | null> {
  const rows: CodeChange[] = await ctx.db.query("code_changes").withIndex("by_repository_branch", (q: any) => q.eq("repository", normalizeRepository(repository)).eq("branch", branch)).order("desc").take(RESERVATIONS_READ);
  return rows.filter((c) => c.started_at).sort((a, b) => Number(changeOpen(b)) - Number(changeOpen(a)) || tookBranchAt(b) - tookBranchAt(a))[0] ?? null;
}

/** One made for a branch that no run has taken yet, in this workspace. */
export async function waitingOn(ctx: Ctx, repository: string, branch: string, workspace: string): Promise<CodeChange | null> {
  const rows: CodeChange[] = await ctx.db.query("code_changes").withIndex("by_repository_branch", (q: any) => q.eq("repository", normalizeRepository(repository)).eq("branch", branch)).order("desc").take(RESERVATIONS_READ);
  return rows.find((c) => changeOpen(c) && !c.started_at && c.workspace === workspace) ?? null;
}

/** Whether a run is the one its change names. Any other run of it is over. */
export const isCurrent = (run: Pick<Run, "_id">, change: Pick<CodeChange, "current_run">): boolean => same(run._id, change.current_run);

export const landedShas = (change: Pick<CodeChange, "landed_sha" | "landed_shas">): string[] => change.landed_shas ?? (change.landed_sha ? [change.landed_sha] : []);

/** How long a run that was stopped while it was landing may still have a push under way. */
export const LANDING_MARK_MS = 10 * 60_000;

/** What a run that goes on again keeps of the yes it had: its stopped push may still land, and no station of the new visit answers for it. */
export const markKept = (run: Pick<Run, "landing_asked_at">, now: number): Pick<Partial<Run>, "landing_asked_at" | "landing_carried"> =>
  run.landing_asked_at !== undefined && run.landing_asked_at + LANDING_MARK_MS > now ? { landing_carried: true } : { landing_asked_at: undefined, landing_carried: undefined };

/**
 * Why a change can be neither dropped nor started again this moment, or null (rule 9): its run was told it may push, and
 * has not said how that went. One that was stopped says nothing more, so it is waited for a while and then taken to be over.
 */
export async function goingOntoMain(ctx: Ctx, change: Pick<CodeChange, "short_id" | "current_run">, now = Date.now()): Promise<string | null> {
  const run: Run | null = change.current_run ? await ctx.db.get(change.current_run) : null;
  if (!run?.landing_asked_at || run.merge) return null;
  const left = run.landing_asked_at + LANDING_MARK_MS - now;
  // A landing that is not the run's own station asks again at each step it takes; one that died asks no more.
  if (runLive(run)) return run.landing_carried && left <= 0 ? null : `${change.short_id} is going onto main now; try again in a minute`;
  return left > 0 ? `${change.short_id} was stopped while it was going onto main, and may still land; try again in ${Math.ceil(left / 60_000)} min` : null;
}

/** Whether a run still speaks for its change: it is the current one, and the change is open or landed and not reverted. */
export async function standsForChange(ctx: Ctx, run: Pick<Run, "_id" | "change_id">): Promise<boolean> {
  const change: CodeChange | null = run.change_id ? await ctx.db.get(run.change_id) : null;
  return !!change && isCurrent(run, change) && (changeOpen(change) || (!!change.landed_at && !change.reverted_at));
}

/** Why a run may not go on for its change, as every door says it, or null. */
export function overFor(run: Pick<Run, "_id">, change: CodeChange): string | null {
  if (change.landed_at) return `${change.short_id} has landed`;
  if (change.closed_at) return `${change.short_id} was dropped`;
  return isCurrent(run, change) ? null : `Another run ships ${change.short_id} now`;
}

/**
 * Why a run may not put `head` on the default branch, or null when it may (rule 8). A run with a change is its current
 * run, on the change's own branch and pull request, while the change is open. Saying again what is already among the
 * change's landed commits is always allowed. `merged`: GitHub has merged the run's pull request already, as `head`, so
 * nothing is pushed and the run only goes on from it (rule 10).
 */
export async function mayLand(ctx: Ctx, run: RunPlace & Pick<Run, "_id">, head?: string | null, { merged = false } = {}): Promise<string | null> {
  if (!run.change_id) return looseRunRefusal(ctx, run);
  const change: CodeChange | null = await ctx.db.get(run.change_id);
  if (!change) return "The change this run ships is gone";
  if (head && landedShas(change).includes(head)) return null;
  // The push may have told of the landing before GitHub's word on the pull request named its merge commit.
  if (merged && change.landed_at && isCurrent(run, change) && run.pr && run.pr.number === change.pr_number) return null;
  const over = overFor(run, change);
  if (over) return over;
  const branch = branchOfRun(run);
  if (change.branch && !(branch && onBranch(change.branch, branch))) return `${change.short_id} is on ${change.branch}, and this run is on ${branch ?? "no branch"}`;
  if (run.pr && change.pr_number !== undefined && run.pr.number !== change.pr_number) return `${change.short_id} is pull request #${change.pr_number}, and this run's is #${run.pr.number}`;
  // A change with no pull request yet takes no other branch's. One codecast has not heard of, or cannot place, says nothing.
  const pull = run.pr && change.branch && change.pr_number === undefined ? await prByNumber(ctx as any, run.pr.repository, run.pr.number) : null;
  const from = pull && pullBranch(pull, new Set());
  if (from && !onBranch(change.branch!, from)) return `${change.short_id} is on ${change.branch}, and pull request #${run.pr!.number} is from ${from}`;
  return null;
}

/**
 * Why a run with no change may not ship, or null (rule 5): the newest change on its branch, or on its pull request's head
 * branch, is open or dropped, or landed after the run was made. The caller asks it only of a run that ships.
 */
export async function looseRunRefusal(ctx: Ctx, run: RunPlace): Promise<string | null> {
  const repository = repositoryOfRun(run);
  if (!repository) return null;
  const branches = new Set<string>();
  const own = branchOfRun(run);
  if (own) branches.add(own);
  const pull: Doc<"pull_requests"> | null = run.pr ? await prByNumber(ctx as any, run.pr.repository, run.pr.number) : null;
  const head = pull ? pullBranch(pull, new Set()) : null;
  if (head) branches.add(head);
  for (const branch of branches) {
    const holder = await holderOf(ctx, repository, branch);
    if (!holder || (holder.landed_at && holder.landed_at <= run.created_at)) continue;
    // The change's number is for those who may read it.
    const who = holder.workspace === (await resolveWorkspaceKey(ctx, run)) ? holder.short_id : "another change";
    if (holder.landed_at) return `${branch} was ${who}'s, which has landed since this run was made. Start again`;
    if (holder.closed_at) return `${branch} was ${who}'s, which was dropped. Start again from a new branch: git switch -c <new-name>`;
    return `${branch} is ${who}'s, and this run was started without it. Start it again; if the cast on this machine is old, run cast update first`;
  }
  return null;
}

/**
 * The run a merge of a pull request answers for, when codecast merges it for a person or for its own app: the run that
 * reported it, unless its change has gone on to another run. A later run that is live and has not reported it still ships
 * the change, so the older one is asked and refused. One that has ended holds nobody up, and the change is asked through
 * it, unless it reported another pull request: that one was closed, and nothing the run said is about this one.
 */
export async function runBehindPull(ctx: Ctx, pull: { repository: string; number: number }): Promise<Run | null> {
  const repository = normalizeRepository(pull.repository);
  const reported = await runBehindPullRequest(ctx, repository, pull.number);
  const row = await prByNumber(ctx as any, repository, pull.number);
  const branch = row && pullBranch(row, new Set());
  const holder = branch ? await holderOf(ctx, repository, branch) : null;
  if (!holder?.current_run || !changeOpen(holder) || (reported && isCurrent(reported, holder))) return reported;
  const current: Run | null = await ctx.db.get(holder.current_run);
  if (!current || runLive(current)) return reported ?? current;
  return current.pr && current.pr.number !== pull.number ? null : current;
}

/** Why nobody may merge a run's change around the card it waits at, or null: whether it ships is what that card asks a person. A run with no change is merged around as before changes, and its card is then taken back (rule 1). */
export async function awaitedAnswer(ctx: Ctx, run: Pick<Run, "status" | "gate_decision_id" | "change_id"> | null): Promise<string | null> {
  if (!run?.change_id || run.status !== "paused" || !run.gate_decision_id) return null;
  const card = await ctx.db.get(run.gate_decision_id);
  return (card?.status === "pending" || card?.status === "checking") && card.options?.some((o: any) => shipOption(o)) ? "the run that ships it waits on a person's answer to its card: answer that first" : null;
}
