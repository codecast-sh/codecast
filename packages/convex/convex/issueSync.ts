// Issue sync: Linear and GitHub issues as tasks.
// Contract: docs/architecture/issue-sync.md (S1..S10). Section ids in comments.
//
// Layout
//   lib/issueMapping.ts   pure field mapping + conflict policy (S2, S3), unit tested
//   lib/issueProviders/   one adapter per tracker: its API, payloads, webhook signature (S12)
//   linearApi.ts          Linear GraphQL client (S5, S6)
//   githubIssuesApi.ts    GitHub issues REST client (S5, S6)
//   issueSync.ts          this file: inbound handlers, applyRemote, outbound, sources
//
// Loop rule (S4): inbound handlers write through applyRemote and NEVER schedule
// pushTask / pushComment. Only the public task mutations schedule outbound.
//
// Builders come from ./functions, not ./_generated/server: this file writes
// tasks, and the change-feed interceptor lives in the wrapped builders.

import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import {
  action,
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
} from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { issueProviderValidator, issueSyncSourceKindValidator, trackerFieldValueValidator } from "./issueSyncSchema";
import { handOff, heldAfter, pushApart, pushInOrder, noteAfter, pushStateOf, pushesInOrder, retryPush, holdsOf, stampLost, unconfirmedAfter, withHeld, withPending } from "./issuePush";
import { beginPush, pushingFields } from "./lib/pushLease";
import { linkedFieldTs, pushedAfterCreate } from "./lib/issueCreate";
import { patchExternal, patchWithDigests, saveDigests, splitDigests, withDigests } from "./lib/issueDigests";
import { createdOwn, keepReplaced, levelIsNews, ownOf, readWrote, redactRestricted, restrictionAfter, shownAsOurs } from "./lib/issueRestricted";
import {
  kindFromDiff, overtakenIssue, provenNewer, staleRead,
  normalizeGithubComment,
  normalizeGithubIssue,
  normalizeLinearComment,
  normalizeLinearIssue,
  externalFacts, goneAfter, pushedOver, readAfter, roundFor, stampSeen,
  type IssueProvider,
  type NormalizedComment,
  type NormalizedIssue,
  type TaskDiff,
} from "./lib/issueMapping";
import { adapterFor } from "./lib/issueProviders";
import { upsertComment } from "./lib/issueComments";
import { landedOf, type PullResume, type ProviderConn } from "./lib/issueProviders/types";
import { scrubEndpoint } from "./lib/issueEndpoint";
import * as githubIssuesApi from "./githubIssuesApi";
import { createDataContext } from "./data";
import { nextShortId } from "./counters";
import { activeTeamMembershipFor, heldKeysFor, isTeamMember, requireTeamMembership, resolveWorkspaceKey, workspaceForResource } from "./lib/access";
import { forbidden, notFound } from "./lib/auth";
import {
  findTeamMemberId,
  recalcPlanProgress,
  reconcilePlanMembership,
  resolveParentTask,
} from "./tasks";
import { afterStatusEdges } from "./taskLinks";
import { recordTaskChange, type TaskChangeBy, type TaskFieldChange } from "./lib/taskHistory";
import { linkedTaskMoved, movesCriticalPath } from "./lib/priorityLinks";
import { verifyApiToken } from "./apiTokens";
import { resolveTaskSpawnDevice } from "./spawn";
import { connectionReaches, githubDeliveryServesSource, hasPersonalConnection, isAuthFailure, linearDeliveryServesSource, parentIssueId, sourceOf, taskMaySync } from "./lib/issueSyncAccess";
import { teamTaskStatuses } from "@codecast/shared/tasks";
import { mintProjectShortId } from "./lib/projectShortId";
import { fireTriggers, maybeDelegate, recordFeedEvent } from "./lib/issueSyncDelegation";
import { finishPull, importWaits, isEmptyImportedProject, recordSynced } from "./lib/issueImport";
import { taskForIssue } from "./lib/issueTasks";
import { FIELDS_VERSION, claimFieldsRead, missesFields, readFieldsPages, writeFieldsRead, writeTrackerFields } from "./lib/trackerFields";

const normalizedFieldsValidator = v.record(v.string(), v.union(v.null(), trackerFieldValueValidator));

/** A provider issue normalized to one shape before it touches a task (S2). */
export const normalizedIssueValidator = v.object({
  provider: issueProviderValidator,
  id: v.string(),
  identifier: v.string(),
  url: v.string(),
  number: v.optional(v.number()),
  repo: v.optional(v.string()),
  team_key: v.optional(v.string()),
  team_id: v.optional(v.string()),
  project_id: v.optional(v.string()),
  parent_issue_id: v.optional(v.string()),
  title: v.string(),
  description: v.optional(v.string()),
  status: v.string(),                       // our category
  state_name: v.optional(v.string()),
  priority: v.optional(v.string()),         // our priority word; absent = don't touch
  assignee_id: v.optional(v.string()),
  assignee_email: v.optional(v.string()),
  assignee_login: v.optional(v.string()),
  assignee_label: v.optional(v.string()),
  delegate_id: v.optional(v.string()),
  labels: v.array(v.string()),
  remote_updated_at: v.number(),
  remote_created_at: v.optional(v.number()),
  actor: v.optional(v.string()),
  deleted: v.optional(v.boolean()),
  seen: v.optional(v.record(v.string(), v.string())),
  clears_error: v.optional(v.string()),
  restricted: v.optional(v.boolean()),
  fields: v.optional(normalizedFieldsValidator),
});

export const normalizedCommentValidator = v.object({
  provider: issueProviderValidator,
  id: v.string(),
  issue_id: v.string(),
  body: v.string(),
  author: v.optional(v.string()),
  author_email: v.optional(v.string()),
  author_login: v.optional(v.string()),
  url: v.optional(v.string()),
  created_at: v.number(),
  updated_at: v.optional(v.number()),
  deleted: v.optional(v.boolean()),
  restricted: v.optional(v.boolean()),
});

/** Pages pulled per source per run. 50 issues a page; a reconcile rarely fills one. */
const IMPORT_MAX_PAGES = 10;
/** Reconcile overlap so a webhook that never arrived is still inside the window (S6). */
const RECONCILE_OVERLAP_MS = 5 * 60 * 1000;

export type SourceDoc = {
  _id: Id<"issue_sync_sources">;
  provider: IssueProvider;
  kind: string;
  external_id: string;
  project_id: Id<"projects">;
  user_id: Id<"users">;
  team_id?: Id<"teams">;
  workspace: string;
  status: string;
  delegate_label?: string;
  delegate_assignee?: string;
  auto_spawn: boolean;
  spawn_isolated?: boolean;
  spawn_device?: string;
  spawn_definition?: string;
  push_new_tasks: boolean;
  last_synced_at?: number;
};

/* ---------------- Shared lookups ---------------- */

async function sourceFor(ctx: any, provider: string, externalId: string) {
  return await ctx.db
    .query("issue_sync_sources")
    .withIndex("by_provider_external", (q: any) =>
      q.eq("provider", provider).eq("external_id", externalId))
    .first();
}

/**
 * The provider assignee as one of the people of the task's workspace, or null.
 *
 * An assignee reads the task, so a login or an address only ever names a
 * teammate, or the owner of a personal task: an account elsewhere that answers
 * to it is nobody here. GitHub gives a login and Linear an email; the roster
 * lookup behind them covers alternate_emails. A miss is not an error: the
 * display lands in external.assignee_label and our assignee is left alone (S2).
 */
async function resolveProviderUser(
  ctx: any,
  issue: NormalizedIssue,
  teamId: Id<"teams"> | undefined,
  ownerId: Id<"users">,
): Promise<Id<"users"> | null> {
  const login = issue.assignee_login?.toLowerCase();
  const email = issue.assignee_email?.toLowerCase();
  if (!teamId) {
    const owner = login || email ? await ctx.db.get(ownerId) : null;
    if (!owner) return null;
    const addresses = [owner.email, ...(owner.alternate_emails ?? [])].map((a) => a?.toLowerCase());
    return (login && owner.github_username?.toLowerCase() === login) || (email && addresses.includes(email)) ? owner._id : null;
  }
  const named = [
    ...(login ? await ctx.db.query("users").withIndex("by_github_username", (q: any) => q.eq("github_username", login)).take(ACCOUNTS_PER_NAME) : []),
    ...(email ? await ctx.db.query("users").withIndex("email", (q: any) => q.eq("email", email)).take(ACCOUNTS_PER_NAME) : []),
  ];
  for (const user of named) if (await isTeamMember(ctx, user._id, teamId)) return user._id;
  const spelled = login ?? email;
  return spelled ? await findTeamMemberId(ctx, spelled, teamId, { exactOnly: true }) : null;
}
/** Accounts read for one login or address. More than one is rare. */
const ACCOUNTS_PER_NAME = 20;

/**
 * The `external` object for a task (S1.1).
 *
 * `field_ts` survives from the previous value: it records OUR pushes, and an
 * inbound event must never erase the record of a local write it might be
 * racing. `remote_updated_at` only moves forward for the same reason.
 */
type TaskExternal = NonNullable<Doc<"tasks">["external"]>;

