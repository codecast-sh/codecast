// What a Kaneo webhook delivery does (docs/architecture/issue-sync.md S13).
//
// A delivery is a nudge. It names a source (the URL it came to), an event and a
// task, and the task is then read again from Kaneo through that source's own
// connection and applied through the one write path (issueSync.applyRemote),
// the same as a reconcile does. So what lands is always Kaneo's current state,
// never what the delivery claimed, and nothing is written without a read: a
// task is gone only when Kaneo says 404 and moved only when a read of a task
// shows another project. A read that fails any other way, or answers with
// something that is no task, changes nothing and is left to the 15 minute
// reconcile.
//
// Each source has its own signing secret, so a delivery can only reach the
// source whose secret signed it, and that source's tasks.
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import { action, internalAction, internalMutation, internalQuery } from "./functions";
import { taskForIssue } from "./lib/issueTasks";
import { HEALTH_STAMP_MS, applyRemoteInner, stampInboundHealth, type SourceDoc } from "./issueSync";
import { scrubEndpoint } from "./lib/issueEndpoint";
import { adapterFor } from "./lib/issueProviders";
import { readKaneoTask } from "./lib/issueProviders/kaneo";
import { goneIssue } from "./lib/issueProviders/kaneoMapping";
import { lookAtTask } from "./lib/issueProviders/kaneoApi";
import { goneJiraIssue } from "./lib/issueProviders/jiraMapping";
import { levelIsNews, redactRestricted } from "./lib/issueRestricted";
import type { NormalizedIssue } from "./lib/issueMapping";
import type { ProviderConn } from "./lib/issueProviders/types";
import { canStoreCredentials, encryptConnectionSecret, TOKEN_CONNECTIONS_NOT_CONFIGURED } from "./tokenConnectors";
import { webhookSecretPlace } from "./lib/sealedPlaces";
import { orKeyServiceError } from "./lib/keyService";

/** The events that can change something we sync or show (S13, S14). Others (reminders) are skipped without a read. */
const HANDLED_EVENTS = new Set([
  "task.created",
  "task.status_changed",
  "task.priority_changed",
  "task.title_changed",
  "task.description_changed",
  "task.assignee_changed",
  "task.unassigned",
  "task.due_date_changed",
  "task.comment_created",
  "task.deleted",
  "task.moved",
]);

const refs = () => (internal as any).kaneoWebhooks;

/** The most tasks one source is checked for at a pull: a board is read in at most 10 pages of 100. */
export const HELD_TASKS_MAX = 1000;

/** What the route needs to judge a delivery: the source's project and its secret, still encrypted. */
export const webhookTarget = internalQuery({
  args: { source: v.string(), provider: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const id = ctx.db.normalizeId("issue_sync_sources", args.source);
    const source = id ? await ctx.db.get(id) : null;
    if (!source || source.provider !== (args.provider ?? "kaneo")) return null;
    return { source_id: source._id, project_id: source.external_id, secret_enc: source.webhook_secret_enc ?? null };
  },
});

export const sourceForDelivery = internalQuery({
  args: { source_id: v.id("issue_sync_sources"), provider: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const source = await ctx.db.get(args.source_id);
    return source?.provider === (args.provider ?? "kaneo") ? source : null;
  },
});

/** Deliveries for one task that arrive within this long of a read of it share that read and one more after it. */
export const DELIVERY_WINDOW_MS = 5_000;

/**
 * Whether this delivery reads the task now. Kaneo allows a key 100 requests a
 * minute and a read takes a few, so a bulk edit or a replayed body must not
 * read once each. The first delivery for a task reads at once. Others inside
 * the window are answered by one more read made when it ends, which sees all of
 * them, so the last change is never missed and nothing waits for a reconcile.
 * Comment deliveries count apart, as they read the comments too.
 *
 * One row per (source, task) holds that state, so a burst of any size writes
 * one small row per task and never the source's own row, which pulls patch.
 * The source is stamped as heard from once a minute. Rows past their window
 * mean nothing and are deleted by the cron (pruneDeliveries).
 */
