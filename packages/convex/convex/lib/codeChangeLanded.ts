// The landing of a code change (docs/architecture/changes.md CH9): which changes a commit on the default branch carries,
// the one writer of `landed_*` on them, and a revert that takes one back.
import type { Doc, Id } from "../_generated/dataModel";
import { holderOf, landedShas, waitingOn } from "./changeGate";
import { keepReverts, readReverted } from "./changeReverts";
import { changeByRef, changeMayFollow, changeOfPull, changeOpen, isDropped, type CodeChange } from "./codeChangeRead";
import { commitBySha } from "./commitOnMain";
import { normalizeRepository, prByNumber } from "./gitRefs";
import { revertedShas } from "./judgedDiff";
import { LIVE_RUN_STATUSES } from "./parkedWake";
import { resolveTeamForRepository } from "./repoTeam";
import { settleTaskOfChange } from "./taskChanges";
import { recordLanded } from "./taskLanded";

type Ctx = { db: any; scheduler?: any; runMutation?: any };
type Run = Doc<"workflow_runs">;

export type Landing = {
  repository: string;
  sha: string;
  at: number;
  /** The team whose GitHub told of it: a change is stamped only where it may follow that team (changeMayFollow). A run's own report names none. */
  team_id?: Id<"teams">;
  /** The commit's whole message, for its trailers. */
  message?: string | null;
  /** The branch the commit came from. */
  branch?: string | null;
  pr_number?: number | null;
  /** The run that says it landed this. It answers for its own change and no other. */
  run_id?: Id<"workflow_runs">;
  /** The commit the landing sits on, when its commits follow one another. */
  base_sha?: string;
  /** The landing's commits in order, `sha` last. */
  shas?: string[];
  /** Every commit that reached the default branch with this one: a branch has landed only when its head is among them. */
  pushed?: ReadonlySet<string>;
  /** The live runs with a landing in this repository, when the caller has read them for several commits at once. */
  landing_runs?: ReadonlyArray<Run>;
  /** The default branch, for the linked task's stamp. */
  into?: string;
};

const SHAS_MAX = 50;
const same = (a: unknown, b: unknown) => String(a ?? "") === String(b ?? "");
const inRepository = (stored: string | null | undefined, repository: string) => !!stored && normalizeRepository(stored) === repository;

/** What one trailer of a message says, every line of it. */
const trailerValues = (message: string | null | undefined, key: string): string[] =>
  [...(message ?? "").matchAll(new RegExp(`^${key}:[ \\t]*(\\S+)[ \\t]*\\r?$`, "gim"))].map((m) => m[1]);

/** `again`: found by its own run or pull request, so another commit of the same landing joins it. */
type Found = { change: CodeChange; again: boolean };

async function changesOfRuns(ctx: Ctx, runs: ReadonlyArray<Run | null>, repository: string): Promise<CodeChange[]> {
  const out = new Map<string, CodeChange>();
  for (const run of runs) {
    if (!run?.change_id || (run.repository && !inRepository(run.repository, repository))) continue;
    const change: CodeChange | null = await ctx.db.get(run.change_id);
    if (change && (!change.repository || inRepository(change.repository, repository))) out.set(String(change._id), change);
  }
  return [...out.values()];
}

/** The live runs with a change and a landing in this repository. */
async function landingRunsIn(ctx: Ctx, repository: string): Promise<Run[]> {
  const live: Run[][] = await Promise.all(LIVE_RUN_STATUSES.map((status) => ctx.db.query("workflow_runs").withIndex("by_landing", (q: any) => q.eq("landing.repository", repository).eq("status", status)).collect()));
  return live.flat().filter((r) => r.change_id);
}

/** The runs whose landing or merge is this commit. */
async function runsOfSha(ctx: Ctx, repository: string, sha: string, landing: ReadonlyArray<Run>): Promise<Run[]> {
  const merged: Run[] = await ctx.db.query("workflow_runs").withIndex("by_merge_sha", (q: any) => q.eq("merge.sha", sha)).take(20);
  return [...merged, ...landing.filter((r) => r.landing?.sha === sha)];
}

/** The pull request a merge commit is of, when GitHub's own row says that merge is this commit. */
async function pullOfMerge(ctx: Ctx, repository: string, landing: Landing): Promise<number | null> {
  if (landing.pr_number != null) return landing.pr_number;
  const subject = (landing.message ?? "").split("\n")[0];
  const said = /^Merge pull request #(\d+) from /.exec(subject) ?? /\(#(\d+)\)\s*$/.exec(subject);
  if (!said) return null;
  const pull = await prByNumber(ctx as any, repository, Number(said[1]));
  return pull?.merge_commit_sha === landing.sha ? pull.number : null;
}

