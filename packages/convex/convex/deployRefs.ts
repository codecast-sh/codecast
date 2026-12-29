// Deploys by their records (deploys.md DP12): where a dp-N lives (the team,
// target and repository the Deploys page opens on), and a team's newest
// deploys with what each carried out, the sessions and tasks in it. The page
// and the inbox read the records whether or not the team declared targets, so
// a team with deploys never sees an empty page.
import { v } from "convex/values";
import { query, type QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { getAuthUserId } from "@convex-dev/auth/server";
import { accessStampFromDoc, canAccessConversation, canAccessTask, heldKeysFor, workspaceGrantsAccess } from "./lib/access";
import { commitBySha, commitFacts, pushSummary } from "./deployTargetsState";
import { sessionPriorityReader } from "./lib/sessionPriority";
import { hash64 } from "@codecast/shared/changes";
import type { SessionPriorityRef } from "@codecast/shared/contracts/priorities";
import { parseWorkspaceKey } from "./lib/accessKeys";
import { workspaceOfArgs } from "./lib/workspaceArg";
import { runShipperConversation } from "./lib/runDeploy";

export const whereIs = query({
  args: { ref: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const d = await ctx.db.query("deploys").withIndex("by_short_id", (q) => q.eq("short_id", args.ref.trim().toLowerCase())).first();
    if (!d || !(await workspaceGrantsAccess(ctx, userId, d.workspace))) return null;
    return { team_id: d.workspace.startsWith("team:") ? d.workspace.slice(5) : null, target: d.target, repository: d.repository ?? null };
  },
});

const RECENT = 80;
/** A personal workspace's page reads every deploy this recent, up to PERSONAL_RECENT_MAX. */
const PERSONAL_WINDOW_MS = 30 * 86_400_000;
const PERSONAL_RECENT_MAX = 500;
/** How far back a personal workspace is read for each repository's newest deploy and newest live one. */
const PERSONAL_SCAN = 2000;

/**
 * The deploys a personal workspace's page reads: every one of the last 30 days (capped), and for each repository its
 * newest deploy and newest live one whatever their age, so a busy project never pushes a quiet one off the page.
 */
async function personalDeploys(ctx: { db: any }, workspace: string, now: number): Promise<Doc<"deploys">[]> {
  const since = now - PERSONAL_WINDOW_MS;
  const out = new Map<string, Doc<"deploys">>();
  const newest = new Set<string>();
  const newestLive = new Set<string>();
  let scanned = 0;
  let recent = 0;
  for await (const d of ctx.db.query("deploys").withIndex("by_workspace_created", (q: any) => q.eq("workspace", workspace)).order("desc")) {
    if (++scanned > PERSONAL_SCAN) break;
    const repo = d.repository ?? "";
    const keep = (d.created_at >= since && recent++ < PERSONAL_RECENT_MAX)
      || (!newest.has(repo) && newest.add(repo))
      || (d.status === "live" && !newestLive.has(repo) && newestLive.add(repo));
    if (d.status === "live") newestLive.add(repo);
    newest.add(repo);
    if (keep) out.set(String(d._id), d);
  }
  return [...out.values()];
}
/** The commits a deploy row lists by name; the rest are counted. */
const COMMIT_ROWS = 40;
/** The sessions a deploy row names: every one its commits carry, up to this. */
const SESSION_ROWS = 80;

type RecentArgs = { team_id?: Id<"teams">; workspace?: string };

/** The workspace's deploys recentForTeam lists, or null for a caller who may not read them. */
async function recentDeploys(ctx: QueryCtx, args: RecentArgs) {
  const userId = await getAuthUserId(ctx);
  if (!userId) return null;
  const workspace = workspaceOfArgs(args);
  if (!(await workspaceGrantsAccess(ctx, userId, workspace))) return null;
  const ws = parseWorkspaceKey(workspace);
  const rows: Doc<"deploys">[] = ws?.type === "personal"
    ? await personalDeploys(ctx, workspace, Date.now())
    : await ctx.db.query("deploys").withIndex("by_workspace_created", (q) => q.eq("workspace", workspace)).order("desc").take(RECENT);
  return { userId, ws, rows };
}

/** What recentForTeam sends of a deploy from its own row, with no other row read. */
const ownFields = (d: Doc<"deploys">) => ({
  _id: String(d._id),
  ...(d.client_key ? { client_key: d.client_key } : {}),
  workspace: d.workspace,
  target: d.target,
  repository: d.repository ?? "",
  short_id: d.short_id,
  status: d.status,
  trigger: d.trigger,
  action: d.action ?? "deploy",
  rollback_of: d.rollback_of ?? null,
  sha: d.sha ?? null,
  previous_sha: d.previous_sha ?? null,
  version: d.version ?? null,
  url: d.url ?? null,
  source: d.source,
  started_by: d.started_by?.name ?? null,
  note: d.note ?? null,
  // The targets view feeds the same store rows (teamDeploys) and a row is replaced whole: both send what the push was.
  ...pushSummary(d),
  commits: d.commits?.length ?? 0,
  created_at: d.created_at,
  live_at: d.live_at ?? null,
  finished_at: d.finished_at ?? null,
});

/** The sessions and tasks a deploy names, by its commits, what it carries, and the flow run it came from. */
async function namedBy(ctx: QueryCtx, d: Doc<"deploys">) {
  const sessionIds = [...new Set((d.commits ?? []).flatMap((c) => (c.conversation_id ? [String(c.conversation_id)] : [])))];
  // A flow run's deploy names its run's task, and, when it knew no commit, the session that shipped it.
  const shipRun = d.ship_run ? await ctx.db.get(d.ship_run) : null;
  const shipper = !sessionIds.length && shipRun ? await runShipperConversation(ctx, shipRun) : null;
  if (shipper) sessionIds.push(String(shipper));
  const taskIds = [...new Set([
    ...d.carries.flatMap((c) => (c.task_id ? [String(c.task_id)] : [])),
    ...(d.commits ?? []).flatMap((c) => (c.task_ids ?? []).map(String)),
    ...(shipRun?.task_id ? [String(shipRun.task_id)] : []),
  ])];
  return { sessionIds, shipRun, shipper, taskIds };
}

/**
 * A mark that moves when recentForTeam's answer would, a session's title and priority aside: what a client holds live,
 * reading the list once per change of it (useSyncTeamDeployRecords). The list itself reads the conversation of every
 * session it names, so held live it re-ran on each message of any of them (2027-01-01: 7,197 runs an hour for 109 new
 * answers, 0.48 s each).
 *
 * Who may read a session still moves it at once, so a title leaves a reader's records when its session is closed to
 * them. No conversation is read for that: every move of a session's visibility or owners writes an authority event in
 * the same mutation (patchConversationVisibility, lib/ownersAudit), so the newest event of each session stands for it,
 * beside the team's memberships and the teams the caller is on. Empty for a caller who may not read the workspace.
 */
export const recentStamp = query({
  args: { team_id: v.optional(v.id("teams")), workspace: v.optional(v.string()) },
  handler: async (ctx, args): Promise<string> => {
    const recent = await recentDeploys(ctx, args);
    if (!recent) return "";
    const { userId, ws, rows } = recent;
    const named = await Promise.all(rows.map((d) => namedBy(ctx, d)));
    const sessions = [...new Set(named.flatMap((n) => n.sessionIds))];
    const tasks = [...new Set(named.flatMap((n) => n.taskIds))];
    const [events, taskRows, members, held] = await Promise.all([
      Promise.all(sessions.map(async (id) => (await ctx.db.query("authority_events")
        .withIndex("by_conversation_created", (q) => q.eq("conversation_id", id as Id<"conversations">)).order("desc").first())?._id ?? null)),
      Promise.all(tasks.map((id) => ctx.db.get(id as Id<"tasks">))),
      ws?.type === "team" ? ctx.db.query("team_memberships").withIndex("by_team_id", (q) => q.eq("team_id", ws.teamId)).collect() : [],
      heldKeysFor(ctx, userId),
    ]);
    return hash64([
      ...rows.map((d, i) => JSON.stringify([ownFields(d), d.commits, d.carries, d.ship_run, named[i].shipper])),
      JSON.stringify(sessions.map((id, i) => [id, events[i]])),
      JSON.stringify(taskRows.map((t) => t && [t._id, t.short_id, t.title, accessStampFromDoc("tasks", t)])),
      JSON.stringify(members.map((m) => [m.user_id, m.visibility, m.visibility_history])),
      JSON.stringify([...held].sort()),
    ]);
  },
});

/**
 * A workspace's deploys, every target, each with the sessions whose commits it carried and the tasks it took out: a
 * team's newest RECENT, a person's own by personalDeploys.
 */
export const recentForTeam = query({
  args: { team_id: v.optional(v.id("teams")), workspace: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const recent = await recentDeploys(ctx, args);
    if (!recent) return [];
    const { userId, ws, rows } = recent;
    // A session the viewer may read, with its owner and the priority it serves.
    const priorityOf = await sessionPriorityReader(ctx, userId, ws?.type === "team" ? ws.teamId : null);
    const convs = new Map<string, Promise<{ title: string | null; user_id: string; priority: SessionPriorityRef | null } | null>>();
    const tasks = new Map<string, Promise<{ short_id: string | null; title: string | null } | null>>();
    const convOf = (id: Id<"conversations">) => {
      const k = String(id);
      if (!convs.has(k)) {
        convs.set(k, ctx.db.get(id).then(async (c) => (c && (await canAccessConversation(ctx, userId, c))
          ? { title: (c.title || c.subtitle || null) as string | null, user_id: String(c.user_id), priority: await priorityOf(c) }
          : null)));
      }
      return convs.get(k)!;
    };
    const taskOf = (id: Id<"tasks">) => {
      const k = String(id);
      if (!tasks.has(k)) tasks.set(k, ctx.db.get(id).then(async (t) => (t && (await canAccessTask(ctx, userId, t)) ? { short_id: t.short_id ?? null, title: t.title ?? null } : null)));
      return tasks.get(k)!;
    };
    // All at once, each session and task read once through the maps above: one deploy after another, the waits on the
    // database were two thirds of a run (2027-01-01: 1.05 s p50).
    return await Promise.all(rows.map(async (d) => {
      const { sessionIds, shipRun, shipper, taskIds } = await namedBy(ctx, d);
      const sessions = (await Promise.all(sessionIds.slice(0, SESSION_ROWS).map(async (id) => {
        const c = await convOf(id as Id<"conversations">);
        if (!c) return null;
        // The tasks this session's commits in the deploy name, every commit counted (not only the listed rows): how the
        // page credits a flow's station session ("Review · <task name>") to the session that pressed Ship.
        const taskIdsHere = String(shipper) === id
          ? (shipRun?.task_id ? [String(shipRun.task_id)] : [])
          : [...new Set((d.commits ?? []).flatMap((x) => (String(x.conversation_id) === id ? (x.task_ids ?? []).map(String) : [])))];
        const task_short_ids = (await Promise.all(taskIdsHere.map(async (t) => (await taskOf(t as Id<"tasks">))?.short_id))).filter((s): s is string => !!s);
        return { conversation_id: id, short_id: id.slice(0, 7), title: c.title, user_id: c.user_id, priority: c.priority, task_short_ids };
      }))).filter((s) => s !== null);
      const taskRows = (await Promise.all(taskIds.slice(0, 12).map((id) => taskOf(id as Id<"tasks">)))).filter((t) => t?.short_id);
      return {
        ...ownFields(d),
        // What it took out, change by change: each commit with the session that wrote it and the tasks it names.
        commit_rows: await Promise.all((d.commits ?? []).slice(0, COMMIT_ROWS).map(async (c) => ({
          sha: c.sha,
          subject: c.subject,
          ...(c.author ? { author: c.author } : {}),
          ...(c.conversation_id ? { conversation_id: String(c.conversation_id) } : {}),
          tasks: (await Promise.all((c.task_ids ?? []).slice(0, 3).map(async (t) => (await taskOf(t))?.short_id ?? null))).filter(Boolean),
        }))),
        sessions,
        tasks: taskRows,
      };
    }));
  },
});

/**
 * One deploy's listed commits (the first COMMIT_ROWS, as recentForTeam lists them) with their lines, pull request and
 * branch, read from their rows on main and their pull requests (commitFacts). Its own query, asked per card the page
 * shows: those rows are large, and recentForTeam is held by every viewer of the page.
 */
export const deployLines = query({
  args: { deploy_id: v.id("deploys") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { rows: [] };
    const d = await ctx.db.get(args.deploy_id);
    if (!d || !(await workspaceGrantsAccess(ctx, userId, d.workspace))) return { rows: [] };
    const convs = new Map<string, Promise<Doc<"conversations"> | null>>();
    // A session's branch is read only for a viewer who may read the session.
    const readable = (id: Id<"conversations">) => {
      const k = String(id);
      if (!convs.has(k)) convs.set(k, ctx.db.get(id).then(async (c) => (c && (await canAccessConversation(ctx, userId, c)) ? c : null)));
      return convs.get(k)!;
    };
    const rows: Array<{ sha: string; insertions?: number; deletions?: number; pr_number: number | null; branch: string | null }> = [];
    for (const c of (d.commits ?? []).slice(0, COMMIT_ROWS)) {
      const row = d.repository ? await commitBySha(ctx, d.workspace, d.repository, c.sha) : null;
      rows.push({ sha: c.sha, ...(row ? await commitFacts(ctx, row, c.conversation_id ? await readable(c.conversation_id) : null) : { pr_number: null, branch: null }) });
    }
    return { rows };
  },
});