export const claimDelivery = internalMutation({
  args: { source_id: v.id("issue_sync_sources"), event: v.string(), task_id: v.string() },
  handler: async (ctx, args): Promise<"read" | "coalesced"> => {
    const source = await ctx.db.get(args.source_id);
    if (!source) return "coalesced";
    const now = Date.now();
    const key = `${args.event === "task.comment_created" ? "c" : "t"}:${args.task_id}`;
    const row = await ctx.db.query("kaneo_deliveries").withIndex("by_source_key", (q) => q.eq("source_id", source._id).eq("key", key)).first();
    if (row && now >= row.at && now - row.at < DELIVERY_WINDOW_MS) {
      if (!row.trailing) {
        await ctx.db.patch(row._id, { trailing: true });
        await ctx.scheduler.runAfter(row.at + DELIVERY_WINDOW_MS - now + 50, refs().onKaneoDelivery, { source_id: source._id, event: args.event, task_id: args.task_id });
      }
      return "coalesced";
    }
    if (row) await ctx.db.patch(row._id, { at: now, trailing: false });
    else await ctx.db.insert("kaneo_deliveries", { source_id: source._id, key, at: now, trailing: false });
    if (!(now - (source.last_webhook_at ?? 0) < HEALTH_STAMP_MS)) {
      await stampInboundHealth(ctx, source as unknown as SourceDoc, now);
    }
    return "read";
  },
});

/** Rows one clean-up run deletes before it schedules the next. */
export const PRUNE_ROWS = 200;

/**
 * Delete the delivery rows past their window, every few minutes (crons.ts).
 * Only a full page schedules another run, so a backlog is worked off at once and
 * the chain ends when the table has nothing old left, however much traffic
 * there is: nothing here depends on rows that are still inside their window.
 */
export const pruneDeliveries = internalMutation({
  args: {},
  handler: async (ctx) => {
    const old = await ctx.db.query("kaneo_deliveries").withIndex("by_at", (q) => q.lt("at", Date.now() - DELIVERY_WINDOW_MS)).take(PRUNE_ROWS);
    for (const row of old) await ctx.db.delete(row._id);
    if (old.length === PRUNE_ROWS) await ctx.scheduler.runAfter(1000, refs().pruneDeliveries, {});
  },
});

/**
 * The task a Kaneo id stands for, as the issue we hold, marked as gone (what a
 * deleted or moved task is applied as: Kaneo can no longer say), with the
 * source that holds it and the workspace that source is in. Null when the asking
 * source's workspace holds no such task.
 */
export const heldTask = internalQuery({
  args: { source_id: v.id("issue_sync_sources"), task_id: v.string() },
  handler: async (ctx, args): Promise<{ source_id?: string; workspace?: string; issue: NormalizedIssue } | null> => {
    const asking = await ctx.db.get(args.source_id);
    const task = asking && (await taskForIssue(ctx, asking, "kaneo", args.task_id));
    const ext = task?.external;
    if (!task || !ext) return null;
    const source = ext.source_id ? await ctx.db.get(ext.source_id) : null;
    return { source_id: ext.source_id ? String(ext.source_id) : undefined, workspace: source?.workspace, issue: goneIssue(task) };
  },
});

/** The tasks a source holds that are not already gone, as the issues that say so. A pull checks the ones the board no longer lists. */
export const heldBySource = internalQuery({
  args: { source_id: v.id("issue_sync_sources") },
  handler: async (ctx, args): Promise<NormalizedIssue[]> => {
    // Only the open ones: gone rows stay for good and must not use up the room.
    const tasks = await ctx.db.query("tasks").withIndex("by_external_source", (q) => q.eq("external.source_id", args.source_id).eq("external.gone", undefined)).take(HELD_TASKS_MAX);
    return tasks.filter((t) => t.external?.provider === "kaneo").map(goneIssue);
  },
});

/**
 * Apply a task as gone (deleted in Kaneo, or moved out of the project it is
 * held under), if it is still what the caller looked at. A pull's sweep makes
 * up to ten reads before it gets here and a delivery makes some, and another
 * source may have taken the task over meanwhile: its row then belongs to that
 * source, and applying the old snapshot would bind it back and drop it. So this
 * writes only while the task is still held by `source_id`, still under the
 * project the caller saw it in, and not already gone.
 */