/**
 * Whether a change's branch landed with this commit, not only its first commits: a branch cut from another carries those
 * to main while the other is still open. Its own pull request, when open, must have its head there. A pull request
 * merged from the branch brings all of it. A branch nobody pushed since the change was made has no head on record, and
 * its commit answers for it, except for a dropped change: only the head it is known by says its code reached main.
 */
async function branchLanded(ctx: Ctx, change: CodeChange, landing: Landing, repository: string): Promise<boolean> {
  // One already landed stays in the answer for its own shas only (stamp), so a push told twice finds the same change.
  if (change.landed_at) return landedShas(change).includes(landing.sha);
  const own = change.pr_number ? await prByNumber(ctx as any, repository, change.pr_number) : null;
  const head = change.head_sha ?? own?.head_sha;
  if (head && (head === landing.sha || landing.pushed?.has(head))) return true;
  if (isDropped(change)) return false;
  return own?.state !== "open" && (landing.pr_number != null || !head);
}

async function foundBy(ctx: Ctx, landing: Landing, repository: string): Promise<Found[]> {
  const again = (changes: CodeChange[]): Found[] => changes.map((change) => ({ change, again: true }));
  // A run tells of its own change alone: what a report names besides is its word.
  if (landing.run_id) return again(await changesOfRuns(ctx, [await ctx.db.get(landing.run_id)], repository));
  const byRun = await changesOfRuns(ctx, await runsOfSha(ctx, repository, landing.sha, landing.landing_runs ?? (await landingRunsIn(ctx, repository))), repository);
  if (byRun.length) return again(byRun);
  const ids = trailerValues(landing.message, "Codecast-Run").map((id) => ctx.db.normalizeId("workflow_runs", id)).filter(Boolean);
  const byTrailer = await changesOfRuns(ctx, await Promise.all(ids.map((id) => ctx.db.get(id))), repository);
  if (byTrailer.length) return again(byTrailer);
  const number = await pullOfMerge(ctx, repository, landing);
  const byPull = number === null ? null : await changeOfPull(ctx, repository, number);
  if (byPull) return again([byPull]);
  if (landing.branch) {
    const on: CodeChange[] = await ctx.db.query("code_changes").withIndex("by_repository_branch", (q: any) => q.eq("repository", repository).eq("branch", landing.branch)).order("desc").take(SHAS_MAX);
    const whole: Found[] = [];
    for (const change of on) if (await branchLanded(ctx, change, landing, repository)) whole.push({ change, again: false });
    if (whole.length) return whole;
  }
  const named = await Promise.all(trailerValues(landing.message, "Change").map((ref) => changeByRef(ctx, ref)));
  return named.flatMap((change) => (change && inRepository(change.repository, repository) ? [{ change, again: false }] : []));
}

async function foundChanges(ctx: Ctx, landing: Landing): Promise<Found[]> {
  const found: Found[] = [];
  for (const f of await foundBy(ctx, landing, normalizeRepository(landing.repository))) {
    if (landing.team_id && !(await changeMayFollow(ctx, f.change, { team_id: landing.team_id }))) continue;
    found.push(f);
  }
  return found;
}

/** The changes a commit on the default branch carries, by the first of these that answers: a run whose landing or merge it is, its `Codecast-Run` trailer, its pull request, the branch whose head came with it, a `Change:` trailer. */
export const changesOfLanding = async (ctx: Ctx, landing: Landing): Promise<CodeChange[]> => (await foundChanges(ctx, landing)).map((f) => f.change);

/** What a landing writes on a change it is of, or null when it is another change's or already said. */
function stampOf(change: CodeChange, landing: Landing, again: boolean): Partial<CodeChange> | null {
  const shas = landing.shas?.length ? landing.shas.slice(-SHAS_MAX) : [landing.sha];
  const had = landedShas(change);
  if (!change.landed_at) return { landed_at: landing.at, landed_sha: landing.sha, landed_shas: shas, landed_base_sha: landing.base_sha, ...(change.started_at ? {} : { started_at: landing.at }) };
  const fresh = shas.filter((s) => !had.includes(s));
  if (!fresh.length && (change.landed_base_sha || !landing.base_sha || shas.length < had.length)) return null;
  // The same landing told whole, after its last commit alone was.
  if (had.every((s) => shas.includes(s))) return { landed_sha: landing.sha, landed_shas: shas, ...(landing.base_sha ? { landed_base_sha: landing.base_sha } : {}) };
  if (!again) return null;
  // More commits of the same run or pull request: its base still covers them only while they follow on from it.
  const follows = !!landing.base_sha && landing.base_sha === change.landed_sha;
  return { landed_sha: landing.sha, landed_shas: [...had, ...fresh].slice(-SHAS_MAX), ...(follows ? {} : { landed_base_sha: undefined }) };
}