function externalFor(
  issue: NormalizedIssue,
  source: SourceDoc | null,
  now: number,
  prev?: any,
): TaskExternal & Record<string, any> {
  return {
    provider: issue.provider,
    id: issue.id,
    identifier: issue.identifier,
    url: issue.url,
    number: issue.number,
    repo: issue.repo,
    team_key: issue.team_key,
    team_id: issue.team_id,
    project_id: issue.project_id,
    parent_issue_id: issue.parent_issue_id,
    source_id: source?._id ?? prev?.source_id,
    remote_updated_at: Math.max(issue.remote_updated_at, prev?.remote_updated_at ?? 0),
    synced_at: now,
    field_ts: prev?.field_ts, pushed_over: prev?.pushed_over, wrote_ever: prev?.wrote_ever, level_n: prev?.level_n, ...pushStateOf(prev), ...goneAfter(issue),
    ...readAfter(issue, prev),
    assignee_label: issue.assignee_label,
    state_name: issue.state_name,
    // The error is the last PUSH's verdict, and only the next push may clear
    // it (stampPushed): an inbound proves the provider can reach us, not that
    // our write reached the provider, and wiping it here would both hide the
    // failure and cost a write on every reconcile that saw the issue.
    ...restrictionAfter(issue, prev),
    last_error: issue.clears_error && prev?.last_error?.includes(issue.clears_error) ? undefined : prev?.last_error,
  };
}

/** A provider's change, as the task's field history records it (TG11). */
const SYNC: TaskChangeBy = { actor_type: "system" };

/** A sync event on the task's history; field changes go through recordTaskChange. */
async function history(
  ctx: any,
  taskId: Id<"tasks">,
  action: string,
  field?: string,
  oldValue?: unknown,
  newValue?: unknown,
) {
  await ctx.db.insert("task_history", {
    task_id: taskId,
    actor_type: "system",
    action,
    field,
    old_value: oldValue === undefined ? undefined : String(oldValue),
    new_value: newValue === undefined ? undefined : String(newValue),
    created_at: Date.now(),
  });
}

/* ---------------- Inbound (S6) ---------------- */

/**
 * Record the inbound event on the source and on the connection it came
 * through, so the integrations page can say "last heard from Linear 4 minutes
 * ago" without a probe (S1.5).
 *
 * A connection row is stamped at most once per HEALTH_STAMP_MS. Every client
 * subscribes to the whole row (githubApp.listInstallations carries the
 * repository list), so a stamp per webhook re-pushed half a megabyte to every
 * open tab every few seconds on a busy repository (2026-10-01).
 */
export const HEALTH_STAMP_MS = 60_000;
export async function stampInboundHealth(ctx: any, source: SourceDoc, now: number) {
  await ctx.db.patch(source._id, { last_webhook_at: now, updated_at: now });
  if (!source.team_id) return;
  for (const row of await adapterFor(source.provider).healthRows(ctx, source)) {
    if (row && !(now - (row.last_webhook_at ?? 0) < HEALTH_STAMP_MS)) await ctx.db.patch(row._id, { last_webhook_at: now });
  }
}

/**
 * What KIND of change a Linear update was (S8). Linear sends `updatedFrom`
 * with only the fields that moved, which is the whole classification.
 */
export function linearEventKind(action: string, payload: any, issue: NormalizedIssue): string {
  if (action === "create") return "issue_opened";
  if (action === "remove") return "issue_closed";
  const changed = payload?.updatedFrom ?? {};
  if ("assigneeId" in changed || "delegateId" in changed) return "issue_assigned";
  if ("stateId" in changed) {
    if (issue.status === "done" || issue.status === "dropped") return "issue_closed";
    return "issue_status";
  }
  if ("labelIds" in changed) return "issue_labeled";
  return "issue_edited";
}

export const GITHUB_EVENT_KINDS: Record<string, string> = {
  opened: "issue_opened",
  reopened: "issue_reopened",
  closed: "issue_closed",
  assigned: "issue_assigned",
  unassigned: "issue_assigned",
  labeled: "issue_labeled",
  unlabeled: "issue_labeled",
  edited: "issue_edited",
  deleted: "issue_closed",
};

export const onLinearEvent = internalMutation({
  args: { event_id: v.id("linear_webhook_events") },
  handler: async (ctx, args) => {
    const event = await ctx.db.get(args.event_id);
    if (!event || event.processed) return { skipped: "processed" as const };

    const done = async (reason: string) => {
      await ctx.db.patch(args.event_id, { processed: true });
      return { skipped: reason };
    };

    let payload: any;
    try {
      payload = JSON.parse(event.payload);
    } catch {
      return await done("unparseable");
    }

    const data = payload?.data ?? {};
    const action: string = payload?.action ?? event.action ?? "update";
    // A Comment event's container is its issue's; an Issue event's is its own.
    const container = event.event_type === "Comment" ? (data.issue ?? {}) : data;
    const source = (await sourceFor(ctx, "linear", container?.project?.id ?? "__none__"))
      ?? (await sourceFor(ctx, "linear", container?.team?.id ?? "__none__"));
    if (!source) return await done("no_source");
    if (source.status === "paused") return await done("source_paused");
    if (!(await linearDeliveryServesSource(ctx, source as SourceDoc, payload))) return await done("foreign_organization");

    const now = Date.now();
    await stampInboundHealth(ctx, source as SourceDoc, now);

    if (event.event_type === "Comment") {
      const comment = normalizeLinearComment(data, { deleted: action === "remove", now });
      // The comment's parent may not be in the payload. The task already knows
      // the issue, so rebuild the minimum applyRemote needs to touch comments.
      const issue = data.issue
        ? normalizeLinearIssue(data.issue, { now })
        : await issueFromTask(ctx, source as SourceDoc, "linear", comment.issue_id);
      if (!issue) return await done("no_issue");
      await applyRemoteInner(ctx, {
        source_id: source._id,
        issue,
        comments: [comment],
        event_kind: "issue_commented",
        comment_only: true,
      });
      return await done("applied");
    }

    if (event.event_type !== "Issue") return await done("unhandled_type");

    const issue = normalizeLinearIssue(data, {
      deleted: action === "remove",
      actor: payload?.actor?.name,
      now,
    });
    await applyRemoteInner(ctx, {
      source_id: source._id,
      issue,
      event_kind: linearEventKind(action, payload, issue),
    });
    return await done("applied");
  },
});

/**
 * The issue a task already carries, for a comment event that arrived without
 * its parent. Comment-only, so the fields that would drive a diff are the
 * task's own — nothing can move on this path.
 */
async function issueFromTask(ctx: any, source: SourceDoc, provider: string, issueId: string): Promise<NormalizedIssue | null> {
  const task = await taskForIssue(ctx, source, provider, issueId);
  if (!task?.external) return null;
  const ext = task.external;
  return {
    provider: ext.provider,
    id: ext.id,
    identifier: ext.identifier,
    url: ext.url,
    number: ext.number,
    repo: ext.repo,
    team_key: ext.team_key,
    team_id: ext.team_id,
    project_id: ext.project_id,
    parent_issue_id: ext.parent_issue_id,
    title: task.title,
    description: task.description ?? "",
    status: task.status,
    state_name: ext.state_name,
    priority: task.priority,
    labels: task.labels ?? [],
    remote_updated_at: ext.remote_updated_at,
  };
}

/**
 * A GitHub delivery this integration must ignore (S4.3): our own app's writes
 * come back as webhooks, and re-applying them would be the echo the diff rule
 * already stops — but dropping them at the door is cheaper and clearer.
 */
function isOwnBotEvent(payload: any): boolean {
  return payload?.sender?.type === "Bot" && String(payload?.sender?.login ?? "").startsWith("codecast-sh");
}

/**
 * GitHub webhook rows are SHARED with githubWebhooks.ts (a PR comment is an
 * issue_comment too), so these handlers never claim the `processed` flag, which
 * its sweep (processCommentWebhooks) sets for both kinds, and never gate on it. They do not need it: applyRemote is idempotent by
 * construction — a replay maps to values equal to ours and diffs to nothing.
 */
async function githubEventPayload(ctx: any, eventId: Id<"github_webhook_events">) {
  const event = await ctx.db.get(eventId);
  if (!event) return null;
  try {
    return { event, payload: JSON.parse(event.payload) as any };
  } catch {
    return null;
  }
}

export const onGithubIssue = internalMutation({
  args: { event_id: v.id("github_webhook_events") },
  handler: async (ctx, args) => {
    const loaded = await githubEventPayload(ctx, args.event_id);
    if (!loaded) return { skipped: "no_event" as const };
    const { event, payload } = loaded;
    if (isOwnBotEvent(payload)) return { skipped: "own_bot" as const };

    const repo: string | undefined = payload?.repository?.full_name;
    if (!repo || !payload?.issue) return { skipped: "no_repo" as const };
    if (githubIssuesApi.isPullRequest(payload.issue)) return { skipped: "pull_request" as const };

    const source = await sourceFor(ctx, "github", repo);
    if (!source) return { skipped: "no_source" as const };
    if (source.status === "paused") return { skipped: "source_paused" as const };
    if (!(await githubDeliveryServesSource(ctx, source as SourceDoc, payload, repo))) return { skipped: "foreign_installation" as const };

    const action: string = payload?.action ?? event.action ?? "edited";
    const now = Date.now();
    await stampInboundHealth(ctx, source as SourceDoc, now);

    const issue = normalizeGithubIssue(payload.issue, repo, {
      deleted: action === "deleted",
      actor: payload?.sender?.login,
      now,
    });
    await applyRemoteInner(ctx, {
      source_id: source._id,
      issue,
      event_kind: GITHUB_EVENT_KINDS[action] ?? "issue_edited",
      github_action: action,
    });
    return { applied: true as const };
  },
});