export const markGone = internalMutation({
  args: { source_id: v.id("issue_sync_sources"), task_id: v.string(), project_id: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ applied?: true; skipped?: string }> => {
    const holder = await ctx.db.get(args.source_id);
    const task = holder && (await taskForIssue(ctx, holder, "kaneo", args.task_id));
    const ext = task?.external;
    if (!task || !ext) return { skipped: "no_task" };
    if (ext.gone || ext.source_id !== args.source_id || ext.project_id !== args.project_id) return { skipped: "changed" };
    await applyRemoteInner(ctx, { source_id: args.source_id, issue: goneIssue(task) } as any);
    return { applied: true };
  },
});

/** Mark the held task gone, if it is still as it was when the delivery looked. */
async function gone(ctx: any, sourceId: string, issue: NormalizedIssue): Promise<{ skipped?: string; applied?: boolean }> {
  const done: { applied?: true } = await ctx.runMutation(refs().markGone, { source_id: sourceId, task_id: issue.id, project_id: issue.project_id });
  return done.applied ? { applied: true } : { skipped: "changed" };
}

export const onKaneoDelivery = internalAction({
  args: { source_id: v.id("issue_sync_sources"), event: v.string(), task_id: v.string() },
  handler: async (ctx, args): Promise<{ skipped?: string; applied?: boolean; error?: string }> => {
    if (!HANDLED_EVENTS.has(args.event)) return { skipped: "unhandled_event" };
    const source: any = await ctx.runQuery(refs().sourceForDelivery, { source_id: args.source_id });
    if (!source) return { skipped: "no_source" };
    if (source.status === "paused") return { skipped: "source_paused" };

    let conn: ProviderConn | null = null;
    try {
      // Claimed before the connection is asked for: a delivery that another read answers needs no credential.
      if ((await ctx.runMutation(refs().claimDelivery, { source_id: source._id, event: args.event, task_id: args.task_id })) === "coalesced") return { skipped: "coalesced" };
      conn = await adapterFor("kaneo").connect(ctx, { teamId: source.team_id, userId: source.user_id, repo: source.external_id });
      if (!conn) return { skipped: "no_connection" };

      // Nothing is written before Kaneo has been asked. Only a 404 says the
      // task is gone, and only a read of a task that shows another project says
      // it moved; any other failure (a 429, a 5xx, a timeout) and any answer
      // that is no task throws to the catch below and changes nothing, since
      // the next reconcile sees the same board.
      // The read's time is taken before the fetch: a push that commits while it is in flight must outrank it (S3).
      const now = Date.now();
      const look = await lookAtTask(conn, args.task_id);
      if (look.found === "unreadable") throw new Error("Kaneo did not answer with a task, so it is left to the next reconcile");
      const raw: any = look.found === "task" ? look.raw : null;
      const projectOf = (task: any): string | undefined => (typeof task?.projectId === "string" && task.projectId !== "" ? task.projectId : undefined);
      const elsewhere = !!raw && !!projectOf(raw) && projectOf(raw) !== source.external_id;
      const held: { source_id?: string; workspace?: string; issue: NormalizedIssue } | null = await ctx.runQuery(refs().heldTask, { source_id: source._id, task_id: args.task_id });
      // A task held under another source is that source's, whatever the delivery says.
      if (held && held.source_id !== String(source._id)) {
        // Kaneo tells only the project a task moved to, never the one it left. So when this
        // read shows a task outside the project another source in the same workspace holds it
        // under, that is how the holder learns it left. Nothing else of the holder's changes.
        const left = !!raw && !!projectOf(raw) && !!held.issue.project_id && projectOf(raw) !== held.issue.project_id;
        if (!held.source_id || !source.workspace || held.workspace !== source.workspace || !left) return { skipped: "foreign_task" };
        const marked = await gone(ctx, held.source_id, held.issue);
        // A task that moved into this source's own project is this source's now: it is read and applied below,
        // which binds it here and opens it again, instead of waiting for this source's next pull to find it.
        if (!marked.applied || projectOf(raw) !== source.external_id) return marked;
      }

      if (!raw || elsewhere) {
        if (!held) return { skipped: "no_task" };
        return await gone(ctx, String(source._id), held.issue);
      }

      const commented = args.event === "task.comment_created";
      const { issue, comments } = await readKaneoTask(conn, args.task_id, source.external_id, { comments: commented, raw, now });
      // No event kind is passed: what the diff changed names it (issueMapping.kindFromDiff),
      // so an echo of our own push or a replayed delivery changes nothing and fires nothing.
      await ctx.runMutation(internal.issueSync.applyRemote, {
        source_id: source._id,
        issue,
        comments,
        comment_only: commented || undefined,
      });
      return { applied: true };
    } catch (error) {
      const message = scrubEndpoint(error instanceof Error ? error.message : String(error), conn?.endpoint, conn?.token ? [conn.token] : []);
      console.error(`kaneoWebhooks.onKaneoDelivery ${args.event} ${args.task_id}: ${message}`);
      return { error: message };
    }
  },
});