async function stamp(ctx: Ctx, found: Found, landing: Landing): Promise<CodeChange | null> {
  // Read again: another commit of this push may have stamped it.
  const change: CodeChange = await ctx.db.get(found.change._id);
  const patch = stampOf(change, landing, found.again);
  if (!patch) return null;
  await ctx.db.patch(change._id, { ...patch, updated_at: Date.now() });
  const landed = Object.assign(found.change, patch);
  // Its revert may have been heard first.
  Object.assign(landed, await readReverted(ctx, landed));
  const task: Doc<"tasks"> | null = change.task_id ? await ctx.db.get(change.task_id) : null;
  if (task && landing.into) {
    const repository = normalizeRepository(landing.repository);
    await recordLanded(ctx, [task._id], { sha: landing.sha, at: landing.at, repository, branch: landing.into }, { branch: change.branch, message: landing.message, repository }, { own: true });
  }
  await settleTaskOfChange(ctx, change._id);
  return landed;
}

/**
 * The one writer of a landing (CH9). Stamps every change the commit carries, their tasks, and closes the tasks that
 * finishes. Saying it again changes nothing. Returns the changes it stamped.
 */
export async function recordChangeLanded(ctx: Ctx, landing: Landing): Promise<CodeChange[]> {
  const stamped: CodeChange[] = [];
  for (const found of await foundChanges(ctx, landing)) {
    const change = await stamp(ctx, found, landing);
    if (change) stamped.push(change);
  }
  return stamped;
}

/** A change whose files all reached the default branch in a wider change's landing (cli workflow/replacedChanges): it landed too, with that one's last commit. Says whether it did now. */
export async function recordLandedWith(ctx: Ctx, change: CodeChange, by: CodeChange): Promise<boolean> {
  if (!changeOpen(change) || !by.landed_at || !by.landed_sha || !by.repository) return false;
  return !!(await stamp(ctx, { change, again: false }, { repository: by.repository, sha: by.landed_sha, at: by.landed_at }));
}

/**
 * A push to a branch other than the default: the change that has it learns its head, else the one of its team that waits for
 * it, which that code starts (CH7). One heard after a later push says nothing new. When main's push was heard before this
 * one, the head is on main already, and the change landed with it.
 */
export async function recordBranchHead(ctx: Ctx, push: { ref: string; after?: string; commits: number; repository: string; at: number }): Promise<void> {
  if (!push.ref.startsWith("refs/heads/") || !push.after || /^0+$/.test(push.after)) return;
  const branch = push.ref.slice("refs/heads/".length);
  const holder = await holderOf(ctx, push.repository, branch);
  // A dropped change learns it too: only its own head on the default branch says it landed after all.
  const held = holder && !holder.landed_at ? holder : null;
  const team_id = await resolveTeamForRepository(ctx, push.repository);
  const change = held ?? (team_id ? await waitingOn(ctx, push.repository, branch, `team:${team_id}`) : null);
  if (!team_id || !change || change.head_sha === push.after || push.at < (change.head_at ?? 0) || !(await changeMayFollow(ctx, change, { team_id }))) return;
  const now = Date.now();
  await ctx.db.patch(change._id, { head_sha: push.after, head_at: push.at, updated_at: now, ...(push.commits && !change.started_at ? { started_at: now } : {}) });
  const repository = normalizeRepository(push.repository);
  // A new branch cut at a commit of main brings no commits, and lands nothing.
  const commit = push.commits ? await commitBySha(ctx, `team:${team_id}`, repository, push.after) : null;
  if (commit?.main_at != null) await recordChangeLanded(ctx, { repository, sha: commit.sha, at: commit.main_at, team_id, message: commit.message, branch });
}

type PushedCommit = { sha: string; message: string; branch?: string | null };
/** How far a push's changes are recorded: commits searched, each change with its commits' places in the push, changes stamped, commits read for reverts. */
export type PushLandingProgress = { found: number; groups: Array<{ change_id: Id<"code_changes">; again: boolean; at: number[] }>; landed: number; reverted: number };
export const noPushLanding = (): PushLandingProgress => ({ found: 0, groups: [], landed: 0, reverted: 0 });
const isMerge = (message: string) => /^Merge (?:pull request|branch|remote-tracking branch|commit) /.test(message);

/**
 * A push to the default branch, its commits in order. Every commit's changes are found before any is stamped, since the
 * first commit of a branch closes the lookup its others need. A change's base is the commit under its first one, known
 * only while its commits follow one another and no merge sits among them. Then the reverts among them.
 *
 * It goes on from `progress`, which it moves, while `room` lets it: all is recorded once `progress.reverted` is the
 * number of commits. The whole push is searched before the first stamp however many calls that takes, so no change is
 * split between them. `branchOf` reads the branch of a commit that comes without one.
 */