export const onGithubIssueComment = internalMutation({
  args: { event_id: v.id("github_webhook_events") },
  handler: async (ctx, args) => {
    const loaded = await githubEventPayload(ctx, args.event_id);
    if (!loaded) return { skipped: "no_event" as const };
    const { event, payload } = loaded;
    if (isOwnBotEvent(payload)) return { skipped: "own_bot" as const };

    const repo: string | undefined = payload?.repository?.full_name;
    // A comment on a pull request is the PR integration's, not ours.
    if (!repo || !payload?.issue || githubIssuesApi.isPullRequest(payload.issue)) {
      return { skipped: "pull_request" as const };
    }

    const source = await sourceFor(ctx, "github", repo);
    if (!source) return { skipped: "no_source" as const };
    if (source.status === "paused") return { skipped: "source_paused" as const };
    if (!(await githubDeliveryServesSource(ctx, source as SourceDoc, payload, repo))) return { skipped: "foreign_installation" as const };

    const now = Date.now();
    await stampInboundHealth(ctx, source as SourceDoc, now);

    const issue = normalizeGithubIssue(payload.issue, repo, { actor: payload?.sender?.login, now });
    const comment = normalizeGithubComment(payload.comment, issue.id, {
      deleted: (payload?.action ?? event.action) === "deleted",
      now,
    });
    await applyRemoteInner(ctx, {
      source_id: source._id,
      issue,
      comments: [comment],
      event_kind: "issue_commented",
      comment_only: true,
      github_action: payload?.action ?? "created",
    });
    return { applied: true as const };
  },
});

/* ---------------- applyRemote: the one write path (S3, S4) ---------------- */

type ApplyArgs = {
  source_id?: Id<"issue_sync_sources">;
  issue: NormalizedIssue;
  comments?: NormalizedComment[];
  event_kind?: string;
  /** Touch comments only — the issue fields are a stand-in, not an observation. */
  comment_only?: boolean;
  /** The raw GitHub action, so triggers keep firing on their native names (S7). */
  github_action?: string;
};

/** The one write path for provider data (S3, S4). */
export const applyRemote = internalMutation({
  args: {
    source_id: v.optional(v.id("issue_sync_sources")),
    issue: normalizedIssueValidator,
    comments: v.optional(v.array(normalizedCommentValidator)),
    event_kind: v.optional(v.string()),   // S8 kind hint from the webhook action
    comment_only: v.optional(v.boolean()),
    github_action: v.optional(v.string()),
  },
  handler: async (ctx, args) => await applyRemoteInner(ctx, args as ApplyArgs),
});

export async function applyRemoteInner(ctx: any, args: ApplyArgs) {
  const { issue } = args;
  const now = Date.now();
  const source: SourceDoc | null = args.source_id ? await ctx.db.get(args.source_id) : null;
  // Without its source, nothing says which workspace the issue belongs to.
  if (!source) return { skipped: "no_source" };
  let task = await withDigests(ctx, await taskForIssue(ctx, source, issue.provider, issue.id));
  // An issue under a security level is no issue of the team's to read: one not held is not imported, one held is taken out and left.
  if (issue.restricted && !issue.deleted) {
    // A read that was fetched before the level was lifted (or at that time) is older news than the lift.
    if (task && levelIsNews(task.external, issue.remote_updated_at)) await redactRestricted(ctx, task, issue.remote_updated_at, now);
    return { skipped: "restricted" };
  }
  if (staleRead(task, issue)) return { skipped: "stale" };
  // Still told below (a feed row, a trigger); only what it says of the issue is out of date. GitHub's times are whole
  // seconds, and `opened` comes before anything else a task can know.
  const late = overtakenIssue(task, issue);
  const overtaken = late || (!!task && args.github_action === "opened");
  let created = false;
  let diff: TaskDiff = {};
  // A comment on a task whose level this read no longer finds is the first news of the lift: the read takes the issue in whole (a
  // comment-only read leaves the task marked, and what it wrote would then outlive the next level, which finds the mark set).
  const commentOnly = args.comment_only && !task?.external?.restricted;

  if (!task) {
    // Nothing to attach a comment or a deletion to, and no home to create in.
    if (commentOnly || issue.deleted) return { skipped: "no_task" };
    task = await createTaskFromIssue(ctx, source, issue, now);
    created = true;
  } else if (!commentOnly && !overtaken) {
    diff = await updateTaskFromIssue(ctx, source, task, issue, now);
    task = await ctx.db.get(task._id);
  }
  if (!task) return { skipped: "no_task" };

  // The tracker's own fields (S14): a read that is not a stand-in, not a deletion and not held back says what they are now.
  if (!args.comment_only && !overtaken && !issue.deleted) {
    await writeTrackerFields(ctx, task._id, issue.provider, issue.fields, issue.remote_updated_at, adapterFor(issue.provider).fieldClock);
  }

  let parentPending = false;
  if (!commentOnly && !overtaken) {
    const link = await linkParent(ctx, source, task, issue);
    parentPending = link === "pending";
    if (link === "moved") {
      diff = { ...diff, parent_id: "moved" } as TaskDiff & { parent_id: string };
      task = await ctx.db.get(task._id);
    }
  }

  let landed = 0;
  for (const comment of args.comments ?? []) {
    if (await upsertComment(ctx, task._id, comment, args.github_action === "created")) landed++;
  }

  // A webhook names its kind. A pull (import, reconcile) does not, so the
  // kind is what the diff says — and a pull that changed nothing is not an
  // event: no feed row, no trigger, or every reconcile would re-fire
  // "issues edited" for every issue inside its window.
  const kind = args.event_kind
    ?? kindFromDiff(diff, created, task.status)
    ?? (landed > 0 ? "issue_commented" : undefined);

  if (!late) await maybeDelegate(ctx, source, task, issue);
  if (kind) {
    await recordFeedEvent(ctx, source, task, issue, kind, now);
    await fireTriggers(ctx, source, issue, kind, args.github_action, kind === "issue_commented");
  }

  return { task_id: task._id, created, changed: Object.keys(diff), comments: landed, parent_pending: parentPending };
}

/**
 * Put the task under the task that mirrors the issue's parent (S2: Linear
 * sub-issues are subtasks here). The link goes through `resolveParentTask`,
 * the same gate `cast task create --parent` uses, so a provider edit can no
 * more make a cycle or exceed the depth cap than a person can; a refused link
 * is logged and skipped, never thrown out of the inbound path. A parent the
 * provider named that we do not hold yet is "pending": the pull that brought
 * the child finishes its pages and retries (pullSource), and a webhook that
 * arrives before its parent's is caught by the next reconcile.
 */
async function linkParent(
  ctx: any,
  source: SourceDoc,
  task: any,
  issue: NormalizedIssue,
): Promise<"same" | "moved" | "pending" | "refused"> {
  if (adapterFor(issue.provider).keepsLocalParent) return "same";
  const current = task.parent_id ? String(task.parent_id) : "";
  let want: any = null;
  if (issue.parent_issue_id) {
    want = await taskForIssue(ctx, source, issue.provider, issue.parent_issue_id);
    if (!want) return "pending";
  }
  const next = want ? String(want._id) : "";
  if (next === current) return "same";
  // A local reparent pushed after this event was emitted wins (S3), and so does one waiting to be sent (S5).
  if (task.external?.held_fields?.includes("parent_id")) return "same";
  if (issue.remote_updated_at < (task.external?.field_ts?.parent_id ?? 0)) return "same";

  if (want) {
    try {
      await resolveParentTask(ctx, task.user_id, String(want._id), {
        workspace: workspaceForResource(task),
        child: { _id: task._id, short_id: task.short_id },
      });
    } catch (error) {
      console.warn(`issueSync.linkParent ${task.short_id} under ${want.short_id}: ${error instanceof Error ? error.message : String(error)}`);
      return "refused";
    }
  }
  const now = Date.now();
  await ctx.db.patch(task._id, { parent_id: want ? want._id : undefined, updated_at: now });
  await recordTaskChange(ctx, task._id, SYNC, [["parent", task.parent_id, want?._id]], now);
  await reconcilePlanMembership(ctx, task._id, task.plan_id, !!want);
  return "moved";
}

/** `{ [key]: value }`, or nothing when there is no value. */
const optional = <K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } => (value === undefined ? {} : ({ [key]: value } as { [P in K]?: V }));