/* ---------------- Jira ----------------
 * Jira deliveries are handled in lib/issueProviders/jiraWebhook.ts. The functions are here because a
 * Convex function needs a module the generated api lists, and this one already serves every provider's
 * per-source webhook (the secret, below, is the same for both). */

/** Stamp a source as heard from, once a minute at most: a Jira delivery keeps no row of its own. */
export const heardFrom = internalMutation({
  args: { source_id: v.id("issue_sync_sources") },
  handler: async (ctx, args) => {
    const source = await ctx.db.get(args.source_id);
    if (source && !(Date.now() - (source.last_webhook_at ?? 0) < HEALTH_STAMP_MS)) await stampInboundHealth(ctx, source as unknown as SourceDoc, Date.now());
  },
});

/** The task of a Jira issue in the source's workspace. Two teams on one site may each hold the issue, so the id alone is not the task. */
async function jiraTaskOf(ctx: QueryCtx, sourceId: Id<"issue_sync_sources">, issueId: string) {
  const source = await ctx.db.get(sourceId);
  if (!source) return null;
  const tasks = await ctx.db.query("tasks").withIndex("by_external", (q) => q.eq("external.provider", "jira").eq("external.id", issueId)).collect();
  // A task whose workspace changed since (its session was made private) is still the source's own: only one that no workspace
  // holds falls back to the source that linked it.
  return tasks.find((t) => t.workspace === source.workspace) ?? tasks.find((t) => t.external?.source_id === sourceId) ?? null;
}

/** The issue a Jira id stands for, as the issue we hold marked as gone, with the task and the source that holds it. Null when we hold none. */
export const heldJiraIssue = internalQuery({
  args: { source_id: v.id("issue_sync_sources"), issue_id: v.string() },
  handler: async (ctx, args): Promise<{ task_id: string; source_id?: string; issue: NormalizedIssue } | null> => {
    const task = await jiraTaskOf(ctx, args.source_id, args.issue_id);
    if (!task?.external) return null;
    return { task_id: String(task._id), source_id: task.external.source_id ? String(task.external.source_id) : undefined, issue: goneJiraIssue(task) };
  },
});

/**
 * The next Jira issues of a source to ask about (held, not already gone): a reconcile asks Jira which of them now sit in
 * another project. A source that holds more than a pull asks about is read a window at a time, in the order its tasks were
 * made: the source keeps where the window ended (`held_after`) and the next pull goes on from there, so every held issue
 * has its turn and no pull reads more than a window.
 */
export const nextHeldJira = internalMutation({
  args: { source_id: v.id("issue_sync_sources") },
  handler: async (ctx, args): Promise<Array<{ id: string; project_id?: string }>> => {
    const source = await ctx.db.get(args.source_id);
    if (!source) return [];
    const window = (after: number) =>
      ctx.db
        .query("tasks")
        .withIndex("by_external_source", (q) => q.eq("external.source_id", args.source_id).eq("external.gone", undefined).gt("_creationTime", after))
        .take(HELD_TASKS_MAX);
    let tasks = await window(source.held_after ?? 0);
    if (!tasks.length && source.held_after !== undefined) tasks = await window(0);
    const next = tasks.length === HELD_TASKS_MAX ? tasks[tasks.length - 1]._creationTime : undefined;
    if (next !== source.held_after) await ctx.db.patch(source._id, { held_after: next });
    return tasks.filter((t) => t.external?.provider === "jira").map((t) => ({ id: t.external!.id, project_id: t.external!.project_id }));
  },
});

/**
 * Apply a Jira issue as gone (deleted, or moved to a project the source is not), if the task is still what the caller
 * looked at: held by this source, under the project the caller saw, and not already gone (as `markGone` does for Kaneo).
 */