export async function recordPushLanded(
  ctx: Ctx,
  push: { repository: string; team_id?: Id<"teams">; into: string; before?: string; at: number; commits: ReadonlyArray<PushedCommit>; branchOf?: (sha: string) => Promise<string | null | undefined> },
  progress: PushLandingProgress = noPushLanding(),
  room: () => Promise<boolean> = async () => true,
): Promise<CodeChange[]> {
  const { repository, team_id, into, at, commits } = push;
  if (progress.found < commits.length) {
    const landing_runs = await landingRunsIn(ctx, normalizeRepository(repository));
    // A repository with no change on record has none to land or to take back.
    if (!landing_runs.length && !(await ctx.db.query("code_changes").withIndex("by_repository_branch", (q: any) => q.eq("repository", normalizeRepository(repository))).first())) {
      progress.found = progress.reverted = commits.length;
      return [];
    }
    const pushed = new Set(commits.map((c) => c.sha));
    for (; progress.found < commits.length; progress.found++) {
      if (!(await room())) return [];
      const c = commits[progress.found]!;
      const branch = c.branch ?? (await push.branchOf?.(c.sha));
      for (const { change, again } of await foundChanges(ctx, { repository, team_id, sha: c.sha, at, pushed, landing_runs, message: c.message, branch: branch === into ? null : branch })) {
        let group = progress.groups.find((g) => same(g.change_id, change._id));
        if (!group) progress.groups.push((group = { change_id: change._id, again, at: [] }));
        group.at.push(progress.found);
        group.again ||= again;
      }
    }
  }
  const stamped: CodeChange[] = [];
  for (; progress.landed < progress.groups.length; progress.landed++) {
    if (!(await room())) return stamped;
    const { change_id, again, at: on } = progress.groups[progress.landed]!;
    const found: CodeChange | null = await ctx.db.get(change_id);
    if (!found) continue;
    const first = on[0]!, last = on[on.length - 1]!;
    const whole = last - first + 1 === on.length;
    const under = first === 0 ? push.before : commits.slice(0, last + 1).some((c) => isMerge(c.message)) ? undefined : commits[first - 1]!.sha;
    const change = await stamp(ctx, { change: found, again }, {
      repository, team_id, into, at, sha: commits[last]!.sha, message: commits[last]!.message, shas: on.map((i) => commits[i]!.sha),
      ...(whole && under && !/^0+$/.test(under) ? { base_sha: under } : {}),
    });
    if (change) stamped.push(change);
  }
  for (; progress.reverted < commits.length; progress.reverted++) {
    if (!(await room())) return stamped;
    const c = commits[progress.reverted]!;
    await recordChangeReverted(ctx, { repository, team_id, sha: c.sha, message: c.message, at });
  }
  return stamped;
}

/** The landed changes a commit is part of: by its landed sha, else as an earlier commit of the same landing. */
async function landedIn(ctx: Ctx, repository: string, sha: string, team_id?: Id<"teams">): Promise<CodeChange[]> {
  const last: CodeChange[] = await ctx.db.query("code_changes").withIndex("by_repository_landed", (q: any) => q.eq("repository", repository).eq("landed_sha", sha)).collect();
  const commit = team_id ? await commitBySha(ctx, `team:${team_id}`, repository, sha) : null;
  const rest = commit ? (await changesOfLanding(ctx, { repository, sha, at: 0, message: commit.message, branch: commit.branch })).filter((c) => c.landed_shas?.includes(sha) && !last.some((l) => same(l._id, c._id))) : [];
  const mine: CodeChange[] = [];
  for (const c of [...last, ...rest]) if (!team_id || (await changeMayFollow(ctx, c, { team_id }))) mine.push(c);
  return mine;
}

/**
 * A commit on the default branch that git says reverts others: the changes those landed read as reverted by it, and where
 * they were reverts themselves, what they had taken back is on main again. Returns the changes it moved.
 */
export async function recordChangeReverted(ctx: Ctx, revert: { repository: string; sha: string; message: string; at: number; team_id?: Id<"teams"> }): Promise<CodeChange[]> {
  const repository = normalizeRepository(revert.repository);
  const shas = revertedShas(revert.message).filter((sha) => sha !== revert.sha);
  if (!shas.length) return [];
  const moved: CodeChange[] = [];
  const read = new Set<string>();
  for (const sha of await keepReverts(ctx, { ...revert, repository }, shas)) {
    for (const change of await landedIn(ctx, repository, sha, revert.team_id)) {
      if (read.has(String(change._id))) continue;
      read.add(String(change._id));
      const patch = await readReverted(ctx, change);
      if (patch) moved.push({ ...change, ...patch });
    }
  }
  return moved;
}