async function createTaskFromIssue(ctx: any, source: SourceDoc, issue: NormalizedIssue, now: number) {
  const db = await createDataContext(ctx, {
    userId: source.user_id,
    ...(source.team_id
      ? { workspace: "team" as const, team_id: source.team_id }
      : { workspace: "personal" as const }),
  });
  const assigneeId = await resolveProviderUser(ctx, issue, source.team_id, source.user_id);
  const short_id = await nextShortId(ctx.db, "ct");
  const closed = issue.status === "done" || issue.status === "dropped";

  const [external, digests] = splitDigests({ ...externalFor(issue, source, now), ...optional("from_jira", readWrote(issue.provider, undefined, { title: issue.title || issue.identifier, description: issue.description, labels: issue.labels })) });
  const id = await db.insert("tasks", {
    project_id: source.project_id,
    short_id,
    title: issue.title || issue.identifier,
    description: issue.description || undefined,
    task_type: "task",
    status: issue.status,
    priority: issue.priority || "medium",
    assignee: assigneeId ? String(assigneeId) : undefined,
    labels: issue.labels.length > 0 ? issue.labels : undefined,
    source: "import",
    triage_status: "active",
    attempt_count: 0,
    retry_count: 0,
    max_retries: 3,
    closed_at: closed ? now : undefined,
    external,
  } as any);
  if (digests) await saveDigests(ctx, id, digests);

  await history(ctx, id, "synced_from_provider", undefined, undefined, issue.identifier);
  return await ctx.db.get(id);
}

async function updateTaskFromIssue(
  ctx: any,
  source: SourceDoc | null,
  task: any,
  issue: NormalizedIssue,
  now: number,
): Promise<TaskDiff> {
  const teamId = task.team_id ?? source?.team_id;
  const assigneeId = await resolveProviderUser(ctx, issue, teamId, task.user_id);

  // A deletion is not a field edit: the row stays (our comments, sessions, history) and only its
  // status moves (S6). A task already closed keeps its verdict: trashing it does not un-finish the work.
  const diff: TaskDiff = issue.deleted
    ? (task.status === "dropped" || task.status === "done" ? {} : { status: "dropped" })
    : adapterFor(issue.provider).diff(task, issue, { assignee: assigneeId ? String(assigneeId) : undefined });
  // A field edited here that waits to be sent is ours until it goes (S5).
  const held: string[] = task.external.held_fields ?? [];
  for (const field of held) delete diff[field as keyof TaskDiff];
  // What Jira shows of a field ours holds or is sending is not read in, and is still a text Jira said (a level may come later).
  const ours = new Set([...held, ...pushingFields(task.external)]);
  // Only a text that differs from the record and is not one we sent is news from Jira.
  const news = (f: "title" | "description") => issue.seen?.[f] !== undefined && issue.seen[f] !== task.external?.seen?.[f] && !(task.external?.sent?.[f] ?? []).includes(issue.seen[f]);

  const external = {
    ...externalFor(issue, source, now, task.external),
    ...unconfirmedAfter(task.external, [...Object.keys(diff), ...shownAsOurs(task, issue, ours)]), // a field the read takes Jira's value over, or finds Jira holding our value, is no longer to be confirmed
    ...(issue.provider === "jira" && issue.deleted && diff.status === "dropped" ? { gone_dropped: true } : {}),
    ...optional("from_jira", readWrote(issue.provider, task.external?.from_jira, { title: diff.title, description: diff.description, labels: diff.labels }, task.labels ?? [], { title: ours.has("title") && news("title") && issue.title !== task.title ? issue.title : undefined, description: ours.has("description") && news("description") && issue.description !== task.description ? issue.description : undefined }, ownOf(task.external))),
  };
  if (Object.keys(diff).length === 0 && externalFacts(external) === externalFacts(task.external)) {
    if (provenNewer(task, issue)) await patchWithDigests(ctx, task._id, { external });
    return diff;
  }

  const patch: Record<string, any> = { ...diff, external, updated_at: now };
  // The provider unassigned the issue: ours clears (S2). A cleared field is
  // an undefined write, never a null one.
  if (diff.assignee === null) patch.assignee = undefined;
  if (diff.status === "done" || diff.status === "dropped") patch.closed_at = now;
  // A category change orphans a custom-status refinement (its id belongs to
  // the old category); the same rule every status write in tasks.ts applies.
  if (diff.status !== undefined && diff.status !== task.status) patch.status_id = undefined;

  // A provider that cannot tell what a person had written in a description it replaces keeps the old text in the history.
  const traced = adapterFor(issue.provider).tracesDescription ? (["description", "labels"] as const) : [];
  const fields = ([...(["status", "title", "assignee", "priority"] as const), ...traced] as const).filter((f) => diff[f] !== undefined);
  await recordTaskChange(ctx, task._id, SYNC, fields.map((f): TaskFieldChange => [f, task[f], diff[f]]), now);
  if (issue.provider === "jira") await keepReplaced(ctx, task, diff, now);
  await patchWithDigests(ctx, task._id, patch);
  if (movesCriticalPath(task, patch)) await linkedTaskMoved(ctx, task, patch);

  if (diff.status && task.plan_id) {
    await recalcPlanProgress(ctx, task.plan_id, task._id, diff.status);
  }
  // A close on the provider releases the tasks it blocked (task-graph.md TG2),
  // a dropped duplicate hands them to its canonical and a reopen takes back
  // what a supersede moved (TG5).
  await afterStatusEdges(ctx, task, diff.status);
  await adapterFor(issue.provider).afterUpdate?.(ctx, task, issue, diff, { assignee: assigneeId ? String(assigneeId) : undefined });
  return diff;
}

/* ---------------- Outbound (S5) ---------------- */

/** Everything an outbound push needs, read once so the action holds no db. */
export const taskPushContext = internalQuery({
  args: { task_id: v.id("tasks") },
  handler: async (ctx, args) => {
    const task = await withDigests(ctx, await ctx.db.get(args.task_id));
    if (!task?.external || task.external.restricted) return null;
    const source = await sourceOf(ctx, task);
    if (!(await taskMaySync(ctx, task, source))) return { external: task.external, held: true as const };
    const teamId = task.team_id ?? source?.team_id;

    // The team's own name for this status, which beats position when picking
    // the Linear workflow state (S2).
    let statusName: string | undefined;
    if (task.status_id && teamId) {
      const team = await ctx.db.get(teamId);
      statusName = teamTaskStatuses(team?.task_statuses).find((s: any) => s.id === task.status_id)?.name;
    }

    const { assignee_emails, assignee_login } = await providerAssignee(ctx, task.assignee);
    return {
      task_id: task._id,
      external: task.external,
      parent_issue_id: await parentIssueId(ctx, task),
      title: task.title,
      description: task.description ?? "",
      status: task.status,
      status_name: statusName,
      priority: task.priority,
      labels: task.labels ?? [],
      // Cleared here means cleared there: the push unassigns the issue. An
      // agent seat is not a provider user, so it is neither pushed nor a clear.
      assignee_cleared: !task.assignee, assignee: task.assignee,
      assignee_emails,
      assignee_login,
      user_id: task.user_id,
      team_id: teamId,
    };
  },
});

/**
 * The provider-side identity of our assignee: every email the user is known
 * by (Linear matches on any of them — the address someone signs into Linear
 * with is often not their codecast login) and their GitHub login.
 */
async function providerAssignee(
  ctx: any,
  assignee: string | undefined,
): Promise<{ assignee_emails: string[]; assignee_login?: string }> {
  if (!assignee || assignee.startsWith("agent:")) return { assignee_emails: [] };
  const id = ctx.db.normalizeId("users", assignee);
  const user = id ? await ctx.db.get(id) : null;
  if (!user) return { assignee_emails: [] };
  const emails = [user.email, ...(user.alternate_emails ?? [])].filter((e: unknown): e is string => typeof e === "string" && !!e);
  return { assignee_emails: [...new Set(emails)], assignee_login: user.github_username };
}

/**
 * The connection for a provider call, or null when none serves it.
 *
 * The work's team is tried first, then the acting user's personal connection
 * (appDescriptors.ts SCOPE) — so a person who connected Linear or GitHub for
 * themself can import into, and push from, any workspace they work in, while
 * a team that connected its own never borrows a member's grant. How a
 * provider finds its credential is its adapter's (S12).
 */
async function connectionFor(
  ctx: any,
  provider: string,
  teamId: Id<"teams"> | undefined,
  userId: Id<"users">,
  repo?: string,
): Promise<ProviderConn | null> {
  return await adapterFor(provider).connect(ctx, { teamId, userId, repo });
}

/** An error's message with the token, and a custom endpoint's address and header values (S11), taken out: it is logged and stored as `last_error`. */
function messageFor(error: unknown, conn: ProviderConn | null): string {
  return scrubEndpoint(error instanceof Error ? error.message : String(error), conn?.endpoint, conn?.token ? [conn.token] : []);
}

type PushResult = { pushed?: string[]; skipped?: string; error?: string };
export const pushTask = internalAction({
  args: { task_id: v.id("tasks"), fields: v.array(v.string()), lease: v.optional(v.number()), attempt: v.optional(v.number()), since: v.optional(v.number()), level_n: v.optional(v.number()) },
  handler: async (ctx, args): Promise<PushResult> => {
    const info: any = await ctx.runQuery(internal.issueSync.taskPushContext, { task_id: args.task_id });
    if (!info) return { skipped: "no_external" };
    return pushesInOrder(info.external.provider) ? await pushInOrder<PushResult>(ctx, args, pushNow) : await pushNow(ctx, args, info);
  },
});

