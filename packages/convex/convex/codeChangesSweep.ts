// The daily upkeep of code changes (docs/architecture/changes.md CH6, CH8), and the writes on a change's runs and tasks that
// need the run or task module, which codeChanges.ts may not load: every list on screen reads that one.
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { changeNoteKindValidator } from "./codeChangesSchema";
import { internalMutation } from "./functions";
import { computeWorkspaceKey } from "./lib/accessKeys";
import { resolveActor } from "./lib/actor";
import { scheduleApprovalPost, scheduleRunApprovalPost } from "./lib/changeApprovalRows";
import { branchKey, defaultBranchesOf } from "./lib/changeBranch";
import { recordChangeLanded, recordLandedWith } from "./lib/codeChangeLanded";
import { changeMayFollow, type CodeChange } from "./lib/codeChangeRead";
import { prByNumber } from "./lib/gitRefs";
import { noteOnRun } from "./lib/runNotes";
import { settleTask, settleTaskOfChange } from "./lib/taskChanges";
import { schedulePushComment } from "./lib/issueRestricted";
import { cancelRunByPerson } from "./workflow_runs";

const DAY = 86_400_000;
/** Changes a pass of `repair` reads: each may read twenty of its runs, and a run row holds every station's output. */
const REPAIR_PAGE = 10, RUNS_READ = 20;

/** A landing nobody told the change of: its pull request reads merged into the default branch, or a run of it recorded its merge there. */
async function missedLanding(ctx: MutationCtx, change: CodeChange, pull: Doc<"pull_requests"> | null): Promise<boolean> {
  if (change.landed_at || !change.repository) return false;
  const repository = change.repository;
  const defaults = await defaultBranchesOf(ctx, { repository, workspace: change.workspace });
  const intoDefault = (branch: string | undefined) => !!branch && !branchKey(branch, defaults);
  if (pull?.state === "merged" && pull.merge_commit_sha && !pull.merged_off_main && intoDefault(pull.base_ref)) {
    return (await recordChangeLanded(ctx, { repository, sha: pull.merge_commit_sha, at: pull.merged_at ?? pull.updated_at, team_id: pull.team_id, pr_number: pull.number, into: pull.base_ref })).length > 0;
  }
  let read = 0;
  for await (const run of ctx.db.query("workflow_runs").withIndex("by_change", (q) => q.eq("change_id", change._id)).order("desc")) {
    if (run.merge && intoDefault(run.merge.into)) return (await recordChangeLanded(ctx, { repository, sha: run.merge.sha, at: run.merge.at, run_id: run._id, into: run.merge.into })).length > 0;
    if (++read >= RUNS_READ) break;
  }
  return false;
}

/**
 * Put right what a missed event left: a landing nobody told, and a task its changes have finished. Reads the last 90 days of
 * changes a page at a time.
 */
export const repair = internalMutation({
  args: { cursor: v.optional(v.string()), since: v.optional(v.number()), landings: v.optional(v.number()) },
  handler: async (ctx, args): Promise<{ landings: number; done: boolean }> => {
    const since = args.since ?? Date.now() - 90 * DAY;
    let landings = args.landings ?? 0;
    const page = await ctx.db.query("code_changes").withIndex("by_creation_time", (q) => q.gt("_creationTime", since)).paginate({ cursor: args.cursor ?? null, numItems: REPAIR_PAGE });
    for (const { _id } of page.page) {
      // An earlier row of this page may have settled this one.
      const change = (await ctx.db.get(_id))!;
      const pull: Doc<"pull_requests"> | null = change.repository && change.pr_number ? await prByNumber(ctx, change.repository, change.pr_number) : null;
      if (await missedLanding(ctx, change, pull)) landings++;
      else await settleTaskOfChange(ctx, change._id);
    }
    if (!page.isDone) await ctx.scheduler.runAfter(0, internal.codeChangesSweep.repair, { cursor: page.continueCursor, since, landings });
    else if (landings) console.warn(`[codeChanges] repaired ${landings} landings`);
    return { landings, done: page.isDone };
  },
});

