// A session's own flow runs (docs/architecture/flows.md FL4): the runs a
// session started for its change (`cast flow run` from the session sets the
// run's spawner to it), newest first. The session's Ship control and its run
// card read them to show where the session's change is, so a second Ship is
// never offered while one is in flight.
import { v } from "convex/values";
import { query } from "./_generated/server";
import { getAuthUserId } from "@convex-dev/auth/server";
import { canReadRun, enrichRun, feedWorkflowOf, newRunReads, withAgentSessions, type RunReads } from "./workflow_runs";
import { sourceTakesSessionChange } from "@codecast/shared/contracts/flowPool";
import { LIVE_RUN_STATUSES, SHIPPING_FLOWS } from "@codecast/shared/contracts/shipRun";
import { linkReaderFor, workspaceGrantsAccess } from "./lib/access";
import { normalizeRepository } from "./lib/gitRefs";

/** A run of a flow a session's change goes through (its graph takes a branch: the session's edits frozen onto one), a flow the session wrote for it included, not a deploy or a line run it also started. */
async function takesSessionChange(ctx: any, run: any, reads: RunReads): Promise<boolean> {
  // The graph the run executes (lib/runGraph.ts), read once per workflow and pinned version through the feed's own
  // reads, which enrichRun reuses: a graph is ~150 KB and a workflows row up to ~120 KB, read per run otherwise.
  return sourceTakesSessionChange((await feedWorkflowOf(ctx, run, reads))?.source);
}

const LIVE = ["pending", "running", "paused"] as const;

/** A run a session's change feeds carry: its flow takes the change (a variant that only extends a library flow by
 *  name reads its takes from there, flowRunAttr), or it is a live run of a shipping flow whose base the source alone
 *  cannot name (one extended by file path), which the rail splits a session by. */
async function countsAsChangeRun(ctx: any, run: any, reads: RunReads): Promise<boolean> {
  return (await takesSessionChange(ctx, run, reads)) || (LIVE_RUN_STATUSES.has(run.status) && SHIPPING_FLOWS.has(run.workflow_name ?? ""));
}

export const forConversation = query({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    // Every live run, then the newest few that ended: a session rarely holds more than one of each.
    const live = (await Promise.all(LIVE.map((status) => ctx.db
      .query("workflow_runs")
      .withIndex("by_spawner_status", (q) => q.eq("spawner_conversation_id", args.conversation_id).eq("status", status))
      .take(5)))).flat();
    const ended = (await Promise.all((["completed", "failed"] as const).map((status) => ctx.db
      .query("workflow_runs")
      .withIndex("by_spawner_status", (q) => q.eq("spawner_conversation_id", args.conversation_id).eq("status", status))
      .order("desc")
      .take(3)))).flat();
    const runs = [...live, ...ended].filter((r) => r.run_kind !== "workflow");
    const readable = [];
    const reads = newRunReads();
    for (const r of runs) if ((await countsAsChangeRun(ctx, r, reads)) && (await canReadRun(ctx, userId, r))) readable.push(r);
    const budget = { reads: 120 };
    const links = linkReaderFor(ctx, userId);
    const out = await Promise.all(readable.map(async (r) => enrichRun(ctx, await withAgentSessions(ctx, r, budget), links, reads)));
    return out.sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0));
  },
});

/**
 * A pull request's runs, newest first: the runs whose PR station opened it. Its page reads the run's own review verdict
 * beside GitHub's reviews, since codecast's reviewer says ship on the run and never on GitHub.
 */
export const forPullRequest = query({
  args: { repository: v.string(), number: v.number() },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const repository = normalizeRepository(args.repository);
    const runs = await ctx.db.query("workflow_runs").withIndex("by_pr", (q) => q.eq("pr.repository", repository).eq("pr.number", args.number)).order("desc").take(3);
    const readable = [];
    for (const r of runs) if (await canReadRun(ctx, userId, r)) readable.push(r);
    const budget = { reads: 60 };
    const links = linkReaderFor(ctx, userId);
    const reads = newRunReads();
    return await Promise.all(readable.map(async (r) => enrichRun(ctx, await withAgentSessions(ctx, r, budget), links, reads)));
  },
});

const RECENT_RUNS = 120;

/**
 * A team's sessions' newest change runs, one per session (the newest it started or whose change is its own) and one per
 * change (chg-N), whoever started it: what an inbox card reads to say where the session's change is, and what a list of
 * changes reads of each. Runs of other flows a session started (a deploy, a line run) are left out.
 */
export const forTeam = query({
  args: { team_id: v.id("teams") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const workspace = `team:${args.team_id}`;
    if (!(await workspaceGrantsAccess(ctx, userId, workspace))) return [];
    const runs = await ctx.db.query("workflow_runs").withIndex("by_workspace_updated", (q) => q.eq("workspace", workspace)).order("desc").take(RECENT_RUNS);
    const reads = newRunReads();
    const seen = new Set<string>();
    const picked: any[] = [];
    for (const r of runs) {
      // It speaks for the session that started it for the one whose change it carries, and for that change.
      const about = [r.spawner_conversation_id, r.subject_conversation_id, r.change_id].filter(Boolean).map(String).filter((id) => !seen.has(id));
      if (!about.length || r.run_kind === "workflow") continue;
      if (!(await countsAsChangeRun(ctx, r, reads)) || !(await canReadRun(ctx, userId, r))) continue;
      for (const id of about) seen.add(id);
      picked.push(r);
    }
    // The same rows every run feed writes (one home: workflowRuns), so an inbox card and a run card read one run.
    // Without the stations' sessions: a card reads only each node's status, and the store keeps the sessions a run's
    // own feed attached (carryNodeSessions). Joined here they read every running station's conversation and its task's
    // comments, so each message any station wrote re-ran this for every window of the team (12 MB a call, 3 a second).
    const links = linkReaderFor(ctx, userId);
    return await Promise.all(picked.map((r) => enrichRun(ctx, r, links, reads)));
  },
});

/**
 * The run a session works in, whatever role it plays there: the run it points at itself (the run's log, or a
 * person's session that launched it), else the run its parent log belongs to (a station the runner spawned under the
 * log, `parent_session`). Every surface that shows a session draws the whole flow around it from this one row.
 */
export const ofSession = query({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const conv = await ctx.db.get(args.conversation_id);
    if (!conv) return [];
    let runId = conv.workflow_run_id;
    if (!runId && conv.parent_conversation_id) {
      const parent = await ctx.db.get(conv.parent_conversation_id);
      if (parent?.is_workflow_primary && parent.workflow_run_id) runId = parent.workflow_run_id;
    }
    if (!runId) return [];
    const run = await ctx.db.get(runId);
    if (!run || !(await canReadRun(ctx, userId, run))) return [];
    const links = linkReaderFor(ctx, userId);
    return [await enrichRun(ctx, await withAgentSessions(ctx, run), links)];
  },
});