async function pushNow(ctx: any, args: { task_id: Id<"tasks">; fields: string[]; attempt?: number; since?: number; level_n?: number }, info: any, lease?: number, apart = false): Promise<PushResult> {
  const ext = info.external;
  const level_n = args.level_n ?? ext.level_n ?? 0;
  if (level_n !== (ext.level_n ?? 0)) return { skipped: "level" }; // scheduled before a level took the task out: the number is the row's, or the push is not ours to send
  // A retry writes what the task holds now, and leaves a field a later push has written since to that push.
  args = withPending(ext, { ...args, level_n });
  if (args.since !== undefined && args.fields.length === 0) return { skipped: "superseded" };
  if (info.held) {
    await ctx.runMutation(internal.issuePush.hold, { task_id: args.task_id, fields: args.fields });
    return { skipped: "held" };
  }
  const heldIn = new Set<string>(ext.held_fields ?? []);
  if (!apart) args = withHeld(ext, args);
  const built = { marks: ext.read_n ?? {}, lease, fields: args.fields, began: Date.now(), level_n, sent: holdsOf(info) };
  let conn: ProviderConn | null = null;
  try {
    conn = await connectionFor(ctx, ext.provider, info.team_id, info.user_id, ext.repo);
    if (!conn) return { skipped: "no_connection" };

    const outcome = await adapterFor(ext.provider).pushTask(ctx, conn, { ...info, lease }, new Set(args.fields));
    if ("skipped" in outcome) {
      // Jira shows a level the task did not know: news takes the task out and drops what was being sent, no news asks for the fields again.
      if (outcome.skipped === "lease") await ctx.runMutation(internal.issueSync.stampPushed, { task_id: args.task_id, fields: args.fields, built }); // stamped as a push that lost its lease: its fields queue behind the holder
      if (outcome.skipped === "restricted") await ctx.runMutation(internal.issuePush.levelFound, { task_id: args.task_id, restricted_at: outcome.restricted_at ?? Date.now(), fields: args.fields, attempt: args.attempt ?? 0, level_n });
      // The provider has no such field: nothing is left to hold for it.
      if (outcome.skipped === "nothing_to_push" && ext.held_fields?.length) {
        await ctx.runMutation(internal.issueSync.stampPushed, { task_id: args.task_id, fields: args.fields, built, error: ext.last_error });
      }
      return { skipped: outcome.skipped };
    }
    // The whole outcome is stamped as it is, so a field the adapter learns to report cannot be forgotten here. A refused label is the one exception: the rest of the push
    // landed, and the task says which labels did not and why. The provider's set wins on the next inbound (S3), so the history row is what remains of the label a person put on.
    const { pushed: _pushed, refused, ...landed } = outcome;
    await ctx.runMutation(internal.issueSync.stampPushed, { task_id: args.task_id, fields: args.fields, ...landed, built, ...(refused ? { error: refused.note.slice(0, 500), refused_labels: refused.labels } : {}) });
    return { pushed: args.fields, ...(refused ? { error: refused.labels.join(", ") } : {}) };
  } catch (error) {
    // Never throw out of an outbound push: the write already landed on our side. A reconcile only pulls, so
    // the error stamped below stays until the next edit pushes again (S5), unless the adapter retries this failure.
    // What landed before a half-failed push (a title written, then a status move refused) is stamped like a push that ended there, or the next edit of it would be lost; the retry carries the rest.
    const message = messageFor(error, conn);
    console.error(`issueSync.pushTask ${args.task_id}: ${message}`);
    const landed = landedOf(error);
    await ctx.runMutation(internal.issueSync.stampPushed, { task_id: args.task_id, fields: [], ...landed, built, error: message.slice(0, 500) });
    const left = args.fields.filter((f) => !landed?.fields.includes(f));
    const heldLeft = left.filter((f) => heldIn.has(f));
    if (ext.provider === "jira" && (error as { status?: number } | null)?.status === 400 && heldLeft.length > 0) {
      // A held field refused alone leaves the list (the note stays), else the fields go again apart, the new ones first, so no good one is lost with it.
      if (left.length === 1) await ctx.runMutation(internal.issueSync.stampPushed, { task_id: args.task_id, fields: left, unsent: left, built, error: message.slice(0, 500) });
      else if (!apart) await pushApart(ctx, args.task_id, [left.filter((f) => !heldIn.has(f)), ...heldLeft.map((f) => [f])], built, (now, fields) => pushNow(ctx, { ...args, fields }, now, lease, true));
      return { error: message };
    }
    await retryPush(ctx, adapterFor(ext.provider), error, { ...args, fields: args.fields.filter((f) => !landed?.fields.includes(f)) });
    return { error: message };
  }
}

/**
 * Record a completed push (S3): `field_ts[field]` is what makes a webhook
 * already in flight lose to the write it crossed.
 */
export const stampPushed = internalMutation({
  args: {
    task_id: v.id("tasks"),
    fields: v.array(v.string()),
    /** What the push wrote, in the provider's own form (a provider with no update time), so its echo reads as unchanged. */
    seen: v.optional(v.record(v.string(), v.string())),
    /** What the push began against: the read marks, so `seen` is kept only for a field no read has moved since, and the lease it held and the fields it was writing. */
    built: v.optional(v.object({ marks: v.record(v.string(), v.number()), lease: v.optional(v.number()), fields: v.optional(v.array(v.string())), began: v.optional(v.number()), level_n: v.optional(v.number()), sent: v.optional(v.record(v.string(), v.string())) })),
    error: v.optional(v.string()),
    /** Labels the provider would not take; recorded in the task's history. */
    refused_labels: v.optional(v.array(v.string())),
    /** Fields the push asked for that the adapter did not send: no push time is stamped for them, so the next read judges them as it would without the push. */
    unsent: v.optional(v.array(v.string())),
    /** What Jira held of each field the push changed, when its push looked: a read fetched before the push ended may still show it. */
    replaced: v.optional(v.record(v.string(), v.string())),
  },
  handler: async (ctx, args) => {
    const task = await withDigests(ctx, await ctx.db.get(args.task_id));
    if (!task?.external || task.external.restricted || (args.built?.level_n ?? task.external.level_n ?? 0) !== (task.external.level_n ?? 0)) return; // a push in flight when a level landed (or was lifted since) records nothing
    const now = Date.now();
    if (await stampLost(ctx, task, args, now)) return; // a push whose lease a later one took over records nothing
    const field_ts = { ...(task.external.field_ts ?? {}) };
    // The time of our write is when the push began, for a provider whose reads are judged against it (Jira): Jira's `updated` is
    // the time its own write took, and an edit made there while the push ran is later than the push began, not than it ended.
    const wrote = task.external.provider === "jira" && args.built?.began !== undefined ? args.built.began : now;
    for (const field of args.fields) if (!args.unsent?.includes(field)) field_ts[field] = wrote;
    const pushed_over = pushedOver(task.external, args, now);
    await patchWithDigests(ctx, args.task_id, {
      external: { ...task.external, field_ts, ...(pushed_over ? { pushed_over } : {}), ...stampSeen(task.external, args), ...(await heldAfter(ctx, task, args.fields)), ...unconfirmedAfter(task.external, args.fields.filter((f) => !args.unsent?.includes(f) && (args.built?.sent?.[f] ?? holdsOf(task)[f]) === holdsOf(task)[f])), synced_at: now, last_error: noteAfter(adapterFor(task.external.provider), task.external.last_error, args.error, args.fields.filter((f) => !args.unsent?.includes(f))) },
    });
    if (args.refused_labels?.length) await history(ctx, args.task_id, "sync_refused", "labels", undefined, args.refused_labels.join(", "));
  },
});

export const commentPushContext = internalQuery({
  args: { comment_id: v.id("task_comments") },
  handler: async (ctx, args) => {
    const comment = await ctx.db.get(args.comment_id);
    if (!comment || comment.external) return null;
    const task = await ctx.db.get(comment.task_id);
    if (!task?.external || task.external.restricted) return null;
    const source = await sourceOf(ctx, task);
    // Never queued: a comment written while the task is elsewhere stays here (S5).
    if (!(await taskMaySync(ctx, task, source))) return null;
    return {
      text: comment.text,
      author: comment.author,
      task_id: task._id,
      external: task.external,
      user_id: task.user_id,
      team_id: task.team_id ?? source?.team_id,
    };
  },
});

export const stampComment = internalMutation({
  args: {
    comment_id: v.id("task_comments"),
    provider: issueProviderValidator,
    id: v.string(),
    url: v.optional(v.string()),
    author: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.comment_id, {
      external: { provider: args.provider, id: args.id, url: args.url, author: args.author, ours: true },
    });
  },
});