export const markJiraGone = internalMutation({
  args: {
    source_id: v.id("issue_sync_sources"),
    issue_id: v.string(),
    project_id: v.optional(v.string()),
    /** The issue that left the project also sits under a level (the time of the read that saw it): its content comes out first. */
    restricted_at: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<{ applied?: true; skipped?: string }> => {
    const task = await jiraTaskOf(ctx, args.source_id, args.issue_id);
    const ext = task?.external;
    if (!task || !ext) return { skipped: "no_task" };
    // The level comes out before anything else is asked: a task that is gone, or moved on since the caller looked, still holds what Jira said.
    if (args.restricted_at !== undefined && ext.source_id === args.source_id && levelIsNews(ext, args.restricted_at)) await redactRestricted(ctx, task, args.restricted_at, Date.now());
    if (ext.gone || ext.source_id !== args.source_id || ext.project_id !== args.project_id) return { skipped: "changed" };
    await applyRemoteInner(ctx, { source_id: args.source_id, issue: goneJiraIssue((await ctx.db.get(task._id)) ?? task) } as any);
    return { applied: true };
  },
});

export const onJiraDelivery = internalAction({
  args: {
    source_id: v.id("issue_sync_sources"),
    event: v.string(),
    issue_id: v.string(),
    comment_id: v.optional(v.string()),
    /** The project the delivery says the issue is in, so a delivery for another project is dropped without a read. */
    project: v.optional(v.string()),
    /** Set by the delivery's own retry: the issue is read now, whether or not a task holds it yet. */
    deferred: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<{ skipped?: string; applied?: boolean; error?: string }> =>
    await (await import("./lib/issueProviders/jiraWebhook")).handleJiraDelivery(ctx, args),
});

/* ---------------- The webhook's secret ---------------- */

/**
 * Keep a new secret. Whether one may replace a secret already there is decided
 * here, in one transaction: a check made before the action got this far would
 * let two first setups both succeed and leave the first person with a dead one.
 */
export const storeWebhookSecret = internalMutation({
  args: { source_id: v.id("issue_sync_sources"), enc: v.string(), by: v.id("users"), rotate: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<{ stored: boolean }> => {
    const source = await ctx.db.get(args.source_id);
    if (!source || (source.webhook_secret_enc && !args.rotate)) return { stored: false };
    const now = Date.now();
    await ctx.db.patch(args.source_id, { webhook_secret_enc: args.enc, webhook_set_at: now, webhook_set_by: args.by, updated_at: now });
    return { stored: true };
  },
});

const randomHex = (bytes: number) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");

/**
 * Make (or replace) a Kaneo source's webhook secret. The answer is the only
 * time it is shown: it is stored encrypted and no query returns it, so a lost
 * one is replaced by calling this again, which also stops the old one signing.
 */
export const setupWebhook = action({
  args: { source_id: v.id("issue_sync_sources"), rotate: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<{ url: string; secret: string } | { error: string; code?: string }> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");
    await ctx.runQuery(internal.issueSync.assertSourceAccess, { user_id: userId, id: args.source_id });
    const source: any = (await ctx.runQuery(refs().sourceForDelivery, { source_id: args.source_id }))
      ?? (await ctx.runQuery(refs().sourceForDelivery, { source_id: args.source_id, provider: "jira" }));
    if (!source) return { error: "Only a Kaneo or Jira project has a webhook" };
    if (!canStoreCredentials()) return { error: TOKEN_CONNECTIONS_NOT_CONFIGURED };
    const site = (process.env.CONVEX_SITE_URL ?? "").replace(/\/+$/, "");
    if (!site) return { error: "This deployment does not know its own address (CONVEX_SITE_URL)" };
    const secret = randomHex(32);
    const enc = await orKeyServiceError(() => encryptConnectionSecret(ctx, secret, webhookSecretPlace(String(args.source_id))));
    if (typeof enc === "object") return enc;
    // A page that was open before a teammate set the webhook up must not replace a live secret by pressing Set up.
    const { stored }: { stored: boolean } = await ctx.runMutation(refs().storeWebhookSecret, {
      source_id: args.source_id, enc, by: userId, ...(args.rotate ? { rotate: true } : {}),
    });
    if (!stored) return { error: "A webhook is already set up: rotate it to get a new secret", code: "already_set" };
    return { url: `${site}/api/webhooks/${source.provider}?source=${args.source_id}`, secret };
  },
});