/** A change was dropped and its approvals were taken back: the `approval` status of its pull request and of what its runs were landing is worked out again. */
export const repostApprovals = internalMutation({
  args: { change_id: v.id("code_changes") },
  handler: async (ctx, args): Promise<void> => {
    const change = await ctx.db.get(args.change_id);
    if (!change) return;
    const pull = change.repository && change.pr_number ? await prByNumber(ctx, change.repository, change.pr_number) : null;
    if (pull && (await changeMayFollow(ctx, change, pull))) await scheduleApprovalPost(ctx, pull.repository, pull.number);
    // Its runs' direct landings have statuses of their own, and a pull request GitHub never told of is known by its run alone.
    const posted = new Set([pull?.number]);
    for (const run of await ctx.db.query("workflow_runs").withIndex("by_change", (q) => q.eq("change_id", change._id)).order("desc").take(RUNS_READ)) {
      if (run.merge || (!run.landing && posted.has(run.pr?.number))) continue;
      if (!run.landing) posted.add(run.pr?.number);
      await scheduleRunApprovalPost(ctx, run);
    }
  },
});

/** Stop the live run of a change a person dropped, in the caller's name or in `said`, and say so where its approval stands. A caller who may not stop it throws, and the drop is undone with it. */
export const stopRun = internalMutation({
  args: { run_id: v.id("workflow_runs"), user_id: v.id("users"), said: v.optional(v.string()) },
  handler: async (ctx, args): Promise<void> => {
    await cancelRunByPerson(ctx, args.user_id, args.run_id, Date.now(), args.said);
    const run = await ctx.db.get(args.run_id);
    if (run && !run.merge) await scheduleRunApprovalPost(ctx, run);
  },
});

/** A note said on a change by a session, a person or a run of it, with its task's copy (codeChanges.noteFromCli). */
export const sayNote = internalMutation({
  args: { change_id: v.id("code_changes"), user_id: v.id("users"), kind: changeNoteKindValidator, text: v.string(), run_id: v.optional(v.id("workflow_runs")), conversation_id: v.optional(v.id("conversations")), to_owner: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<{ note_id: string; on_task: boolean }> => {
    const change = (await ctx.db.get(args.change_id))!;
    const run = args.run_id ? await ctx.db.get(args.run_id) : null;
    const conv = args.conversation_id ? await ctx.db.get(args.conversation_id) : null;
    const actor = await resolveActor(ctx, args.user_id, conv);
    // Said by no run, it reaches the change's task as a run's would.
    const of = run ?? { change_id: change._id, task_id: change.task_id, workspace: change.workspace, user_id: change.user_id };
    const said = await noteOnRun(ctx, of, {
      kind: args.kind, text: args.text, by: args.user_id, author: actor.name || "unknown", copy: args.to_owner, ...(conv ? { from: conv._id } : {}),
      notify: {
        tokenOwner: args.user_id,
        // A run is nobody's session to open: its notification names the run and leads to the task.
        ...(actor.kind === "run" ? { run: { name: actor.name ?? "A run", owner: actor.run!.user_id, ownerOnly: !!args.to_owner } } : conv && computeWorkspaceKey({ user_id: conv.user_id }, conv) === change.workspace ? { conversationId: conv._id } : {}),
      },
    });
    const comment = said?.comment_id ? await ctx.db.get(said.comment_id) : null;
    if (comment) await schedulePushComment(ctx, await ctx.db.get(comment.task_id), comment._id);
    return { note_id: String(said!.note_id), on_task: !!comment };
  },
});

/** A change ended, or left its task: whether that finished the task (CH8), read once whatever ended it has committed. */
export const settle = internalMutation({
  args: { change_id: v.optional(v.id("code_changes")), task_id: v.optional(v.id("tasks")) },
  handler: async (ctx, args): Promise<void> => {
    if (args.change_id) await settleTaskOfChange(ctx, args.change_id);
    if (args.task_id) await settleTask(ctx, args.task_id);
  },
});

/** A wider change landed every file of this one (codeChanges.replacedFromCli). */
export const landedWith = internalMutation({
  args: { change_id: v.id("code_changes"), by: v.id("code_changes") },
  handler: async (ctx, args): Promise<boolean> => {
    const change = await ctx.db.get(args.change_id), by = await ctx.db.get(args.by);
    return !!change && !!by && recordLandedWith(ctx, change, by);
  },
});