export const pushComment = internalAction({
  args: { comment_id: v.id("task_comments"), level_n: v.optional(v.number()), attempt: v.optional(v.number()) },
  handler: async (ctx, args): Promise<{ pushed?: boolean; skipped?: string; error?: string }> => {
    const info: any = await ctx.runQuery(internal.issueSync.commentPushContext, { comment_id: args.comment_id });
    // A Jira comment whose task is restricted, filed elsewhere or taken out by a level since it was written is never sent, and says so (S15).
    if (!info || (args.level_n ?? 0) !== (info.external.level_n ?? 0)) {
      await ctx.runMutation(internal.issuePush.markNotSent, { comment_id: args.comment_id, level_n: args.level_n });
      return { skipped: "no_external" };
    }
    const ext = info.external;
    let conn: ProviderConn | null = null;
    try {
      conn = await connectionFor(ctx, ext.provider, info.team_id, info.user_id, ext.repo);
      if (!conn) return { skipped: "no_connection" };
      const posted = await adapterFor(ext.provider).pushComment(conn, ext, info.text);
      if (!posted) return { skipped: "no_repo" };
      if ("restricted_at" in posted) {
        // A level the task did not know: news takes the task out and the comment stays here with its mark, no news asks for it again.
        await ctx.runMutation(internal.issuePush.levelFound, { task_id: info.task_id, restricted_at: posted.restricted_at, comment_id: args.comment_id, attempt: args.attempt ?? 0, level_n: args.level_n });
        return { skipped: "restricted" };
      }
      // The id write is what stops the echo: the webhook this post triggers
      // arrives with an id we now recognise and is skipped (S4.4).
      await ctx.runMutation(internal.issueSync.stampComment, { comment_id: args.comment_id, provider: ext.provider, id: posted.id, url: posted.url, author: info.author });
      return { pushed: true };
    } catch (error) {
      const message = messageFor(error, conn);
      console.error(`issueSync.pushComment ${args.comment_id}: ${message}`);
      await ctx.runMutation(internal.issuePush.markNotSent, { comment_id: args.comment_id, failed: true, answer_lost: (error as { answerLost?: boolean } | null)?.answerLost === true }); // never posted twice, so a failed one is not tried again: it says so
      return { error: message };
    }
  },
});

export const newTaskPushContext = internalQuery({
  args: { task_id: v.id("tasks") },
  handler: async (ctx, args) => {
    const task = await ctx.db.get(args.task_id);
    // Ephemeral bookkeeping (task-graph.md TG9) never becomes a provider
    // issue: outsiders would see it, and codecast cannot take it back.
    if (!task || task.external || task.ephemeral || !task.project_id) return null;
    const source = await ctx.db
      .query("issue_sync_sources")
      .withIndex("by_project", (q: any) => q.eq("project_id", task.project_id))
      .first();
    if (!source || source.status !== "active" || !source.push_new_tasks) return null;
    // The project alone does not place a task: it goes only to a source in its own workspace.
    if (!(await taskMaySync(ctx, task, source))) return null;
    const { assignee_emails, assignee_login } = await providerAssignee(ctx, task.assignee);
    const parent = task.parent_id ? await ctx.db.get(task.parent_id) : null;
    return {
      source,
      parent_issue_id: parent?.external?.provider === source.provider ? parent.external.id : undefined,
      title: task.title,
      description: task.description ?? "",
      status: task.status,
      priority: task.priority,
      labels: task.labels ?? [],
      assignee_emails,
      assignee_login,
      user_id: task.user_id,
      team_id: task.team_id ?? source.team_id,
    };
  },
});

export const setTaskExternal = internalMutation({
  args: { task_id: v.id("tasks"), issue: normalizedIssueValidator, source_id: v.id("issue_sync_sources"), then: v.optional(v.array(v.string())) },
  handler: async (ctx, args) => {
    const task = await ctx.db.get(args.task_id);
    if (!task || task.external) return;
    const source = await ctx.db.get(args.source_id);
    const now = Date.now();
    // What the create could not set goes as an ordinary push scheduled here, with the link. The push holds the task's lease from this
    // step, so a read that comes before it runs leaves those fields alone (it would show them as the create left them), and the mark
    // a push leaves keeps a read after it from moving the task back.
    const later = args.issue.provider === "jira" ? pushedAfterCreate(adapterFor("jira"), task, args.issue as NormalizedIssue, args.then ?? []) : (args.then ?? []);
    const linked = externalFor(args.issue as NormalizedIssue, source as SourceDoc | null, now);
    const begun = later.length ? beginPush(linked, later, now) : null;
    await patchWithDigests(ctx, args.task_id, {
      external: { ...(begun?.external ?? linked), ...optional("field_ts", linkedFieldTs(args.issue.provider, later, now, Object.keys(args.issue.seen ?? {}))), ...optional("wrote_ever", args.issue.provider === "jira" ? createdOwn(args.issue) : undefined) },
      updated_at: now,
    });
    await history(ctx, args.task_id, "synced_to_provider", undefined, undefined, args.issue.identifier);
    // In the step that links, so a crash after it cannot lose the push: the scheduler keeps what a mutation scheduled.
    // The same hand-off every other holder gets: the push, and the expiry that frees the lease should it never run.
    if (begun) await handOff(ctx, args.task_id, { lease: begun.lease!, fields: later });
  },
});

/** Create the provider issue for a task born on our side (S1.3 push_new_tasks). */
export const pushNewTask = internalAction({
  args: { task_id: v.id("tasks") },
  handler: async (ctx, args): Promise<{ created?: string; skipped?: string; error?: string }> => {
    const info: any = await ctx.runQuery(internal.issueSync.newTaskPushContext, { task_id: args.task_id });
    if (!info) return { skipped: "not_pushable" };
    const source = info.source;
    let conn: ProviderConn | null = null;
    try {
      conn = await connectionFor(ctx, source.provider, info.team_id, info.user_id, source.external_id);
      if (!conn) return { skipped: "no_connection" };

      const created = await adapterFor(source.provider).createIssue(ctx, conn, source, info);
      if ("skipped" in created) return { skipped: created.skipped };
      const { issue, then } = created;

      await ctx.runMutation(internal.issueSync.setTaskExternal, {
        task_id: args.task_id,
        issue,
        source_id: source._id,
        then,
      });
      return { created: issue.identifier };
    } catch (error) {
      const message = messageFor(error, conn);
      console.error(`issueSync.pushNewTask ${args.task_id}: ${message}`);
      return { error: message };
    }
  },
});

/* ---------------- Sources: import + reconcile (S6) ---------------- */

export const getSource = internalQuery({
  args: { source_id: v.id("issue_sync_sources") },
  handler: async (ctx, args) => await ctx.db.get(args.source_id),
});

export const listActiveSources = internalQuery({
  args: {},
  handler: async (ctx) =>
    [
      ...(await ctx.db.query("issue_sync_sources").withIndex("by_status", (q: any) => q.eq("status", "active")).collect()),
      // Parked on an auth failure: still worth one call per tick, because the
      // token refresh or a reconnect heals it without anyone pressing Resume.
      ...(await ctx.db.query("issue_sync_sources").withIndex("by_status", (q: any) => q.eq("status", "error")).collect()),
    ],
});

export const markSourceSynced = internalMutation({
  args: {
    source_id: v.id("issue_sync_sources"),
    error: v.optional(v.string()),
    auth_failed: v.optional(v.boolean()),
    /** The round the pull read (`comment_round`): pulls that read the same one step it once. */
    round: v.optional(v.number()),
    /** An import that waits out a rate limit (or goes on after it): the source's one chain, which only that chain ends or renews. */
    import_wait: v.optional(v.object({ chain: v.string(), until: v.number() })),
    /** The chain the run belongs to, for the end of a run that is not waiting. */
    chain: v.optional(v.string()),
    /** The pull was an import, so every task has the fields of this version (S14). */
    fields_read: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<{ held: boolean }> => await recordSynced(ctx, args),
});

/**
 * Pull a source and apply every issue through applyRemote (S6).
 *
 * `since` unset is the full import; set is the reconcile window. Both take the
 * same path, so a reconcile is exactly as safe as a webhook — the diff rule
 * (S3) decides what actually changes in either case.
 */
async function pullSource(ctx: any, source: any, since?: number, resume: PullResume = {}): Promise<{ applied: number; next?: PullResume; wait?: number }> {
  let applied = 0;
  // Children whose parent had not been applied when they were (a page is ordered by updatedAt, not by tree).
  const pendingParents: Array<{ issue: NormalizedIssue }> = [];
  const applyIssue = async (issue: NormalizedIssue, comments: NormalizedComment[]) => {
    const res: any = await ctx.runMutation(internal.issueSync.applyRemote, { source_id: source._id, issue, comments });
    if (res?.parent_pending) pendingParents.push({ issue });
    applied++;
  };
  const linkPending = async () => {
    for (const { issue } of pendingParents) {
      await ctx.runMutation(internal.issueSync.applyRemote, { source_id: source._id, issue });
    }
  };
  const conn = await connectionFor(ctx, source.provider, source.team_id, source.user_id, source.external_id);
  if (!conn) throw new Error("no_connection");
  try {
    const adapter = adapterFor(source.provider);
    const { next, seen, wait } = await adapter.pull(
      conn,
      source,
      { since, resume, maxPages: IMPORT_MAX_PAGES },
      applyIssue,
    );
    await linkPending();
    await adapter.afterPull?.(ctx, conn, source, seen, !!next);
    return { applied, ...(next ? { next } : {}), ...(wait ? { wait } : {}) };
  } catch (error) {
    // The token and a custom endpoint's address and headers never reach last_error (S11); an error with nothing to take out is rethrown as it was.
    const raw = error instanceof Error ? error.message : String(error);
    const message = messageFor(error, conn);
    if (message !== raw) throw new Error(message);
    throw error;
  }
}

export const importSource = internalAction({
  args: {
    source_id: v.id("issue_sync_sources"),
    // Set only by a continuation (finishPull): the window and where it resumes.
    since: v.optional(v.number()),
    page: v.optional(v.number()),
    after: v.optional(v.string()),
    hop: v.optional(v.number()),
    round: v.optional(v.number()),
    /** Rate limits in a row this chain has waited out. */
    limited: v.optional(v.number()),
    /** The waiting chain this run continues: it runs only while the source names it. */
    chain: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<{ applied?: number; error?: string }> => {
    const source: any = await ctx.runQuery(internal.issueSync.getSource, { source_id: args.source_id });
    if (!source) return { error: "no_source" };
    // A continuation that is not the source's current chain, or of a source paused meanwhile, stops. A sync pressed while a chain waits starts no second one: the source's note says it goes on by itself.
    if (args.chain !== undefined ? source.status === "paused" || source.import_wait?.chain !== args.chain : importWaits(source)) return { applied: 0 };
    // A chain of continuations keeps the round its first run read, so it steps the count once.
    const round = args.round ?? roundFor(source);
    try {
      const { applied, next, wait } = await pullSource(ctx, { ...source, comment_round: round }, args.since, { page: args.page, after: args.after });
      await finishPull(ctx, args.source_id, args.since, next, args.hop ?? 0, round, { chain: args.chain, ...(wait ? { wait, stalled: next?.after === args.after ? (args.limited ?? 0) + 1 : 1 } : {}) });
      return { applied };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`issueSync.importSource ${args.source_id}: ${message}`);
      await ctx.runMutation(internal.issueSync.markSourceSynced, {
        source_id: args.source_id,
        error: message.slice(0, 500),
        auth_failed: isAuthFailure(message),
        chain: args.chain,
      });
      return { error: message };
    }
  },
});

export const reconcileSources = internalAction({
  args: {},
  handler: async (ctx): Promise<{ sources: number }> => {
    const sources: any[] = await ctx.runQuery(internal.issueSync.listActiveSources, {});
    for (const listed of sources) {
      // Each is read again at its turn: an import may have begun to wait, or the source been paused, since the list was made.
      const source: any = await ctx.runQuery(internal.issueSync.getSource, { source_id: listed._id });
      if (!source || source.status === "paused" || importWaits(source)) continue;   // an import that waits out a rate limit goes on by itself
      try {
        const since = source.last_synced_at ? source.last_synced_at - RECONCILE_OVERLAP_MS : undefined;
        const { next, wait } = await pullSource(ctx, source, since);
        await finishPull(ctx, source._id, since, next, 0, roundFor(source), wait ? { wait, stalled: 1 } : undefined);
        if (adapterFor(source.provider).fields.length > 0 && missesFields(source)) await ctx.runMutation(internal.issueSync.startFieldsRead, { source_id: source._id });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`issueSync.reconcileSources ${source._id}: ${message}`);
        await ctx.runMutation(internal.issueSync.markSourceSynced, {
          source_id: source._id,
          error: message.slice(0, 500),
          auth_failed: isAuthFailure(message),
        });
      }
    }
    return { sources: sources.length };
  },
});

/** The one read of a source for the tracker fields of tasks synced before them (S14.5, lib/trackerFields). */
export const startFieldsRead = internalMutation({
  args: { source_id: v.id("issue_sync_sources"), step: v.optional(v.union(v.literal("alive"), v.literal("done"), v.literal("release"))) },
  handler: async (ctx, args) => await claimFieldsRead(ctx, args.source_id, args.step),
});

export const applyFieldsRead = internalMutation({
  args: { source_id: v.id("issue_sync_sources"), provider: issueProviderValidator, issues: v.array(v.object({ id: v.string(), remote_updated_at: v.number(), fields: normalizedFieldsValidator })) },
  handler: async (ctx, args) => await writeFieldsRead(ctx, args.source_id, args.provider, args.issues),
});

export const readTrackerFields = internalAction({
  args: { source_id: v.id("issue_sync_sources"), page: v.optional(v.number()), after: v.optional(v.string()), hop: v.optional(v.number()), attempt: v.optional(v.number()) },
  handler: async (ctx, args): Promise<void> =>
    await readFieldsPages(ctx, args, (source) => connectionFor(ctx, source.provider, source.team_id, source.user_id, source.external_id)),
});

/* ---------------- Sources: shared handlers behind web + CLI (S9, S10) ---------------- */

/** Sources in any workspace the viewer holds a key for. One equality per row. */
async function listSourcesFor(ctx: any, userId: Id<"users">) {
  const keys = await heldKeysFor(ctx, userId);
  const rows: any[] = [];
  for (const key of keys) {
    rows.push(...await ctx.db
      .query("issue_sync_sources")
      .withIndex("by_workspace", (q: any) => q.eq("workspace", key))
      .collect());
  }
  const out = [];
  for (const row of rows) {
    const project = await ctx.db.get(row.project_id);
    const { webhook_secret_enc, ...shown } = row;   // the secret never leaves: the card learns only that one is set
    out.push({ ...shown, webhook_set: !!webhook_secret_enc, project_short_id: project?.short_id, project_title: project?.title });
  }
  return out.sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0));
}

async function requireSource(ctx: any, userId: Id<"users">, id: Id<"issue_sync_sources">) {
  const source = await ctx.db.get(id);
  if (!source) notFound("Source not found");
  if (String(source.user_id) === String(userId)) return source;
  const keys = await heldKeysFor(ctx, userId);
  if (!keys.has(source.workspace)) forbidden("Forbidden: source is in another workspace");
  return source;
}

async function addSourceFor(
  ctx: any,
  userId: Id<"users">,
  args: {
    provider: IssueProvider;
    kind: string;
    external_id: string;
    external_key?: string;
    name: string;
    url?: string;
    project_id?: Id<"projects">;
    team_id?: Id<"teams">;
    delegate_label?: string;
    delegate_assignee?: string;
    auto_spawn?: boolean;
    push_new_tasks?: boolean;
  },
) {
  const existing = await sourceFor(ctx, args.provider, args.external_id);
  if (existing) {
    // Only someone who can read the source learns its ids; to anyone else it
    // is a container another workspace already syncs.
    if (String(existing.user_id) !== String(userId) && !(await heldKeysFor(ctx, userId)).has(existing.workspace)) {
      forbidden("Forbidden: another workspace already syncs this");
    }
    return { id: existing._id, project_id: existing.project_id, existing: true };
  }

  const now = Date.now();
  let project = args.project_id ? await ctx.db.get(args.project_id) : null;
  if (args.project_id && !project) notFound("Project not found");

  let teamId = args.team_id ?? (project?.team_id as Id<"teams"> | undefined);
  if (!teamId) {
    // Default to the actor's active team the same way the connect flow does.
    // With no team at all the source lives in the personal workspace, which
    // works only through the actor's own connection — refuse a row that could
    // never find a token rather than leave a dead source behind.
    teamId = (await activeTeamMembershipFor(ctx, userId))?.teamId;
    if (!teamId && !(await hasPersonalConnection(ctx, args.provider, userId, args.external_id))) {
      throw new Error(`Connect ${args.provider} for yourself, or join a team that has: nothing here can reach it`);
    }
  }
  if (teamId) await requireTeamMembership(ctx, userId, teamId);
  // The workspace must hold a connection that reaches the container: a row for
  // a repository its installations do not cover would never pull, and would
  // still be the row another workspace's webhooks are matched to.
  if (!(await connectionReaches(ctx, args.provider, teamId, userId, args.external_id))) {
    forbidden(`Forbidden: no ${args.provider} connection in this workspace reaches ${args.external_id}`);
  }

  const db = await createDataContext(ctx, {
    userId,
    ...(teamId ? { workspace: "team" as const, team_id: teamId } : { workspace: "personal" as const }),
  });

  if (!project) {
    // No project named: the imported container gets one of its own, so the
    // tasks land somewhere a person can find them (S1.3).
    const projectId = await db.insert("projects", {
      short_id: await mintProjectShortId(ctx, now),
      title: args.name,
      description: `Imported from ${args.provider}`,
      status: "active",
    } as any);
    project = await ctx.db.get(projectId);
  } else {
    const key = await resolveWorkspaceKey(ctx, project);
    if (key !== db.workspaceKey) forbidden("Forbidden: project is in another workspace");
  }

  const id = await ctx.db.insert("issue_sync_sources", {
    provider: args.provider,
    kind: args.kind,
    external_id: args.external_id,
    external_key: args.external_key,
    name: args.name,
    url: args.url,
    project_id: project!._id,
    user_id: userId,
    team_id: teamId,
    workspace: db.workspaceKey,
    status: "active",
    delegate_label: args.delegate_label ?? "agent",
    delegate_assignee: args.delegate_assignee,
    auto_spawn: args.auto_spawn ?? false,
    push_new_tasks: args.push_new_tasks ?? false,
    created_at: now,
    updated_at: now,
  } as any);

  await ctx.scheduler.runAfter(0, internal.issueSync.importSource, { source_id: id });
  return { id, project_id: project!._id, existing: false };
}

const updateSourceArgs = {
  status: v.optional(v.union(v.literal("active"), v.literal("paused"))),
  delegate_label: v.optional(v.string()),
  delegate_assignee: v.optional(v.string()),
  auto_spawn: v.optional(v.boolean()),
  spawn_isolated: v.optional(v.boolean()),
  device: v.optional(v.string()),
  definition: v.optional(v.string()),
  push_new_tasks: v.optional(v.boolean()),
};

async function updateSourceFor(ctx: any, userId: Id<"users">, id: Id<"issue_sync_sources">, args: any) {
  const source = await requireSource(ctx, userId, id);
  if (args.definition !== undefined && String(source.user_id) !== String(userId)) {
    forbidden("Forbidden: only the source's owner can set its agent definition");
  }
  const patch: Record<string, any> = { updated_at: Date.now() };
  for (const key of ["status", "delegate_label", "delegate_assignee", "auto_spawn", "spawn_isolated", "push_new_tasks"]) {
    if (args[key] !== undefined) patch[key] = args[key];
  }
  if (args.device !== undefined) {
    patch.spawn_device = args.device.trim() ? await resolveTaskSpawnDevice(ctx, source.user_id, args.device) : undefined;
  }
  if (args.definition !== undefined) patch.spawn_definition = args.definition.trim() || undefined;
  // Resuming a paused or errored source clears the error that parked it.
  if (args.status === "active") patch.last_error = undefined;
  if (args.status === "paused") patch.import_wait = undefined;   // a pause ends the waiting chain: its continuation finds none and stops
  await ctx.db.patch(id, patch);
  return { success: true };
}

/**
 * Drop the source. Imported tasks stay: they carry our comments, sessions and
 * history. They keep `external` (so the identifier and link still render) and
 * lose only `source_id`, which is what stops the reconcile from touching them.
 */
async function removeSourceFor(ctx: any, userId: Id<"users">, id: Id<"issue_sync_sources">) {
  const source = await requireSource(ctx, userId, id);
  const tasks = await ctx.db
    .query("tasks")
    .withIndex("by_project_id", (q: any) => q.eq("project_id", source.project_id))
    .collect();
  for (const task of tasks) {
    if (task.external?.source_id && String(task.external.source_id) === String(id)) {
      await patchExternal(ctx, task._id, { ...task.external, source_id: undefined }); // the digests stay with the task: the source may be added again
    }
  }
  await ctx.db.delete(id);
  // A project the import minted for itself and never filled is clutter once
  // the source goes; a project with anything in it stays.
  const project = await ctx.db.get(source.project_id);
  if (project && await isEmptyImportedProject(ctx, project)) await ctx.db.delete(project._id);
  return { success: true };
}

/**
 * Delete the projects an import minted and later orphaned: no source points
 * at them and nothing was ever filed in them. A source removed before this
 * rule existed left one behind, and a second project with the source's name
 * makes `--project "<name>"` ambiguous for everyone.
 */
export const pruneOrphanImportedProjects = internalMutation({
  args: { dry_run: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const removed: string[] = [];
    for (const project of await ctx.db.query("projects").collect()) {
      if (!(project as any).description?.startsWith("Imported from ")) continue;
      const source = await ctx.db
        .query("issue_sync_sources")
        .withIndex("by_project", (q: any) => q.eq("project_id", project._id))
        .first();
      if (source || !(await isEmptyImportedProject(ctx, project))) continue;
      removed.push(`${project.short_id ?? project._id} ${project.title}`);
      if (!args.dry_run) await ctx.db.delete(project._id);
    }
    return { removed };
  },
});

/** The teams and projects, or repos, this workspace's connection can import (S9). */
async function remoteCandidatesFor(
  ctx: any,
  provider: string,
  teamId: Id<"teams"> | undefined,
  userId: Id<"users">,
): Promise<Array<{ kind: string; external_id: string; external_key?: string; name: string; url?: string }>> {
  return await adapterFor(provider).listCandidates(ctx, { teamId, userId });
}

/** The workspace an action should read a connection from, when none was named. */
export const resolveActor = internalQuery({
  args: { user_id: v.id("users"), team_id: v.optional(v.id("teams")) },
  handler: async (ctx, args) => {
    if (args.team_id) {
      await requireTeamMembership(ctx, args.user_id, args.team_id);
      return { user_id: args.user_id, team_id: args.team_id };
    }
    // A read may default: the team the caller is working in, counted only with a live membership.
    return { user_id: args.user_id, team_id: (await activeTeamMembershipFor(ctx, args.user_id))?.teamId };
  },
});

/** CLI actions carry a token, not an identity; this is where it becomes one. */
export const userForToken = internalQuery({
  args: { api_token: v.string() },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token);
    return auth ? { user_id: auth.userId } : null;
  },
});

/* ---------------- Sources: web API (S9) ---------------- */

export const listSources = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    return await listSourcesFor(ctx, userId);
  },
});

/** Linear teams + projects, or GitHub repos, the connection can import. */
export const listRemoteCandidates = action({
  args: { provider: issueProviderValidator, team_id: v.optional(v.id("teams")) },
  handler: async (ctx, args): Promise<Array<Record<string, any>>> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const actor: any = await ctx.runQuery(internal.issueSync.resolveActor, {
      user_id: userId,
      team_id: args.team_id,
    });
    return await remoteCandidatesFor(ctx, args.provider, actor.team_id, userId);
  },
});

export const addSource = mutation({
  args: {
    provider: issueProviderValidator,
    kind: issueSyncSourceKindValidator,
    external_id: v.string(),
    external_key: v.optional(v.string()),
    name: v.string(),
    url: v.optional(v.string()),
    project_id: v.optional(v.id("projects")),   // absent = create a project named after the source
    team_id: v.optional(v.id("teams")),
    delegate_label: v.optional(v.string()),
    delegate_assignee: v.optional(v.string()),
    auto_spawn: v.optional(v.boolean()),
    push_new_tasks: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");
    return await addSourceFor(ctx, userId, args);
  },
});

export const updateSource = mutation({
  args: { id: v.id("issue_sync_sources"), ...updateSourceArgs },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");
    return await updateSourceFor(ctx, userId, args.id, args);
  },
});

export const removeSource = mutation({
  args: { id: v.id("issue_sync_sources") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");
    return await removeSourceFor(ctx, userId, args.id);
  },
});

export const syncNow = action({
  args: { id: v.id("issue_sync_sources") },
  handler: async (ctx, args): Promise<{ applied?: number; error?: string }> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");
    await ctx.runQuery(internal.issueSync.assertSourceAccess, { user_id: userId, id: args.id });
    return await ctx.runAction(internal.issueSync.importSource, { source_id: args.id });
  },
});

export const assertSourceAccess = internalQuery({
  args: { user_id: v.id("users"), id: v.id("issue_sync_sources") },
  handler: async (ctx, args) => {
    await requireSource(ctx, args.user_id, args.id);
    return { ok: true };
  },
});

/* ---------------- Sources: CLI API (S10) ---------------- */

export const cliListSources = query({
  args: { api_token: v.string() },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) throw new Error("Unauthorized");
    return await listSourcesFor(ctx, auth.userId);
  },
});

export const cliAddSource = mutation({
  args: {
    api_token: v.string(),
    provider: issueProviderValidator,
    kind: issueSyncSourceKindValidator,
    external_id: v.string(),
    external_key: v.optional(v.string()),
    name: v.string(),
    url: v.optional(v.string()),
    project_id: v.optional(v.id("projects")),
    team_id: v.optional(v.id("teams")),
    delegate_label: v.optional(v.string()),
    delegate_assignee: v.optional(v.string()),
    auto_spawn: v.optional(v.boolean()),
    push_new_tasks: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) throw new Error("Unauthorized");
    return await addSourceFor(ctx, auth.userId, args);
  },
});

export const cliUpdateSource = mutation({
  args: { api_token: v.string(), id: v.id("issue_sync_sources"), ...updateSourceArgs },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) throw new Error("Unauthorized");
    return await updateSourceFor(ctx, auth.userId, args.id, args);
  },
});

export const cliRemoveSource = mutation({
  args: { api_token: v.string(), id: v.id("issue_sync_sources") },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) throw new Error("Unauthorized");
    return await removeSourceFor(ctx, auth.userId, args.id);
  },
});

export const cliSyncNow = action({
  args: { api_token: v.string(), id: v.id("issue_sync_sources") },
  handler: async (ctx, args): Promise<{ applied?: number; error?: string }> => {
    const actor: any = await ctx.runQuery(internal.issueSync.userForToken, { api_token: args.api_token });
    if (!actor) throw new Error("Unauthorized");
    await ctx.runQuery(internal.issueSync.assertSourceAccess, { user_id: actor.user_id, id: args.id });
    return await ctx.runAction(internal.issueSync.importSource, { source_id: args.id });
  },
});

export const cliListRemoteCandidates = action({
  args: { api_token: v.string(), provider: issueProviderValidator, team_id: v.optional(v.id("teams")) },
  handler: async (ctx, args): Promise<Array<Record<string, any>>> => {
    const actor: any = await ctx.runQuery(internal.issueSync.userForToken, { api_token: args.api_token });
    if (!actor) throw new Error("Unauthorized");
    const resolved: any = await ctx.runQuery(internal.issueSync.resolveActor, {
      user_id: actor.user_id,
      team_id: args.team_id,
    });
    return await remoteCandidatesFor(ctx, args.provider, resolved.team_id, actor.user_id);
  },
});

/* ---------------- Internal lookups shared with tasks.ts / http.ts ---------------- */

