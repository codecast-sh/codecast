// GitHub webhook ingestion.
//
// One route stores every delivery (http.ts), and this file turns deliveries
// into codecast state: pull request rows that mirror what GitHub knows, review
// and check history, commits linked back to the sessions that wrote them, one
// git_event per thing that happened, and a wake for the session shepherding the
// pull request.
//
// Three rules hold the whole file together:
//   • Every processor patches a pull request through prShepherd.patchPullRequest,
//     so the folded fields (checks_state, shepherd_state, the session card's
//     pr_status) can never disagree with the raw ones.
//   • Every processor records its event through gitEvents.recordGitEvent with a
//     dedupe key, so a redelivery costs nothing.
//   • Every stored delivery ends up processed, whether or not anything handled
//     it. An unhandled row left unprocessed sits in the unprocessed queue
//     forever and every catch-up sweep pays for it again.

import { fitWebhookPayload } from "./lib/webhookPayload";
import { noteDeletedOnGithub, wasDeletedOnGithub } from "./lib/githubDeletedComments";
import { recordLanded, releaseHeld } from "./lib/taskLanded";
import { noPushLanding, recordBranchHead, recordPushLanded } from "./lib/codeChangeLanded";
import { pageRoom } from "./lib/pageBudget";
import { tasksOnBranch } from "./lib/unlandedChange";
import { v } from "convex/values";
import { githubTokenFor } from "./lib/sealedPlaces";
import { scheduleTriggerMatch } from "./lib/triggerMatch";
import { internalMutation, internalAction, internalQuery } from "./functions";
import { internal, api } from "./_generated/api";
import { enqueueFromWebhook } from "./ciLeases";
import { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { resolveActorUserIdForTeam } from "./pull_requests";
import { authorFieldsToWrite, authorFromPayloadUser } from "./lib/pullRequestAuthorFields";
import { recordExternalEvent } from "./externalEvents";
import { recordCiRun, type CiRun } from "./ingest";
import { JUDGING_TIMEOUT_MS, noteCiWorkflow, noteMainCiRun, notePayload } from "./mainRed";
import { liftEndedPauses } from "./deployRollback";
import { checkSuiteCi, deploymentStatusEventOf, recordCommitCi, recordGithubDeployStatus, noteWorkflowRunDeploy, kickAutoDeploy, mainPlaceOf, stampMainOrder, statusEventOf, workflowRunCi } from "./deployTargetsCi";
import { markCommitDirty } from "./lib/changesDirty";
import { claimDrain, releaseDrain, renewDrain } from "./lib/drainMarker";
import { parseReleaseTag } from "@codecast/shared/changes";
import {
  patchPullRequest,
  firePrTrigger as fireTrigger,
  recomputeReviewDecision,
  wakeShepherd,
  ensureShepherdTask,
  scheduleMergeStateRefreshes,
} from "./prShepherd";
import { scheduleBaseSweep } from "./prBaseSweep";
import {
  type CheckEntry,
  commitRecordedBy,
  commitUrl,
  conversationFromSessionTrailer,
  linkableSessionsOnBranch,
  type LinkScope,
  extractTaskShortIds,
  prUrl,
  resolveTaskLinks,
  normalizeRepository,
  prByNumber,
  resolveTaskLinksFromText,
  shortSha,
} from "./lib/gitRefs";
import { committedSessionIds } from "./lib/prSessions";
import { prsForSha } from "./lib/prParts";
import { endWasHeard, landMerged, pullRequestEnded } from "./lib/pullRequestEnded";
import { postApprovalFromAction, repostOnJudgesPush, scheduleApprovalPost } from "./lib/changeApprovalRows";
import { anchorFromDiffHunk } from "@codecast/shared/comments";
import { mayWakeShepherd } from "./lib/prWakeAuthor";
import { newestRows } from "./lib/prWakeContext";
import { githubIdOf, storePageComment } from "./lib/prPageComments";
import { autoMergeFrom, autoMergeValidator, mapReviewState, prMetadataFrom, pushTime } from "./githubPrPayload";
import { arrivedAt, isOlderText, landedBy, lateMadeAt } from "./lib/lateNews";
import { type Actor, isFailingCheck, tellFailure, tellGreen, tellHeardBefore } from "./lib/checksGreen";
import { countFailedTry, githubProcessorOf, READ_CHARS, READ_ROWS } from "./lib/githubProcessors";
import { releaseWaiting, waitsForPull } from "./lib/waitsForPull";
import { headReadSince, hearNews, keepCheck, newsOf, noteNews, noteThreadOf, pruneNews, pullNews, threadHeardOf } from "./lib/githubNews";
import { isSyntheticSuite, upsertCheck } from "./lib/checkEntries";

export { autoMergeFrom, mapReviewState, prMetadataFrom };

const MERGE_STATE_DELAY_MS = 15 * 1000;
// Long enough that a run of pushes to a base branch coalesces into the last
// push's sweep: an earlier sweep sees the branch has moved and stands down.
const BASE_PUSH_SWEEP_DELAY_MS = 45 * 1000;
// A finished check changes whether GitHub will let the branch merge, but it
// recomputes mergeable_state lazily: until something asks, the PR reads
// "unstable" and `cast pr show` disagrees with itself. Asking shortly after the
// checks settle is what closes that gap.
const CHECK_MERGE_STATE_DELAY_MS = 10 * 1000;
// How long a review's webhook wake waits for codecast's own delivery of the
// same review to the owning session (reviews.deliverSubmittedReview).
const DIRECT_DELIVERY_GRACE_MS = 20 * 1000;

// Event kinds some processor consumes. A delivery of any other kind is stored
// for the record and marked processed on the spot.
const HANDLED_EVENT_TYPES = new Set([
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
  "push",
  "check_run",
  "check_suite",
  "status",
  "issues",
  "issue_comment",
  "pull_request_review_thread",
  "workflow_run",
  "deployment_status",
]);

// A run on a default branch that was cancelled (a newer push superseded it),
// skipped or left waiting says nothing about whether the branch is green.
const CI_SILENT_CONCLUSIONS = new Set(["cancelled", "skipped", "neutral", "stale", "action_required"]);

/**
 * A finished workflow run on its repository's own default branch, as the
 * github-ci source takes it (external-data.md X7), or null for anything else:
 * a run still going, a silent conclusion, another branch, and every pull
 * request run. A pull request opened from a fork's `main` reports head_branch
 * `main` too, so the triggering event and the head repository both have to
 * say this is the branch itself.
 */
export function defaultBranchCiRun(payload: any): Omit<CiRun, "team_id"> | null {
  const run = payload?.workflow_run;
  const repository: string | undefined = normalizeRepository(payload?.repository?.full_name);
  const defaultBranch: string | undefined = payload?.repository?.default_branch;
  if (!run || !repository || !defaultBranch || run.status !== "completed") return null;
  if (run.head_branch !== defaultBranch || String(run.event ?? "").startsWith("pull_request")) return null;
  const headRepository = normalizeRepository(run.head_repository?.full_name);
  if (headRepository && headRepository !== repository) return null;
  const conclusion: string | undefined = run.conclusion ?? undefined;
  if (!conclusion || CI_SILENT_CONCLUSIONS.has(conclusion)) return null;
  // The workflow's own name, never the run's: a workflow with a run-name
  // (`Deploy <sha> for <actor>`) reports it as the run's name, which would make
  // every run a group of its own that no later run can turn green.
  const workflow: string | undefined = payload?.workflow?.name ?? run.name ?? run.path;
  if (!workflow) return null;
  const started = Date.parse(run.run_started_at ?? run.created_at ?? "");
  const finished = Date.parse(run.updated_at ?? "");
  const duration = Number.isFinite(started) && Number.isFinite(finished) && finished >= started ? finished - started : undefined;
  return {
    repository,
    workflow,
    ok: !isFailingCheck({ status: "completed", conclusion }),
    conclusion,
    at: Number.isFinite(started) ? started : Date.now(),
    url: run.html_url ?? undefined,
    sha: run.head_sha ?? undefined,
    branch: defaultBranch,
    run_id: run.id != null ? String(run.id) : undefined,
    ...(duration !== undefined ? { duration_ms: duration } : {}),
  };
}

function actorFrom(payload: any): { actor_login?: string; actor_avatar_url?: string } {
  const sender = payload?.sender ?? payload?.comment?.user ?? payload?.review?.user;
  return { actor_login: sender?.login, actor_avatar_url: sender?.avatar_url };
}

import { resolveTeamForRepository } from "./lib/repoTeam";
import { syncPRCommits } from "./lib/prCommitsSync";
import { installationTokenForPR } from "./lib/prAppAccess";
import type { MappedPull } from "./githubApi";
import { openedPullNow } from "./lib/openedPull";
import { makePermanent } from "./lib/accessKeys";
import { prCommentToken } from "./lib/prCommentAuthor";
import { changeForPull } from "./lib/codeChangePull";
export { resolveTeamForRepository };

/** The triggering event recorded for a check suite, if its workflow_run reached us. */
async function checkSuiteEvent(ctx: any, repository: string, suiteId: string | undefined): Promise<string | undefined> {
  if (!suiteId) return undefined;
  const row = await ctx.db
    .query("github_check_suites")
    .withIndex("by_repository_suite", (q: any) => q.eq("repository", repository).eq("suite_id", suiteId))
    .first();
  return row?.event ?? undefined;
}

export const storeWebhookEvent = internalMutation({
  args: {
    delivery_id: v.string(),
    event_type: v.string(),
    action: v.optional(v.string()),
    payload: v.string(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("github_webhook_events")
      .withIndex("by_delivery_id", (q) => q.eq("delivery_id", args.delivery_id))
      .first();

    if (existing) {
      return { success: true, duplicate: true };
    }

    let payload: any = null;
    try {
      payload = JSON.parse(args.payload);
    } catch {}
    const repository: string | undefined = normalizeRepository(payload?.repository?.full_name);

    const handled = HANDLED_EVENT_TYPES.has(args.event_type);
    const ciRepository = CI_EVENT_TYPES.has(args.event_type) ? repository : undefined;
    if (ciRepository && await claimDrain(ctx, ciDrainKey(ciRepository), { staleMs: CI_DRAIN_STALE_MS })) {
      await ctx.scheduler.runAfter(CI_DRAIN_DELAY_MS, internal.githubWebhooks.drainCiEvents, { repository: ciRepository });
    }
    const stored = fitWebhookPayload(args.payload);
    if (stored !== args.payload) {
      console.warn(`[githubWebhooks] ${args.event_type} ${args.delivery_id}: payload of ${args.payload.length} chars shortened to ${stored.length} to fit a document`);
    }
    const about = newsOf(args.event_type, payload)?.about;
    const eventId = await ctx.db.insert("github_webhook_events", {
      delivery_id: args.delivery_id,
      event_type: args.event_type,
      action: args.action,
      payload: stored,
      processed: !handled,
      created_at: Date.now(),
      ...(ciRepository ? { ci_repository: ciRepository } : {}),
      ...(about ? { about } : {}),
    });
    const prNumber: number | undefined = payload?.pull_request?.number ?? payload?.issue?.number;

    // Its processor. One whose job does not start in time is run by lateWebhooks.sweep.
    const processor = githubProcessorOf(args.event_type, args.action);
    if (processor) void ctx.scheduler.runAfter(0, processor.fn, { event_id: eventId });

    // Issue sync (docs/architecture/issue-sync.md S6). Deliberately its own
    // statement rather than another arm of the chain above: that chain is the
    // pull-request pipeline, and an issue is a task's twin, not a PR event.
    //
    // GitHub sends PR comments as `issue_comment` too, told apart only by
    // `issue.pull_request` being present. Those belong to the review pipeline
    // (handleIssueCommentCreated), so only a comment on a REAL issue is handed
    // to issue sync. Both consumers see the same row, so issueSync's handler
    // must not assume it is the one that flips `processed`.
    if (args.event_type === "issues") {
      void ctx.scheduler.runAfter(0, internal.issueSync.onGithubIssue, { event_id: eventId });
    } else if (args.event_type === "issue_comment" && payload?.issue && !payload.issue.pull_request) {
      void ctx.scheduler.runAfter(0, internal.issueSync.onGithubIssueComment, { event_id: eventId });
    }

    // The raw GitHub shorthands ("pull_request" + action), kept working for
    // triggers armed before the derived names existed. The team comes from the
    // installation that sent the delivery, so these are scoped like the derived
    // events; a repository we have no installation for resolves to nothing and
    // matches as it always did.
    const teamId = repository ? ((await resolveTeamForRepository(ctx, repository)) ?? undefined) : undefined;
    await scheduleTriggerMatch(ctx, {
      event_type: args.event_type,
      action: args.action,
      repository,
      pr_number: prNumber,
      team_id: teamId,
    });

    // Our own CI pool's queue (ciLeases.ts): a push to the pool's branch, or a pull request head, waits for a host
    // here even while every pool host is asleep. One index read for a repository without a pool.
    if (args.event_type === "push" || args.event_type === "pull_request") {
      await enqueueFromWebhook(ctx, args.event_type, args.action, payload, teamId ?? null);
    }

    return { success: true, duplicate: false };
  },
});

// ── Pull requests ──

/** The team an unknown pull request goes to; null when it is stored already or its repository has no team. */
export const teamForUnknownPR = internalQuery({
  args: { repository: v.string(), github_pr_id: v.number() },
  handler: async (ctx, args): Promise<Id<"teams"> | null> => {
    const known = await ctx.db
      .query("pull_requests")
      .withIndex("by_github_pr_id", (q) => q.eq("github_pr_id", args.github_pr_id))
      .first();
    return known ? null : await resolveTeamForRepository(ctx, args.repository);
  },
});

const LATE_OPENED_ATTEMPTS = 5;

/**
 * GitHub did not say how a late `opened` stands. The delivery leaves the unprocessed queue at once, where enough of
 * them would hide every comment from processCommentWebhooks, and is tried again on its own. After the last try it is
 * deleted: nothing of it was kept, so githubMissedDeliveries must find it missing and offer it again, as it would
 * not for a stored one.
 */
export const openedUnanswered = internalMutation({
  args: { event_id: v.id("github_webhook_events"), attempt: v.number() },
  handler: async (ctx, args): Promise<void> => {
    // The job and the late sweep can both have asked GitHub: the first one's retries stand for both.
    if (args.attempt === 1 && (await ctx.db.get(args.event_id))?.processed) return;
    if (args.attempt >= LATE_OPENED_ATTEMPTS) return await ctx.db.delete(args.event_id);
    await ctx.db.patch(args.event_id, { processed: true });
    await ctx.scheduler.runAfter(args.attempt * 60_000, internal.githubWebhooks.processPROpenedEvent, args);
  },
});

export const processPROpenedEvent = internalAction({
  args: {
    event_id: v.id("github_webhook_events"),
    attempt: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<{ success: boolean; reason?: string; comment_posted?: boolean; files_synced?: boolean }> => {
    const event = await ctx.runQuery(internal.githubWebhooks.getWebhookEvent, {
      event_id: args.event_id,
    });

    // A retry (openedUnanswered) is of a delivery already out of the queue.
    if (!event || (event.processed && !args.attempt)) {
      return { success: false, reason: "Event not found or already processed" };
    }

    const payload = JSON.parse(event.payload) as any;
    const pr = payload.pull_request;
    const repository = payload.repository;

    const repositoryFullName: string = normalizeRepository(repository.full_name);
    const prNumber: number = pr.number;

    let pull: MappedPull;
    try {
      pull = await openedPullNow(ctx, repositoryFullName, pr);
    } catch (error) {
      // Taking the delivery's word could leave a merged pull request open for good, so ask again rather than guess.
      const attempt = (args.attempt ?? 0) + 1;
      console.error(`[githubWebhooks] opened ${repositoryFullName}#${prNumber} is late and GitHub did not say how it stands (try ${attempt}):`, error);
      await ctx.runMutation(internal.githubWebhooks.openedUnanswered, { event_id: args.event_id, attempt });
      return { success: false, reason: "GitHub did not answer" };
    }

    const result = await ctx.runMutation(internal.githubWebhooks.matchPRToConversation, {
      event_id: args.event_id,
      ...(args.attempt ? { retry: true } : {}),
      repository: repositoryFullName,
      pr_number: prNumber,
      head_ref: pull.head_ref ?? pr.head.ref,
      head_repository: pr.head?.repo?.full_name ? normalizeRepository(pr.head.repo.full_name) : undefined,
      base_ref: pull.base_ref,
      default_branch: repository.default_branch,
      github_pr_id: pull.id,
      title: pull.title,
      body: pull.body,
      ...(pull.state === "open" ? {} : { ended: { state: pull.merged_at ? "merged" as const : "closed" as const, merged_at: pull.merged_at ?? undefined, closed_at: pull.closed_at ?? undefined, merge_commit_sha: pull.merge_commit_sha?.toLowerCase() } }),
      author_username: pull.author_login ?? "unknown",
      author_github_id: pull.author_github_id,
      author_avatar_url: pull.author_avatar_url,
      head_sha: pull.head_sha,
      base_sha: pull.base_sha,
      draft: pull.draft,
      requested_reviewers: pull.requested_reviewers,
      labels: pull.labels,
      assignees: pull.assignees,
      auto_merge: pull.auto_merge,
      created_at: pull.created_at ?? Date.now(),
      updated_at: pull.updated_at ?? Date.now(),
    });

    if (result.taken) return { success: false, reason: "Event not found or already processed" };

    await postApprovalFromAction(ctx, repositoryFullName, prNumber);

    let filesSynced = false;
    if (result.pr_id) {
      const row = await ctx.runQuery(internal.githubWebhooks.getPRByGithubId, { github_pr_id: pr.id });
      // The team's installation only: the session owners' token in `result` is for what their sessions post.
      const token = row ? await installationTokenForPR(ctx, row) : null;

      if (token) {
        try {
          const filesData = await ctx.runAction(internal.githubApi.getPRFiles, {
            repository: repositoryFullName,
            pr_number: prNumber,
            github_access_token: token,
          });

          await ctx.runMutation(internal.pull_requests.updatePRFiles, {
            pr_id: result.pr_id,
            files: filesData.files,
            additions: filesData.additions,
            deletions: filesData.deletions,
            changed_files: filesData.changed_files,
            commits_count: filesData.commits_count,
            base_ref: filesData.base_ref,
          });
          await syncPRCommits(ctx, result.pr_id, repositoryFullName, prNumber, token, pr.user?.id != null ? String(pr.user.id) : undefined);
          // Its commits name the sessions that made it, which an end heard with the `opened` could not know yet.
          if (row!.state !== "open") await ctx.scheduler.runAfter(0, (internal as any).prSessionClear.clearForClosedPr, { pr: row!._id });
          filesSynced = true;
        } catch (error) {
          console.error("Failed to fetch PR files:", error);
        }
      }
    }

    if (result.matched_conversation_id && result.pr_id) {
      const postResult: { posted: boolean; reason?: string } = await ctx.runMutation(internal.githubWebhooks.postPRCommentIfNeeded, {
        pr_id: result.pr_id,
        conversation_id: result.matched_conversation_id,
        repository: repositoryFullName,
        pr_number: prNumber,
      });

      return { success: true, comment_posted: postResult.posted, files_synced: filesSynced };
    }

    return { success: true, comment_posted: false, files_synced: filesSynced };
  },
});

/**
 * Hear a pull_request delivery. Each carries the whole pull request, and the newest one shuts out all older ones, so
 * whichever processor takes it writes all of `fields`, on every way out: what it left would be written by nothing (ct-120903).
 * `headKnown`: a read from GitHub since brought the head, base, draft and reviewers, so those are left out.
 */
async function hearPull(ctx: any, event: Doc<"github_webhook_events">, payload: any, existing: Doc<"pull_requests">) {
  const p = payload.pull_request;
  const news: { old: boolean; state?: string } = await hearNews(ctx, event, payload);
  const headKnown = await headReadSince(ctx, event, payload);
  const said: Record<string, any> = news.old ? {} : {
    title: p.title,
    body: p.body === undefined ? undefined : p.body ?? "",
    head_ref: p.head?.ref,
    base_ref: p.base?.ref,
    head_repository: p.head?.repo?.full_name ? normalizeRepository(p.head.repo.full_name) : undefined,
    ...(headKnown ? {} : { head_sha: p.head?.sha, base_sha: p.base?.sha, draft: p.draft, requested_reviewers: p.requested_reviewers?.map((r: any) => r.login) }),
    ...authorFromPayloadUser(p.user),
    ...prMetadataFrom(p),
    auto_merge: autoMergeFrom(p),
  };
  const fields = Object.fromEntries(Object.entries(said).filter(([, value]) => value !== undefined));
  const authorId = await resolveActorUserIdForTeam(ctx, existing.team_id, existing.author_github_username, p.user?.id ?? existing.author_github_id);
  const now = { ...existing, ...fields };
  // Read off the text as it stands, also for old news: a sync from GitHub brings a text and links no tasks.
  const links = await resolveTaskLinksFromText(ctx, { userId: authorId, teamId: existing.team_id }, now.title, now.body, now.head_ref);
  if (links.task_ids.length) fields.task_ids = links.task_ids;
  return { ...news, headKnown, links, fields, authorId };
}

/** The tasks a pull request no longer names, let go. */
const releaseDropped = (ctx: any, before: Doc<"pull_requests">, after: Doc<"pull_requests">) =>
  releaseHeld(ctx, (before.task_ids ?? []).filter((id) => !after.task_ids?.includes(id)));

export const processPRSynchronizeEvent = internalAction({
  args: {
    event_id: v.id("github_webhook_events"),
  },
  handler: async (ctx, args): Promise<{ success: boolean; reason?: string }> => {
    const event = await ctx.runQuery(internal.githubWebhooks.getWebhookEvent, {
      event_id: args.event_id,
    });

    if (!event || event.processed) {
      return { success: false, reason: "Event not found or already processed" };
    }

    const payload = JSON.parse(event.payload) as any;
    const pr = payload.pull_request;
    const repositoryFullName: string = normalizeRepository(payload.repository.full_name);
    const prNumber: number = pr.number;
    const githubPrId: number = pr.id;

    const prData = await ctx.runQuery(internal.githubWebhooks.getPRByGithubId, {
      github_pr_id: githubPrId,
    });

    if (!prData) {
      await ctx.runMutation(internal.githubWebhooks.markEventProcessed, { event_id: args.event_id });
      return { success: false, reason: "PR not found in database" };
    }

    // A new head commit invalidates every check that ran on the old one, so only
    // the new head's own stay rather than the old ones lingering green over new code.
    const applied = await ctx.runMutation(internal.githubWebhooks.applyPRSynchronize, {
      event_id: args.event_id,
      pr_id: prData._id,
      head_sha: pr.head?.sha,
      base_sha: pr.base?.sha,
      draft: !!pr.draft,
      ...authorFromPayloadUser(pr.user),
      actor_login: payload.sender?.login,
      actor_avatar_url: payload.sender?.avatar_url,
      happened_at: Date.parse(pr.updated_at) || undefined,
    });
    if (applied?.taken) return { success: false, reason: "Event not found or already processed" };
    if (applied?.old) return { success: true, reason: "A newer head is known" };
    await postApprovalFromAction(ctx, repositoryFullName, prNumber);

    const token = await installationTokenForPR(ctx, prData);

    if (!token) {
      await ctx.runMutation(internal.githubWebhooks.markEventProcessed, { event_id: args.event_id });
      return { success: false, reason: "GitHub App not available for this repository" };
    }

    try {
      const filesData = await ctx.runAction(internal.githubApi.getPRFiles, {
        repository: repositoryFullName,
        pr_number: prNumber,
        github_access_token: token,
      });

      await ctx.runMutation(internal.pull_requests.updatePRFiles, {
        pr_id: prData._id,
        files: filesData.files,
        additions: filesData.additions,
        deletions: filesData.deletions,
        changed_files: filesData.changed_files,
        commits_count: filesData.commits_count,
        base_ref: filesData.base_ref,
      });
      await syncPRCommits(ctx, prData._id, repositoryFullName, prNumber, token, pr.user?.id != null ? String(pr.user.id) : undefined);

      await ctx.runMutation(internal.githubWebhooks.markEventProcessed, { event_id: args.event_id });
      return { success: true };
    } catch (error) {
      console.error("Failed to sync PR files on synchronize:", error);
      await ctx.runMutation(internal.githubWebhooks.markEventProcessed, { event_id: args.event_id });
      return { success: false, reason: `Error: ${error}` };
    }
  },
});

export const applyPRSynchronize = internalMutation({
  args: {
    // The delivery it applies, marked processed in the same write: applied twice, it would be told twice.
    // Optional: an action started before this deploy sends none.
    event_id: v.optional(v.id("github_webhook_events")),
    pr_id: v.id("pull_requests"),
    head_sha: v.optional(v.string()),
    base_sha: v.optional(v.string()),
    draft: v.optional(v.boolean()),
    // The author as the payload names them, both or neither (authorFromPayloadUser).
    author_github_username: v.optional(v.string()),
    author_github_id: v.optional(v.string()),
    actor_login: v.optional(v.string()),
    actor_avatar_url: v.optional(v.string()),
    happened_at: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<{ ok: boolean; taken?: boolean; old?: boolean }> => {
    const event = args.event_id ? await ctx.db.get(args.event_id) : null;
    if (event?.processed) return { ok: false, taken: true };
    if (event) await ctx.db.patch(event._id, { processed: true });
    const held = await ctx.db.get(args.pr_id);
    if (!held) return { ok: false };
    const payload = event && parsePayload(event);
    const said = event && (await hearPull(ctx, event, payload, held));
    const passedOver = !!said && (said.old || said.headKnown) && held.head_sha !== args.head_sha;
    if (passedOver) {
      const kept = await patchPullRequest(ctx, args.pr_id, said.fields);
      if (kept) await releaseDropped(ctx, held, kept.pr);
      // Pushed over since. GitHub is asked for the head all the same, should its times ever mislead.
      await ctx.scheduler.runAfter(MERGE_STATE_DELAY_MS, internal.prShepherd.refreshMergeState, { pr_id: args.pr_id, attempt: 0 });
      return { ok: false, old: true };
    }
    // Newer news may have brought this head already (an edit, a merge): the push is still told, and its files read.
    const result = await patchPullRequest(ctx, args.pr_id, {
      ...(said ? said.fields : {
        head_sha: args.head_sha,
        base_sha: args.base_sha,
        draft: args.draft,
        ...(args.author_github_username && args.author_github_id ? { author_github_username: args.author_github_username, author_github_id: args.author_github_id } : {}),
      }),
    });
    if (!result) return { ok: false };
    const pr = result.pr;
    await releaseDropped(ctx, held, pr);

    await recordExternalEvent(ctx, {
      source: "github",
      team_id: pr.team_id,
      repository: pr.repository,
      kind: "pr_synchronize",
      actor_login: args.actor_login,
      actor_avatar_url: args.actor_avatar_url,
      title: `PR #${pr.number} updated to ${shortSha(args.head_sha)}`,
      url: prUrl(pr.repository, pr.number),
      sha: args.head_sha,
      branch: pr.head_ref,
      pr_id: pr._id,
      pr_number: pr.number,
      conversation_id: pr.shepherd_conversation_id,
      task_ids: pr.task_ids,
      meta: { head_ref: pr.head_ref, base_ref: pr.base_ref },
      dedupe_key: `pr_synchronize:${pr._id}:${args.head_sha ?? ""}`,
      happened_at: args.happened_at,
    });

    await fireTrigger(ctx, "pr_synchronize", pr);
    await tellHeardBefore(ctx, pr);
    // GitHub recomputes mergeability lazily after a push, so ask a little later.
    await ctx.scheduler.runAfter(MERGE_STATE_DELAY_MS, internal.prShepherd.refreshMergeState, {
      pr_id: pr._id,
      attempt: 0,
    });
    return { ok: true };
  },
});

export const processPRClosedEvent = internalMutation({
  args: {
    event_id: v.id("github_webhook_events"),
  },
  handler: async (ctx, args): Promise<{ success: boolean; reason?: string }> => {
    const event = await ctx.db.get(args.event_id);
    if (!event) return { success: false, reason: "Event not found" };
    if (event.processed) return { success: false, reason: "Already processed" };

    const payload = JSON.parse(event.payload) as any;
    const prPayload = payload.pull_request;
    const merged: boolean = !!prPayload.merged;
    const mergedAt: string | null = prPayload.merged_at;
    const closedAt: string | null = prPayload.closed_at;

    const existing = await ctx.db
      .query("pull_requests")
      .withIndex("by_github_pr_id", (q) => q.eq("github_pr_id", prPayload.id))
      .first();

    if (!existing) {
      await ctx.db.patch(args.event_id, { processed: true });
      return { success: false, reason: "PR not found in database" };
    }
    // A merge is final. A close is not: one from before a reopening, or before the merge, changes nothing.
    const said = await hearPull(ctx, event, payload, existing);
    const movedOn = !merged && (existing.state === "merged" || (said.old && said.state !== "closed"));
    // A late `opened` found this end on GitHub before its own delivery was handled.
    if (movedOn || (existing.state === (merged ? "merged" : "closed") && (await endWasHeard(ctx, existing)))) {
      await ctx.db.patch(args.event_id, { processed: true });
      const kept = await patchPullRequest(ctx, existing._id, said.fields);
      if (kept) await releaseDropped(ctx, existing, kept.pr);
      return { success: true, ...(movedOn ? { reason: "It has moved on" } : {}) };
    }

    const base = said.fields.base_ref ?? existing.base_ref;
    const result = await patchPullRequest(ctx, existing._id, {
      ...said.fields,
      state: merged ? "merged" : "closed",
      merged_off_main: merged && base !== payload.repository?.default_branch ? true : undefined,
      merged_at: mergedAt ? new Date(mergedAt).getTime() : undefined,
      closed_at: closedAt ? new Date(closedAt).getTime() : Date.now(),
      ...(merged && prPayload.merge_commit_sha ? { merge_commit_sha: String(prPayload.merge_commit_sha).toLowerCase() } : {}),
    });
    if (!result) {
      await ctx.db.patch(args.event_id, { processed: true });
      return { success: false, reason: "PR vanished" };
    }
    await releaseDropped(ctx, existing, result.pr);
    await pullRequestEnded(ctx, result.pr, {
      previousState: existing.state,
      defaultBranch: payload.repository?.default_branch,
      actor: actorFrom(payload),
      authorGithubId: prPayload.user?.id,
      mergedBy: prPayload.merged_by?.login ? String(prPayload.merged_by.login) : undefined,
      head: prPayload.head?.sha,
    });

    await ctx.db.patch(args.event_id, { processed: true });
    return { success: true };
  },
});

/**
 * Everything else a pull request can do: reopened, edited, marked ready or
 * back to draft, reviewers requested or withdrawn. None of it needs a call to
 * GitHub, so it is one mutation.
 */
export const processPRMetaEvent = internalMutation({
  args: {
    event_id: v.id("github_webhook_events"),
  },
  handler: async (ctx, args) => {
    const event = await ctx.db.get(args.event_id);
    if (!event) return { success: false };
    if (event.processed) return { success: false };
    await ctx.db.patch(args.event_id, { processed: true });

    const payload = JSON.parse(event.payload) as any;
    const prPayload = payload.pull_request;
    if (!prPayload) return { success: false };

    const existing = await ctx.db
      .query("pull_requests")
      .withIndex("by_github_pr_id", (q) => q.eq("github_pr_id", prPayload.id))
      .first();
    if (!existing) return { success: false, reason: "PR not found in database" };

    const action = event.action ?? "";
    // Older than what we hold: the row stays as it is, and what happened is still told where it holds.
    const { links, fields: patch, authorId, ...news } = await hearPull(ctx, event, payload, existing);
    const ended = action === "reopened" && (existing.state === "merged" || (news.old && news.state !== "open"));
    if (action === "reopened" && !ended) {
      patch.state = "open";
      patch.closed_at = undefined;
    }

    const result = await patchPullRequest(ctx, existing._id, patch);
    if (!result) return { success: false };
    const pr = result.pr;
    if (ended) {
      await releaseDropped(ctx, existing, pr);
      return { success: true, reason: "It has ended since" };
    }
    // Opened before this workspace followed the repository, it may have no code change yet.
    if (action === "reopened") await changeForPull(ctx, pr, authorId ?? null, { default_branch: payload.repository?.default_branch });
    await scheduleApprovalPost(ctx, pr.repository, pr.number);

    const kind =
      action === "reopened" ? "pr_reopened"
      : action === "ready_for_review" ? "pr_ready_for_review"
      : action === "converted_to_draft" ? "pr_draft"
      : action === "review_requested" || action === "review_request_removed" ? "pr_review_requested"
      : "pr_edited";

    // GitHub names who was asked at the top of the delivery, not on the pull
    // request object.
    const requestedLogin = payload.requested_reviewer?.login ?? payload.requested_team?.name
      ?? prPayload.requested_reviewer?.login ?? prPayload.requested_team?.name;
    const labelName = payload.label?.name;
    const assigneeLogin = payload.assignee?.login;
    const title =
      action === "reopened" ? `Reopened PR #${pr.number}: ${pr.title}`
      : action === "ready_for_review" ? `PR #${pr.number} is ready for review`
      : action === "converted_to_draft" ? `PR #${pr.number} went back to draft`
      : action === "review_requested" ? `Review requested from ${requestedLogin ?? "a reviewer"} on PR #${pr.number}`
      : action === "review_request_removed" ? `Review request withdrawn on PR #${pr.number}`
      : action === "labeled" ? `PR #${pr.number} labeled ${labelName ?? ""}`.trim()
      : action === "unlabeled" ? `Label ${labelName ?? ""} removed from PR #${pr.number}`.replace("  ", " ")
      : action === "auto_merge_enabled" ? `Auto-merge turned on for PR #${pr.number}`
      : action === "auto_merge_disabled" ? `Auto-merge turned off for PR #${pr.number}`
      : action === "assigned" ? `PR #${pr.number} assigned to ${assigneeLogin ?? "someone"}`
      : action === "unassigned" ? `${assigneeLogin ?? "Someone"} unassigned from PR #${pr.number}`
      : `PR #${pr.number} edited`;

    await recordExternalEvent(ctx, {
      source: "github",
      team_id: pr.team_id,
      repository: pr.repository,
      kind,
      ...actorFrom(payload),
      title,
      url: prUrl(pr.repository, pr.number),
      sha: pr.head_sha,
      branch: pr.head_ref,
      pr_id: pr._id,
      pr_number: pr.number,
      conversation_id: pr.shepherd_conversation_id,
      task_ids: pr.task_ids,
      plan_ids: links.plan_ids,
      project_ids: links.project_ids,
      meta: { pr_state: pr.state, head_ref: pr.head_ref, base_ref: pr.base_ref },
      dedupe_key: `pr_meta:${pr._id}:${action}:${event.delivery_id}`,
      happened_at: Date.parse(prPayload.updated_at) || undefined,
    });
    // An edit can drop a task it held; the tasks it added are read off the event above.
    await releaseHeld(ctx, [...(existing.task_ids ?? []), ...(pr.task_ids ?? [])]);

    if (action === "reopened") {
      await fireTrigger(ctx, "pr_opened", pr);
      await tellHeardBefore(ctx, pr);
    }
    // Told only while it holds, when newer news or a read from GitHub since says how things stand. The row holds no teams.
    const known = news.old || news.headKnown;
    if (action === "ready_for_review" && !(known && pr.draft)) await fireTrigger(ctx, "pr_ready", pr);
    if (action === "review_requested" && !(known && payload.requested_reviewer && !pr.requested_reviewers?.includes(requestedLogin))) {
      await fireTrigger(ctx, "pr_review_requested", pr);
      await wakeShepherd(ctx, pr._id, "review_requested", requestedLogin ? `requested from ${requestedLogin}` : undefined);
    }

    return { success: true };
  },
});

// ── Reviews ──

export const processReviewEvent = internalMutation({
  args: {
    event_id: v.id("github_webhook_events"),
  },
  handler: async (ctx, args) => {
    const event = await ctx.db.get(args.event_id);
    if (!event) return { success: false };
    if (event.processed) return { success: false };
    await ctx.db.patch(args.event_id, { processed: true });

    const payload = JSON.parse(event.payload) as any;
    const review = payload.review;
    const prPayload = payload.pull_request;
    if (!review || !prPayload) return { success: false };

    const repository: string = normalizeRepository(payload.repository?.full_name ?? prPayload.base?.repo?.full_name);
    if (await waitsForPull(ctx, event, payload)) return { success: true, reason: "Waits for its pull request" };
    const pr = await prByNumber(ctx, repository, prPayload.number);
    if (!pr) return { success: false, reason: "PR not found in database" };

    const state = mapReviewState(review.state);
    const author: string = review.user?.login ?? "someone";
    const submittedAt = review.submitted_at ? new Date(review.submitted_at).getTime() : Date.now();

    const existing = await ctx.db
      .query("reviews")
      .withIndex("by_github_review_id", (q) => q.eq("github_review_id", review.id))
      .first();
    // A dismissal is final: any other state is this review's older news.
    if (existing?.state === "dismissed" && state !== "dismissed") return { success: true, reason: "Dismissed since" };
    const updatedAt = Date.parse(review.updated_at) || undefined;
    const arrived = arrivedAt(event);
    // Older than the text we hold: an edit that came late, or the first text.
    const older = event.action === "submitted" || isOlderText({ at: existing?.github_updated_at, arrived: existing?.github_arrived }, { at: updatedAt, arrived });
    const keeps = older && existing?.body !== undefined;
    const textTime = keeps ? {} : { github_updated_at: updatedAt, github_arrived: arrived };
    const body: string | undefined = keeps
      ? existing!.body
      : review.body ?? (event.action === "edited" ? "" : undefined);
    const changed = !existing || existing.state !== state || (existing.body ?? "") !== (body ?? "");

    if (existing) {
      await ctx.db.patch(existing._id, {
        state,
        body,
        ...textTime,
        submitted_at: submittedAt,
        commit_sha: review.commit_id,
        html_url: review.html_url,
        author_association: review.author_association ?? undefined,
      });
    } else {
      await ctx.db.insert("reviews", {
        pull_request_id: pr._id,
        author_github_username: author,
        author_association: review.author_association ?? undefined,
        github_review_id: review.id,
        commit_sha: review.commit_id,
        html_url: review.html_url,
        state,
        body,
        ...textTime,
        submitted_at: submittedAt,
      });
    }

    const decision = await recomputeReviewDecision(ctx, pr);
    const result = await patchPullRequest(ctx, pr._id, { review_decision: decision, ...authorFromPayloadUser(prPayload.user) });
    if (!result) return { success: false };
    const updated = result.pr;

    const stateWords =
      state === "approved" ? "approved"
      : state === "changes_requested" ? "requested changes"
      : "commented";

    await recordExternalEvent(ctx, {
      source: "github",
      team_id: updated.team_id,
      repository: updated.repository,
      kind: "pr_review",
      actor_login: author,
      actor_avatar_url: review.user?.avatar_url,
      title: `Review: ${stateWords} by ${author} on PR #${updated.number}`,
      summary: body ? body.slice(0, 400) : undefined,
      url: review.html_url ?? prUrl(updated.repository, updated.number),
      sha: review.commit_id,
      branch: updated.head_ref,
      pr_id: updated._id,
      pr_number: updated.number,
      conversation_id: updated.shepherd_conversation_id,
      task_ids: updated.task_ids,
      meta: { review_state: state },
      dedupe_key: `pr_review:${updated._id}:${review.id}:${event.action ?? "submitted"}`,
    });

    await fireTrigger(ctx, "pr_review", updated);
    if (state === "approved") await fireTrigger(ctx, "pr_approved", updated);
    if (state === "changes_requested") await fireTrigger(ctx, "pr_changes_requested", updated);

    const worthWaking = state === "changes_requested" || ((state === "commented" || state === "approved") && !!body?.trim());
    if (worthWaking && changed && event.action !== "dismissed" && await mayWakeShepherd(ctx, pr, review.user, review.author_association)) {
      const reason = state === "changes_requested" ? "changes_requested" : "review_submitted";
      const detail = `${author} ${stateWords}`;
      // A reviewer with a codecast account may have sent this review through
      // codecast, which hands it to the owning session itself and stamps the
      // row. This webhook can beat that stamp, so its wake waits a moment and
      // stands down if the session has already heard the review. Anyone else's
      // review wakes the session at once, as before.
      const viaCodecast = await ctx.db
        .query("users")
        .withIndex("by_github_username", (q) => q.eq("github_username", author))
        .first();
      if (viaCodecast && ctx.scheduler) {
        await ctx.scheduler.runAfter(DIRECT_DELIVERY_GRACE_MS, internal.prShepherd.wake, {
          pr_id: updated._id, reason, detail, unless_delivered_review: review.id,
        });
      } else {
        await wakeShepherd(ctx, updated._id, reason, detail);
      }
    }

    return { success: true };
  },
});

// ── Review comments ──

/**
 * Take one inbound review comment into the code comment table.
 *
 * Shared by the immediate processor and the catch-up sweep, so both paths
 * produce the same rows, the same event and the same wake. Idempotent: a
 * comment we already hold (including one codecast itself posted, which stores
 * its GitHub id at mirror time) is skipped.
 */
async function ingestReviewComment(ctx: any, payload: any, arrived: number): Promise<boolean> {
  const comment = payload.comment;
  const pullRequest = payload.pull_request;
  if (!comment || !pullRequest) return false;

  // The legacy marker, from before mirrored comments stored their GitHub id.
  if (comment.body?.includes("codecast_comment_id:")) return false;

  const repository: string = normalizeRepository(payload.repository?.full_name ?? pullRequest.base?.repo?.full_name);
  const pr = await prByNumber(ctx, repository, pullRequest.number);
  if (!pr) return false;

  const existing = await ctx.db
    .query("review_comments")
    .withIndex("by_github_comment_id", (q: any) => q.eq("github_comment_id", comment.id))
    .first();
  if (existing || await wasDeletedOnGithub(ctx, comment.id)) return false;

  const rangeEnd: number | undefined = comment.line ?? comment.original_line;
  const rangeStart: number | undefined = comment.start_line ?? comment.original_start_line;

  // A note codecast just submitted in a review may echo back before its GitHub
  // id was recorded here. The same words on the same line of the same pull
  // request from a row GitHub has no id for is that note: adopt it.
  const twin = (await newestRows(ctx, "review_comments", pr._id)).rows
    .find((row: any) =>
      row.codecast_origin && !row.github_comment_id
      && row.file_path === comment.path && row.content === comment.body
      && row.line_number === (rangeStart ?? rangeEnd));
  const thread = await threadHeardOf(ctx, comment.id);
  if (twin) {
    await ctx.db.patch(twin._id, {
      ...thread,
      github_comment_id: comment.id,
      github_review_id: comment.pull_request_review_id ?? undefined,
      github_in_reply_to_id: comment.in_reply_to_id ?? undefined,
      html_url: comment.html_url,
      pending_review: undefined,
    });
    return false;
  }

  const commentId = await ctx.db.insert("review_comments", {
    pull_request_id: pr._id,
    repository,
    ref: comment.commit_id ?? pr.head_sha,
    github_comment_id: comment.id,
    github_review_id: comment.pull_request_review_id ?? undefined,
    github_in_reply_to_id: comment.in_reply_to_id ?? undefined,
    html_url: comment.html_url,
    file_path: comment.path,
    // One convention in both directions: line_number is where the range starts,
    // line_end where it ends. GitHub reports the opposite way round, naming the
    // END `line` and only adding `start_line` for a range, so a range used to
    // be stored with both ends set to the end.
    line_number: rangeStart ?? rangeEnd,
    line_end: rangeStart != null ? rangeEnd : undefined,
    side: comment.side,
    // GitHub's hunk ends at the commented line, which is enough to find the
    // passage again after a push moves it.
    anchor_lines: anchorFromDiffHunk(
      comment.diff_hunk,
      comment.side,
      rangeStart != null && rangeEnd != null ? rangeEnd - rangeStart + 1 : 1,
    ),
    content: comment.body,
    resolved: false,
    ...thread,
    created_at: new Date(comment.created_at).getTime(),
    updated_at: new Date(comment.updated_at).getTime(),
    github_edited_at: new Date(comment.updated_at).getTime(),
    github_arrived: arrived,
    author_github_username: comment.user?.login,
    author_github_id: githubIdOf(comment.user),
    author_association: comment.author_association ?? undefined,
    author_kind: "github" as const,
    author_avatar_url: comment.user?.avatar_url,
    conversation_id: pr.shepherd_conversation_id,
    codecast_origin: false,
  });

  const author = comment.user?.login ?? "someone";
  const anchor = rangeStart ?? rangeEnd;
  const span = rangeStart != null && rangeEnd !== rangeStart ? `-${rangeEnd}` : "";
  const where = comment.path ? `${comment.path}${anchor ? `:${anchor}${span}` : ""}` : "the pull request";

  await recordExternalEvent(ctx, {
    source: "github",
    team_id: pr.team_id,
    repository,
    kind: "pr_review_comment",
    actor_login: author,
    actor_avatar_url: comment.user?.avatar_url,
    title: `${author} commented on ${where} in PR #${pr.number}`,
    summary: String(comment.body ?? "").slice(0, 400),
    url: comment.html_url,
    sha: comment.commit_id ?? pr.head_sha,
    branch: pr.head_ref,
    pr_id: pr._id,
    pr_number: pr.number,
    comment_id: commentId,
    conversation_id: pr.shepherd_conversation_id,
    task_ids: pr.task_ids,
    meta: { file_path: comment.path, line_number: anchor, line_end: rangeStart != null ? rangeEnd : undefined },
    dedupe_key: `pr_review_comment:${comment.id}`,
  });

  if (!thread?.resolved && comment.body?.trim() && await mayWakeShepherd(ctx, pr, comment.user, comment.author_association)) {
    await wakeShepherd(ctx, pr._id, "review_comment_created", `${author} on ${where}`);
  }
  return true;
}

export const processReviewCommentEvent = internalMutation({
  args: {
    event_id: v.id("github_webhook_events"),
  },
  handler: async (ctx, args) => {
    const event = await ctx.db.get(args.event_id);
    if (!event) return { success: false };
    if (event.processed) return { success: false };

    const payload = JSON.parse(event.payload) as any;
    let handled = false;
    if (await waitsForPull(ctx, event, payload)) handled = false;
    else if (event.action === "created") handled = await ingestReviewComment(ctx, payload, arrivedAt(event));
    else if (event.action === "edited") handled = await handleCommentEdited(ctx, payload, arrivedAt(event));
    else if (event.action === "deleted") handled = await handleCommentDeleted(ctx, payload);

    await ctx.db.patch(args.event_id, { processed: true });
    return { success: true, handled };
  },
});

/**
 * A review thread was resolved or unresolved on GitHub.
 *
 * Resolution is the only part of a review conversation that lives purely in
 * GitHub's UI: nothing about a comment changes when someone clicks "Resolve".
 * Without this event a thread the reviewer already closed stays outstanding
 * here forever, and every later wake keeps asking the shepherd to answer it.
 *
 * The payload carries the whole thread, so every comment in it is marked at
 * once rather than inferring resolution from the one that happened to be last.
 */
export const processReviewThreadEvent = internalMutation({
  args: {
    event_id: v.id("github_webhook_events"),
  },
  handler: async (ctx, args) => {
    const event = await ctx.db.get(args.event_id);
    if (!event) return { success: false };
    if (event.processed) return { success: false };
    await ctx.db.patch(args.event_id, { processed: true });

    const payload = JSON.parse(event.payload) as any;
    const action: string = event.action ?? payload.action;
    if (action !== "resolved" && action !== "unresolved") return { success: true, skipped: true };
    if ((await hearNews(ctx, event, { ...payload, action })).old) return { success: true, skipped: true };

    const resolved = action === "resolved";
    const resolvedAt = resolved ? Date.now() : undefined;

    let marked = 0;
    for (const comment of payload.thread?.comments ?? []) {
      if (comment?.id == null) continue;
      const row = await ctx.db
        .query("review_comments")
        .withIndex("by_github_comment_id", (q: any) => q.eq("github_comment_id", comment.id))
        .first();
      if (!row) {
        await noteThreadOf(ctx, comment.id, payload);
        continue;
      }
      await ctx.db.patch(row._id, {
        resolved,
        resolved_at: resolvedAt,
        github_thread_id: payload.thread?.node_id ?? row.github_thread_id,
      });
      marked++;
    }

    return { success: true, resolved, marked };
  },
});

// ── Checks and commit statuses ──

// `sha`: the commit the check ran on, when the delivery names it.
type CheckItem = { entry: CheckEntry; actor: Actor; sha?: string };

/**
 * Fold check results into a pull request and act on what changed.
 *
 * A failure is worth saying out loud every time it happens, because each one is
 * a new thing to fix. Green is worth saying only on the way back from red or
 * from waiting: a repository whose checks pass all day should not wake anybody.
 * Both are said of the head only: a check of another commit is told once that is the head (tellHeardBefore), or never.
 *
 * `settled` collects PRs whose checks just settled so the caller can ask for
 * their merge state once; without it the refresh is scheduled here.
 * `again`: an earlier try threw partway, so only what no one was told is told.
 */
async function applyChecksToPR(
  ctx: any,
  pr: Doc<"pull_requests">,
  items: CheckItem[],
  settled?: Set<Id<"pull_requests">>,
  again = false,
): Promise<void> {
  const before = pr.checks_state;
  let checks = pr.checks ?? [];
  const news: CheckItem[] = [];
  for (const item of items) {
    const { entry, sha } = item;
    // Among the head's own, another commit's could turn a failure into a pass. It is kept by its commit (keepCheck).
    if (sha && pr.head_sha && sha !== pr.head_sha) continue;
    const next = upsertCheck(checks, sha ? { ...entry, sha } : entry);
    if (next !== checks) news.push(item);
    checks = next;
  }
  if (!news.length) return;
  const result = await patchPullRequest(ctx, pr._id, { checks });
  if (!result) return;
  const updated = result.pr;

  // When the checks settle, ask GitHub to recompute whether the branch merges.
  // Deliberately gated on the FOLDED state rather than on one entry, and only
  // on the moment it settles: the fold leaving pending (or turning from red to
  // green), or a check this batch saw running that has finished within it.
  // Another completion on a PR already settled the same way asks nothing new,
  // and asking on every one spent two API calls per PR per drain: in a CI storm
  // that was ~7,800 merge state reads an hour, which ran the installation out of
  // its rate limit and failed PR webhook processing with it (2026-11-30).
  const settledNow = again || updated.checks_state !== before || news.some((i) => i.entry.status !== "completed");
  if (settledNow && news.some((i) => i.entry.status === "completed") && updated.checks_state !== "pending") {
    if (settled) settled.add(updated._id);
    else await scheduleMergeStateRefreshes(ctx, [updated._id], CHECK_MERGE_STATE_DELAY_MS);
  }

  if (again) return await tellHeardBefore(ctx, updated);
  for (const { entry, actor } of news) if (isFailingCheck(entry)) await tellFailure(ctx, updated, entry, actor);
  if (updated.checks_state === "success" && before !== "success") await tellGreen(ctx, updated, news[news.length - 1].actor);
}

/** A check_run delivery, kept by its commit, as the check entry it adds and the PRs it belongs to. */
async function readCheckRun(
  ctx: any,
  payload: any,
): Promise<{ prs: Doc<"pull_requests">[]; item?: CheckItem } | null> {
  const run = payload.check_run;
  const repository: string | undefined = normalizeRepository(payload.repository?.full_name);
  if (!run || !repository) return null;

  const prs = await prsForSha(ctx, repository, run.pull_requests, run.head_sha);

  const suiteId = run.check_suite?.id != null ? String(run.check_suite.id) : undefined;
  const entry: CheckEntry = {
    name: run.name,
    status: run.status,
    conclusion: run.conclusion ?? undefined,
    url: run.html_url ?? run.details_url,
    updated_at: Date.now(),
    external_id: String(run.id),
    suite_id: suiteId,
    event: await checkSuiteEvent(ctx, repository, suiteId),
    app: run.app?.slug ?? undefined,
  };
  if (run.head_sha) await keepCheck(ctx, repository, run.head_sha, entry);
  if (prs.length === 0) return { prs };
  return { prs, item: { entry, actor: actorFrom(payload), sha: run.head_sha ?? undefined } };
}

/**
 * Remember what triggered a workflow run's check suite. Every action of the
 * run (requested, in_progress, completed) carries the same suite id and event,
 * so each delivery is an upsert; the check_run handler reads it to tell a
 * push run from a pull_request run of the same job. A completed run on the
 * repository's default branch also files on the github-ci source
 * (defaultBranchCiRun).
 */
async function applyWorkflowRun(ctx: any, payload: any) {
  const run = payload.workflow_run;
  const repository: string | undefined = normalizeRepository(payload.repository?.full_name);
  if (!run || !repository || run.check_suite_id == null || !run.event) return { success: true, skipped: true };

  const suiteId = String(run.check_suite_id);
  const row = {
    repository,
    suite_id: suiteId,
    event: String(run.event),
    workflow_run_id: run.id != null ? String(run.id) : undefined,
    head_sha: run.head_sha ?? undefined,
    updated_at: Date.now(),
  };
  const existing = await ctx.db
    .query("github_check_suites")
    .withIndex("by_repository_suite", (q: any) => q.eq("repository", repository).eq("suite_id", suiteId))
    .first();
  if (existing) await ctx.db.patch(existing._id, row);
  else await ctx.db.insert("github_check_suites", row);

  // CI on the default branch has no pull request to fold into: it files as
  // a check on the team's github-ci source instead (external-data.md X7).
  const ci = defaultBranchCiRun(payload);
  // Every run on the default branch, going or done, is that commit's CI (deploys.md DP12).
  const commitCi = workflowRunCi(payload);
  const team = ci || commitCi ? await resolveTeamForRepository(ctx, repository) : null;
  if (commitCi && team) await recordCommitCi(ctx, commitCi, team);
  // A passing run may end a rollback's pause (deploys.md DP19).
  if (commitCi && team && commitCi.status === "completed" && commitCi.conclusion === "success") await liftEndedPauses(ctx, commitCi.repository);
  // A run of a target's deploy workflow is that target's deploy, whoever dispatched it (deploys.md DP11).
  await noteWorkflowRunDeploy(ctx, payload);
  const filed = ci && team ? await recordCiRun(ctx, { ...ci, team_id: team }) : undefined;
  // Red main (docs/architecture/main-red.md): a pull request's run marks its workflow as CI, and a push's run of CI on the
  // default branch is judged. Its failure must not roll back the deploy and CI filing above, so it is tried once more on its own.
  try {
    await noteCiWorkflow(ctx, payload);
    await noteMainCiRun(ctx, ci, payload);
  } catch (err) {
    console.error(`main_red: noting ${repository} run ${run.id} failed, trying again once a stuck claim has timed out:`, err instanceof Error ? err.message : err);
    await ctx.scheduler.runAfter(JUDGING_TIMEOUT_MS + 60_000, internal.mainRed.noteLater, { ci, payload: notePayload(payload) });
  }
  return { success: true, suite_id: suiteId, event: row.event, ...(filed ? { ci: filed } : {}) };
}

/**
 * A finished check suite, used only when no individual check_run reached us
 * (a provider that reports suites alone). With per-run detail in hand the suite
 * would say the same thing twice, so it stands aside.
 */
async function applyCheckSuite(ctx: any, payload: any, settled?: Set<Id<"pull_requests">>) {
  const suite = payload.check_suite;
  const repository: string | undefined = normalizeRepository(payload.repository?.full_name);
  // Another app's suite on the default branch is that commit's CI, going or done (deploys.md DP12).
  const commitCi = checkSuiteCi(payload);
  if (commitCi) await recordCommitCi(ctx, commitCi);
  if (!suite || !repository || suite.status !== "completed") return { success: true, skipped: true };

  const prs = await prsForSha(ctx, repository, suite.pull_requests, suite.head_sha);
  const entry = (url: string): CheckEntry => ({
    name: suite.app?.name ? `${suite.app.name} checks` : "checks",
    status: "completed",
    conclusion: suite.conclusion ?? undefined,
    url,
    updated_at: Date.now(),
    external_id: `suite:${suite.id}`,
  });
  if (suite.head_sha) await keepCheck(ctx, repository, suite.head_sha, entry(prs.length ? prUrl(repository, prs[0].number) : commitUrl(repository, suite.head_sha)));
  let applied = 0;
  for (const pr of prs) {
    // Webhook order is not guaranteed. Standing aside means standing aside for
    // REAL per-run detail, whether it arrived before this suite or after: a
    // previous synthetic entry of our own is no reason to stay quiet.
    if (suite.head_sha && pr.head_sha && suite.head_sha !== pr.head_sha) continue;
    if ((pr.checks ?? []).some((c) => !isSyntheticSuite(c) && (!c.sha || c.sha === (suite.head_sha ?? pr.head_sha)))) continue;
    await applyChecksToPR(ctx, pr, [{ entry: entry(prUrl(repository, pr.number)), actor: actorFrom(payload), sha: suite.head_sha ?? undefined }], settled);
    applied++;
  }
  return { success: true, prs: applied };
}

// ── CI deliveries, drained per repository ──
//
// A busy repository's CI sends a check_run per job per commit (meadowlark: ~72
// per PR head, 418 for one commit on main), plus workflow_run and check_suite
// deliveries for each. One scheduled job per delivery filled the scheduler's
// slots for many minutes at a stretch and every other scheduled write in prod
// waited behind them. A delivery now only joins its repository's queue
// (ci_repository + processed:false), and one drain folds a batch of them: a
// PR's checks are written once per batch and its merge state asked for once.

const CI_EVENT_TYPES = new Set(["check_run", "check_suite", "workflow_run"]);
// Long enough for a matrix's burst to land in one batch, short against CI.
const CI_DRAIN_DELAY_MS = 2_000;
// Small enough to stay well inside a mutation's 1s of JS under load.
const CI_DRAIN_BATCH = 50;
// A drain claimed this long ago without renewing was lost; the next delivery
// schedules another.
const CI_DRAIN_STALE_MS = 2 * 60 * 1000;
// A delivery is stamped when its store begins and commits later: half within
// 150 ms, all but 1 in 1,000 within 700 ms (2026-12-23, 13 deliveries a second).
// A pass that read up to its own start had one of those land inside its range
// and was thrown away, about one for every two that committed. So a pass leaves
// deliveries younger than this for the next one.
export const CI_DRAIN_SETTLE_MS = 1_000;

// A repository's undrained CI deliveries, or only those created before `before`.
// A range open to the queue's end conflicts with every delivery stored while the
// drain runs (~10k OCC retries in 6h on 2026-12-11), so a pass bounds it.
function pendingCiEvents(ctx: { db: any }, repository: string, before?: number) {
  const range = (q: any) => q.eq("ci_repository", repository).eq("processed", false);
  return ctx.db.query("github_webhook_events")
    .withIndex("by_ci_pending", (q: any) => (before === undefined ? range(q) : range(q).lt("_creationTime", before)));
}

const ciDrainKey = (repository: string) => `ci:${repository}`;

function parsePayload(event: Doc<"github_webhook_events">): any {
  try {
    return JSON.parse(event.payload);
  } catch {
    return null;
  }
}

export const drainCiEvents = internalMutation({
  // once: fold one batch and leave the claim and the chain of passes as they are (lateWebhooks.sweep).
  args: { repository: v.string(), once: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const events: Doc<"github_webhook_events">[] = await pendingCiEvents(ctx, args.repository, Date.now() - CI_DRAIN_SETTLE_MS).take(CI_DRAIN_BATCH);
    if (events.length === 0 && args.once) return { events: 0, prs: 0, settled: 0, failed: [] as string[] };
    if (events.length === 0) {
      // Release only after reading the whole queue: a delivery stored under the
      // claim scheduled nothing, and one stored now conflicts with this read.
      // One too young for this pass is old enough by the next.
      if (await pendingCiEvents(ctx, args.repository).first()) {
        await ctx.scheduler.runAfter(CI_DRAIN_SETTLE_MS, internal.githubWebhooks.drainCiEvents, { repository: args.repository });
        await renewDrain(ctx, ciDrainKey(args.repository), { staleMs: CI_DRAIN_STALE_MS });
      } else {
        await releaseDrain(ctx, ciDrainKey(args.repository));
      }
      return { events: 0, prs: 0, settled: 0, failed: [] as string[] };
    }
    type Event = (typeof events)[number];
    const of = (type: string) => events.filter((e) => e.event_type === type);
    const failed: string[] = [];
    // What a delivery's own step threw. It stays in the queue for another try.
    const errors = new Map<Event, unknown>();
    const attempt = async (what: string, from: Event[], fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch (error) {
        failed.push(what);
        for (const event of from) errors.set(event, error);
        console.error(`[githubWebhooks] CI drain ${args.repository}: ${what} failed:`, error);
      }
    };

    // Workflow runs first: a check_run reads the triggering event they record.
    for (const event of of("workflow_run")) await attempt("workflow_run", [event], () => applyWorkflowRun(ctx, JSON.parse(event.payload)));

    const byPr = new Map<Id<"pull_requests">, { pr: Doc<"pull_requests">; items: CheckItem[]; from: Event[] }>();
    for (const event of of("check_run")) {
      await attempt("check_run", [event], async () => {
        const read = await readCheckRun(ctx, JSON.parse(event.payload));
        if (!read?.item) return;
        for (const pr of read.prs) {
          const group = byPr.get(pr._id) ?? { pr, items: [], from: [] };
          group.items.push(read.item);
          group.from.push(event);
          byPr.set(pr._id, group);
        }
      });
    }
    const settled = new Set<Id<"pull_requests">>();
    for (const { pr, items, from } of byPr.values()) {
      await attempt("checks", from, () => applyChecksToPR(ctx, pr, items, settled, from.some((e) => !!e.late_tries)));
    }

    // Suites last: they stand aside for any per-run detail this batch just wrote.
    for (const event of of("check_suite")) await attempt("check_suite", [event], () => applyCheckSuite(ctx, JSON.parse(event.payload), settled));

    // A patch rewrites the whole row, and the row is mostly its payload (~16 KB
    // a delivery). Nothing reads a drained payload again (the row stays for
    // delivery_id dedupe until the prune), so it goes in the same write. Keeping
    // it made each batch of 50 write ~0.8 MB, and a CI storm's drains pushed prod
    // past its write limit, refusing message delivery writes (2026-11-10).
    for (const event of events) {
      if (errors.has(event)) await countFailedTry(ctx, event, errors.get(event));
      else await ctx.db.patch(event._id, { processed: true, payload: "" });
    }

    await scheduleMergeStateRefreshes(ctx, [...settled], CHECK_MERGE_STATE_DELAY_MS);
    // A pass that drained anything keeps the claim and looks again; only an empty pass releases.
    if (!args.once) {
      const next = events.length === CI_DRAIN_BATCH ? 0 : CI_DRAIN_DELAY_MS;
      await ctx.scheduler.runAfter(next, internal.githubWebhooks.drainCiEvents, { repository: args.repository });
      await renewDrain(ctx, ciDrainKey(args.repository), { staleMs: CI_DRAIN_STALE_MS });
    }
    return { events: events.length - errors.size, prs: byPr.size, settled: settled.size, failed };
  },
});

// Single-delivery processors: the drain's steps for one stored event.

export const processCheckRunEvent = internalMutation({
  args: {
    event_id: v.id("github_webhook_events"),
  },
  handler: async (ctx, args) => {
    const event = await ctx.db.get(args.event_id);
    if (!event) return { success: false };
    await ctx.db.patch(args.event_id, { processed: true });

    const read = await readCheckRun(ctx, JSON.parse(event.payload));
    if (!read) return { success: false };
    if (!read.item) return { success: true, prs: 0, reason: "no PR for this head" };
    for (const pr of read.prs) await applyChecksToPR(ctx, pr, [read.item]);
    return { success: true, prs: read.prs.length };
  },
});

export const processWorkflowRunEvent = internalMutation({
  args: {
    event_id: v.id("github_webhook_events"),
  },
  handler: async (ctx, args) => {
    const event = await ctx.db.get(args.event_id);
    if (!event) return { success: false };
    await ctx.db.patch(args.event_id, { processed: true });
    return await applyWorkflowRun(ctx, JSON.parse(event.payload));
  },
});

export const processCheckSuiteEvent = internalMutation({
  args: {
    event_id: v.id("github_webhook_events"),
  },
  handler: async (ctx, args) => {
    const event = await ctx.db.get(args.event_id);
    if (!event) return { success: false };
    await ctx.db.patch(args.event_id, { processed: true });
    return await applyCheckSuite(ctx, JSON.parse(event.payload));
  },
});

export const processStatusEvent = internalMutation({
  args: {
    event_id: v.id("github_webhook_events"),
  },
  handler: async (ctx, args) => {
    const event = await ctx.db.get(args.event_id);
    if (!event) return { success: false };
    if (event.processed) return { success: false };
    await ctx.db.patch(args.event_id, { processed: true });

    const payload = JSON.parse(event.payload) as any;
    const repository: string | undefined = normalizeRepository(payload.repository?.full_name);
    const sha: string | undefined = payload.sha;
    const context: string | undefined = payload.context;
    if (!repository || !sha || !context) return { success: false };
    const state: string = payload.state;
    const entry: CheckEntry = {
      name: context,
      status: state === "pending" ? "in_progress" : "completed",
      conclusion: state === "pending" ? undefined : state === "success" ? "success" : "failure",
      url: payload.target_url ?? undefined,
      updated_at: Date.now(),
      external_id: `status:${context}`,
    };

    // The checks and the deploy are told apart: this one's deploy may be the last recorded though a newer status is known.
    const stands = !(await hearNews(ctx, event, payload, { ...entry, sha })).old;
    const prs = stands ? await prsForSha(ctx, repository, undefined, sha) : [];
    for (const pr of prs) {
      await applyChecksToPR(ctx, pr, [{ entry, actor: actorFrom(payload), sha }]);
    }
    // A status on main's commit can be a deploy (Railway posts one per deploy): the targets that read it record it.
    const deploy = statusEventOf(payload);
    const deploys = deploy ? await recordGithubDeployStatus(ctx, deploy, event._creationTime) : [];
    return { success: true, prs: prs.length, deploys };
  },
});

/** A GitHub deployment's status on the default branch, as a deploy of the targets whose reader names its environment. */
export const processDeploymentStatusEvent = internalMutation({
  args: { event_id: v.id("github_webhook_events") },
  handler: async (ctx, args) => {
    const event = await ctx.db.get(args.event_id);
    if (!event) return { success: false };
    if (event.processed) return { success: false };
    await ctx.db.patch(args.event_id, { processed: true });
    const payload = JSON.parse(event.payload);
    const deploy = deploymentStatusEventOf(payload);
    return { success: true, deploys: deploy ? await recordGithubDeployStatus(ctx, deploy, event._creationTime) : [] };
  },
});

// ── Pushes and commits ──

export { commitRecordedBy };

/**
 * The session that wrote a commit.
 *
 * Sessions record every edit they make (file_changes), and a commit made from a
 * session stores a short hash there. Stored hashes are prefixes, so every stored
 * prefix of a full sha sorts inside [first seven chars, full sha] — the same
 * range scan `cast blame` uses. When no edit row names the sha, a branch that
 * exactly one linkable session (lib/gitRefs.isConversationLinkable) is sitting
 * on is good enough evidence; two is not, so the commit stays unattributed.
 */
export async function conversationForCommit(
  ctx: { db: any },
  sha: string,
  branch: string | undefined,
  scope: LinkScope,
): Promise<Id<"conversations"> | undefined> {
  const recordedBy = await commitRecordedBy(ctx, sha);
  if (recordedBy) return recordedBy;

  if (!branch) return undefined;
  const onBranch = await linkableSessionsOnBranch(ctx, branch, scope, 5);
  return onBranch.length === 1 ? onBranch[0]._id : undefined;
}

/** The files a push payload's commit names (added, modified, removed), in
 *  the commits table's file shape, capped so a sweeping commit stays a row. */
export const PUSH_FILES_CAP = 200;
export function pushCommitFiles(commit: { added?: string[]; modified?: string[]; removed?: string[] }): Array<{ filename: string; status: string; additions: number; deletions: number; changes: number }> {
  const out: Array<{ filename: string; status: string; additions: number; deletions: number; changes: number }> = [];
  const push = (names: string[] | undefined, status: string) => {
    for (const filename of names ?? []) {
      if (out.length >= PUSH_FILES_CAP) return;
      if (typeof filename === "string" && filename) out.push({ filename, status, additions: 0, deletions: 0, changes: 0 });
    }
  };
  push(commit.added, "added");
  push(commit.modified, "modified");
  push(commit.removed, "removed");
  return out;
}

/**
 * A pushed version tag is a release (Changes, spec 7.3): one `release` event
 * naming the tag, the commit it points at, and the surface and version the tag
 * name spells. A deleted tag, or one with no version in it, records nothing.
 */
export async function recordTagPush(
  ctx: { db: any },
  payload: any,
  repository: string,
  tag: string,
  at: number,
): Promise<{ success: boolean; reason: string; commits_created: number }> {
  const skip = (reason: string) => ({ success: true, reason, commits_created: 0 });
  if (payload.deleted) return skip("Tag deleted");
  const release = parseReleaseTag(tag);
  if (!release) return skip("Tag names no version");
  const teamId = await resolveTeamForRepository(ctx, repository);
  if (!teamId) return skip("No installation for this repository");
  // An annotated tag's `after` is the tag object; head_commit is what it tags.
  const sha: string | undefined = payload.head_commit?.id ?? payload.after;
  await recordExternalEvent(ctx, {
    source: "github",
    team_id: teamId,
    repository,
    kind: "release",
    actor_login: payload.pusher?.name ?? payload.sender?.login,
    actor_avatar_url: payload.sender?.avatar_url,
    title: tag,
    url: `https://github.com/${repository}/releases/tag/${tag.split("/").map(encodeURIComponent).join("/")}`,
    sha,
    meta: { tag, surface: release.surface, version: release.version },
    dedupe_key: `release:${repository}:${tag}:${sha ?? ""}`,
    created_at: at || undefined,
  });
  return skip("Tag recorded as a release");
}

type PushResult = { success: boolean; reason?: string; commits_created?: number; more?: boolean };

/**
 * A push. One that fits a transaction is recorded in it; a larger one a page at a time (lib/pageBudget), each going on
 * from where the last committed (github_push_progress), and it counts as processed only with its last page. A page that
 * fails is tried again by the late sweep, which runs the pages itself (`inline`); otherwise each schedules the next.
 * Running it again at any point repeats nothing.
 */
export const processPushEvent = internalMutation({
  args: {
    event_id: v.id("github_webhook_events"),
    inline: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<PushResult> => {
    const event = await ctx.db.get(args.event_id);
    if (!event) return { success: false, reason: "Event not found" };
    if (event.processed) return { success: false, reason: "Already processed" };
    const result = await recordPushPage(ctx, event);
    if (!result.more) await ctx.db.patch(event._id, { processed: true });
    else {
      // The tries count the page they are for.
      if (event.late_tries) await ctx.db.patch(event._id, { late_tries: undefined });
      if (!args.inline) await ctx.scheduler.runAfter(0, internal.githubWebhooks.processPushEvent, { event_id: event._id });
    }
    return result;
  },
});

async function recordPushPage(ctx: MutationCtx, event: Doc<"github_webhook_events">): Promise<PushResult> {
  const payload = JSON.parse(event.payload) as any;
  const repository: string = normalizeRepository(payload.repository?.full_name);
  const commits: any[] = payload.commits ?? [];
  const ref: string = payload.ref ?? "";

  const arrivedAt = event.created_at ?? Date.now();
  const pushedAt = pushTime(payload, arrivedAt);

  // A tag push usually carries no commits (they arrived on the branch), so
  // it is read before the empty-push check below.
  if (repository && ref.startsWith("refs/tags/")) {
    return await recordTagPush(ctx, payload, repository, ref.slice("refs/tags/".length), lateMadeAt(pushedAt, arrivedAt) ?? arrivedAt);
  }
  const partly = await ctx.db.query("github_push_progress").withIndex("by_event", (q) => q.eq("event_id", event._id)).first();
  if (repository && !partly) await recordBranchHead(ctx, { ref, after: payload.after, commits: commits.length, repository, at: pushedAt });
  if (!repository || commits.length === 0) {
    return { success: true, reason: "No commits in push event", commits_created: 0 };
  }
  if (!ref.startsWith("refs/heads/")) {
    return { success: true, reason: "Not a branch push", commits_created: 0 };
  }

  const branch = ref.replace("refs/heads/", "");
  const toMain = branch === payload.repository?.default_branch;
  if (toMain && !partly) await repostOnJudgesPush(ctx, repository, commits);
  const teamId = await resolveTeamForRepository(ctx, repository);
  if (!teamId) return { success: true, reason: "No installation for this repository", commits_created: 0 };

  const pusher: string | undefined = payload.pusher?.name ?? payload.sender?.login;
  // The sender's id is the pusher's only when the pusher name is the sender's login (a deploy key or a bot names someone else).
  const senderId = pusher && String(payload.sender?.login).toLowerCase() === pusher.toLowerCase() ? payload.sender?.id : undefined;
  const pusherId = pusher ? await resolveActorUserIdForTeam(ctx, teamId, pusher, senderId) : null;
  const pusherAvatar: string | undefined = payload.sender?.avatar_url;
  const branchLinks = await resolveTaskLinks(ctx, extractTaskShortIds(branch), { userId: pusherId, teamId });

  const progress: Omit<Doc<"github_push_progress">, "_id" | "_creationTime" | "event_id" | "updated_at"> = partly
    ? { place: partly.place, commits: partly.commits, created: partly.created, stamped: partly.stamped, conversation_id: partly.conversation_id, landing: partly.landing }
    : { place: toMain ? await mainPlaceOf(ctx, repository, payload.before, pushedAt) : pushedAt, commits: 0, created: 0, stamped: false, landing: noPushLanding() };
  const place = progress.place;
  const room = pageRoom(ctx, event.late_tries);
  const from = progress.commits;
  const onMain: Id<"commits">[] = [];
  const pushed: string = payload.after ?? commits[commits.length - 1].id;
  // Who put these commits on the default branch: GitHub authenticates the pusher, never the author.
  const pushedBy = toMain ? pusher : undefined;
  while (progress.commits < commits.length && (await room())) {
    const commit = commits[progress.commits++];
    const sha: string = commit.id;
    const message: string = commit.message ?? "";
    const added = commit.added?.length ?? 0;
    const removed = commit.removed?.length ?? 0;
    const modified = commit.modified?.length ?? 0;
    // The file list, so the activity block can read which area a commit
    // landed on (lib/orgActivity.commitAreaPrefixes). A push payload names
    // the files but not their line counts; those stay zero.
    const files = pushCommitFiles(commit);
    // The payload lists every changed file: none is an empty commit, kept as `[]` (it ships nowhere); no lists, unknown.
    const filesKnown = [commit.added, commit.modified, commit.removed].some(Array.isArray);

    const links = await resolveTaskLinksFromText(ctx, { userId: pusherId, teamId }, message, branch);
    // A Codecast-Session trailer is the session's own word on which session
    // made the commit, so it beats every guess below. A push carries no
    // proof of who wrote the trailer, so it links only a session the team
    // may read, and replaces a link already on the row only when both name
    // the same person (conversationFromSessionTrailer). Otherwise: GitHub marks a commit it has already
    // seen on another ref `distinct: false`: it arrived on this branch by a
    // merge (usually main merged in), so the session sitting on the branch
    // did not write it. Only its own edit row may claim it.
    const existing = await ctx.db
      .query("commits")
      .withIndex("by_sha", (q: any) => q.eq("sha", sha))
      .first();
    const fromTrailer = await conversationFromSessionTrailer(ctx, message, { teamId, current: existing?.conversation_id });
    const conversationId = fromTrailer ?? await conversationForCommit(ctx, sha, commit.distinct === false ? undefined : branch, { userId: pusherId, teamId });
    if (!progress.conversation_id) progress.conversation_id = conversationId;

    let commitId: Id<"commits">;
    if (existing) {
      commitId = existing._id;
      await ctx.db.patch(existing._id, {
        team_id: existing.team_id ?? teamId,
        branch: existing.branch ?? branch,
        author_login: existing.author_login ?? commit.author?.username,
        author_avatar_url: existing.author_avatar_url ?? pusherAvatar,
        conversation_id: fromTrailer ?? existing.conversation_id ?? conversationId,
        task_ids: existing.task_ids?.length ? existing.task_ids : links.task_ids,
        files: existing.files?.length ? existing.files : files.length || filesKnown ? files : existing.files,
        ...(!existing.pushed_by && pushedBy ? { pushed_by: pushedBy } : {}),
      });
    } else {
      commitId = await ctx.db.insert("commits", {
        sha,
        message,
        author_name: commit.author?.name || commit.author?.username || "Unknown",
        author_email: commit.author?.email || "",
        timestamp: commit.timestamp ? new Date(commit.timestamp).getTime() : Date.now(),
        files_changed: added + removed + modified,
        insertions: added + modified,
        deletions: removed,
        repository,
        team_id: teamId,
        branch,
        author_login: commit.author?.username,
        author_avatar_url: pusherAvatar,
        conversation_id: conversationId,
        task_ids: links.task_ids.length ? links.task_ids : undefined,
        files: files.length || filesKnown ? files : undefined,
        ...(pushedBy ? { pushed_by: pushedBy } : {}),
      });
      progress.created++;
    }
    if (conversationId) await makePermanent(ctx, conversationId, "commit");
    await markCommitDirty(ctx, commitId);
    if (toMain) onMain.push(commitId);
    // Landed on the default branch: the tasks it names, or that the branch it came from named, are merged there, whoever merged them (lib/taskLanded).
    if (toMain) {
      const landing = [...(existing?.task_ids ?? []), ...links.task_ids, ...(await tasksOnBranch(ctx, existing?.branch, repository))];
      await recordLanded(ctx, landing, { sha, at: arrivedAt, repository, branch }, { branch: existing?.branch, message }, { landedAt: place, ownAt: landedBy(place, arrivedAt) });
    }

    await recordExternalEvent(ctx, {
      source: "github",
      team_id: teamId,
      repository,
      kind: "commit",
      actor_login: commit.author?.username ?? pusher,
      actor_avatar_url: pusherAvatar,
      title: message.split("\n")[0].slice(0, 200),
      url: commitUrl(repository, sha),
      sha,
      branch,
      commit_id: commitId,
      conversation_id: conversationId,
      task_ids: links.task_ids,
      plan_ids: links.plan_ids,
      project_ids: links.project_ids,
      meta: { additions: added + modified, deletions: removed, files_changed: added + removed + modified },
      dedupe_key: `commit:${sha}`,
      // When the delivery came, as its landing is stamped above: a branch and main pushed together keep their order.
      created_at: event.created_at,
      happened_at: pushedAt,
    });
  }

  // Main's order, for each target's waiting queue (deploys.md DP12). It is whole with the last commit: only then is
  // what waits on main known, and the automatic check runs.
  const ordered = progress.commits === commits.length;
  if (onMain.length) {
    if (await stampMainOrder(ctx, onMain, place + from, { head: pushed })) progress.stamped = true;
    if (ordered && progress.stamped) await kickAutoDeploy(ctx, repository);
  }
  // Each change those commits carry has landed (changes.md CH9).
  if (toMain && ordered) {
    await recordPushLanded(ctx, {
      repository, team_id: teamId, into: branch, before: payload.before, at: pushedAt,
      commits: commits.map((c) => ({ sha: c.id, message: c.message ?? "" })),
      branchOf: async (sha) => (await ctx.db.query("commits").withIndex("by_sha", (q) => q.eq("sha", sha)).first())?.branch,
    }, progress.landing, room);
  }
  if (!ordered || (toMain && progress.landing.reverted < commits.length)) {
    if (partly) await ctx.db.patch(partly._id, { ...progress, updated_at: Date.now() });
    else await ctx.db.insert("github_push_progress", { event_id: event._id, ...progress, updated_at: Date.now() });
    return { success: true, commits_created: progress.created, more: true };
  }
  if (partly) await ctx.db.delete(partly._id);

  await recordExternalEvent(ctx, {
    source: "github",
    team_id: teamId,
    repository,
    kind: "push",
    actor_login: pusher,
    actor_avatar_url: pusherAvatar,
    title: `Pushed ${commits.length} commit${commits.length === 1 ? "" : "s"} to ${branch}`,
    summary: commits[0]?.message?.split("\n")[0]?.slice(0, 200),
    url: payload.compare ?? commitUrl(repository, payload.after ?? commits[commits.length - 1].id),
    sha: payload.after,
    branch,
    conversation_id: progress.conversation_id,
    task_ids: branchLinks.task_ids,
    plan_ids: branchLinks.plan_ids,
    project_ids: branchLinks.project_ids,
    meta: { commit_count: commits.length },
    dedupe_key: `push:${repository}:${branch}:${payload.after ?? commits[commits.length - 1].id}`,
  });

  // A push to a base branch leaves every PR aimed at it a little further
  // behind, and GitHub says nothing about that. Ask again shortly.
  // A sweep stands down when a later push has moved the branch by the time it
  // runs (lib/baseSweep SweepBase), so pushes inside the delay share one sweep.
  await scheduleBaseSweep(ctx, repository, { branch, sha: pushed }, BASE_PUSH_SWEEP_DELAY_MS);

  return { success: true, commits_created: progress.created };
}

/**
 * Stamp tasks.landed from commits already received (lib/taskLanded): a repository's commits on its default branch
 * since `since`, newest first, one page per call. Run until `done`.
 *   packages/convex/run.sh githubWebhooks:backfillTaskLanded '{"repository":"Union-AI/union-mobile","branch":"main","since":1790000000000}'
 */
export const backfillTaskLanded = internalMutation({
  args: { repository: v.string(), branch: v.string(), since: v.number(), before: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const repository = normalizeRepository(args.repository);
    const page = await ctx.db
      .query("commits")
      .withIndex("by_repository_timestamp", (q: any) => q.eq("repository", repository).gte("timestamp", args.since).lt("timestamp", args.before ?? Number.MAX_SAFE_INTEGER))
      .order("desc")
      .take(200);
    let stamped = 0;
    for (const c of page) {
      if (c.branch !== args.branch || !c.task_ids?.length) continue;
      stamped += await recordLanded(ctx, c.task_ids, { sha: c.sha, at: c.timestamp, repository, branch: args.branch }, { message: c.message });
    }
    const last = page[page.length - 1];
    return { read: page.length, stamped, done: page.length < 200, before: last?.timestamp ?? null };
  },
});

// ── Shared queries and the PR row's first write ──

export const getWebhookEvent = internalQuery({
  args: {
    event_id: v.id("github_webhook_events"),
  },
  handler: async (ctx, args) => {
    return await ctx.db.get(args.event_id);
  },
});

export const getPRByGithubId = internalQuery({
  args: {
    github_pr_id: v.number(),
  },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("pull_requests")
      .withIndex("by_github_pr_id", (q) => q.eq("github_pr_id", args.github_pr_id))
      .first();
  },
});

/**
 * The pull request author's own GitHub token, for the one fallback a read keeps when no App installation serves:
 * the author is the codecast user behind `author_github_username` (a member of the team) and owns a session linked
 * to the pull request. A linked session of anyone else (`isConversationLinkable` admits a teammate's team-visible
 * one) never lends its owner's token.
 */
export const getAuthorTokenForPR = internalQuery({
  args: {
    pr_id: v.id("pull_requests"),
  },
  handler: async (ctx, args): Promise<string | null> => {
    const pr = await ctx.db.get(args.pr_id);
    if (!pr || pr.linked_session_ids.length === 0) return null;
    const authorId: Id<"users"> | null = await resolveActorUserIdForTeam(ctx, pr.team_id, pr.author_github_username, pr.author_github_id);
    if (!authorId) return null;
    for (const sessionId of pr.linked_session_ids) {
      const conversation = await ctx.db.get(sessionId);
      if (conversation && String(conversation.user_id) === String(authorId)) {
        return githubTokenFor(await ctx.db.get(authorId), "repo");
      }
    }
    return null;
  },
});

// getInstallationForRepository used to live here: a team-scoped lookup with a
// `by_account_login` fallback that ignored team_id and returned the first match
// from ANY team. Both callers below always know their team, so the fallback
// could only ever fire to hand a webhook another tenant's credential.
//
// It is gone. `githubApp.getInstallationForRepoInTeam` answers the same question
// with no fallback — one predicate, one definition of "covers this repo", and a
// null when nothing in the team matches. Both callers already handle null.

export const markEventProcessed = internalMutation({
  args: {
    event_id: v.id("github_webhook_events"),
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.event_id, { processed: true });
  },
});

// A branch name alone is weak evidence when it is the name every repository
// uses. Binding a shepherd needs better than that.
const COMMON_BRANCHES = new Set(["main", "master", "develop", "trunk"]);

/**
 * The session that should shepherd this pull request.
 *
 * The branch scan is global, so a session on `main` in an unrelated repository
 * can appear. A session whose git remote names this repository is real
 * evidence and wins; without one, only an unusual branch name is trusted.
 */
export function chooseShepherdConversation(
  conversations: Doc<"conversations">[],
  repository: string,
  headRef: string,
  committed: Doc<"conversations">[] = [],
): Doc<"conversations"> | undefined {
  const newest = (pool: Doc<"conversations">[]) => [...pool].sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0))[0];
  // A session whose own commit is on the pull request outranks every branch match.
  if (committed.length) return newest(committed);
  const repoName = repository.split("/")[1] ?? repository;
  const byRepo = conversations.filter(
    (c) => c.git_remote_url && (c.git_remote_url.includes(repository) || c.git_remote_url.includes(repoName)),
  );
  return newest(byRepo.length ? byRepo : COMMON_BRANCHES.has(headRef) ? [] : conversations);
}

export const matchPRToConversation = internalMutation({
  args: {
    event_id: v.id("github_webhook_events"),
    /** A later try of a delivery already out of the queue (openedUnanswered). */
    retry: v.optional(v.boolean()),
    repository: v.string(),
    pr_number: v.number(),
    head_ref: v.string(),
    head_repository: v.optional(v.string()),
    base_ref: v.optional(v.string()),
    default_branch: v.optional(v.string()),
    github_pr_id: v.number(),
    title: v.string(),
    body: v.string(),
    /** How it ended, for a late `opened`. */
    ended: v.optional(v.object({ state: v.union(v.literal("merged"), v.literal("closed")), merged_at: v.optional(v.number()), closed_at: v.optional(v.number()), merge_commit_sha: v.optional(v.string()) })),
    author_username: v.string(),
    author_github_id: v.optional(v.string()),
    author_avatar_url: v.optional(v.string()),
    head_sha: v.optional(v.string()),
    base_sha: v.optional(v.string()),
    draft: v.optional(v.boolean()),
    requested_reviewers: v.optional(v.array(v.string())),
    labels: v.optional(v.array(v.object({ name: v.string(), color: v.optional(v.string()) }))),
    assignees: v.optional(v.array(v.string())),
    auto_merge: v.optional(autoMergeValidator),
    created_at: v.number(),
    updated_at: v.number(),
  },
  handler: async (ctx, args) => {
    // Another run of this delivery wrote it between this one's read and now.
    if (!args.retry && (await ctx.db.get(args.event_id))?.processed) return { matched_conversation_id: null, pr_id: null, team_id: null, taken: true };
    // The installation decides the team, as it does for pushes. A session on
    // the same branch name cannot: branch names repeat across every user and
    // repository, so a stranger's team would take the pull request.
    const teamId = await resolveTeamForRepository(ctx, args.repository);
    if (!teamId) {
      await ctx.db.patch(args.event_id, { processed: true });
      return { matched_conversation_id: null, pr_id: null, team_id: null, taken: false };
    }

    // Only sessions the author owns or the team may read. Linked sessions are
    // shown on the pull request and one is named in a public GitHub comment
    // posted with its owner's token.
    const authorId = await resolveActorUserIdForTeam(ctx, teamId, args.author_username, args.author_github_id);
    const conversations = await linkableSessionsOnBranch(ctx, args.head_ref, { userId: authorId, teamId }, 50);

    // GitHub redelivers, and an `opened` can arrive after what followed it.
    const existing = await ctx.db
      .query("pull_requests")
      .withIndex("by_github_pr_id", (q) => q.eq("github_pr_id", args.github_pr_id))
      .first();

    // The branch scan only observes; a committed link from an earlier sync
    // stays (lib/prSessions), and it is the shepherd's first choice.
    const committedIds = existing ? await committedSessionIds(ctx, existing._id) : [];
    const committed = (await Promise.all(committedIds.map((id) => ctx.db.get(id)))).filter((c): c is Doc<"conversations"> => !!c);
    const linkedIds = [...new Map([...conversations, ...committed].map((c) => [String(c._id), c._id])).values()];

    // A row written since this `opened` was sent knows better: it may be merged, renamed, or on a later head.
    const moved = !!existing && (existing.state !== "open" || existing.updated_at > args.updated_at);
    const overtaken = moved || (await noteNews(ctx, { about: pullNews(args.github_pr_id), said_at: args.updated_at, state: args.ended ? "closed" : "open" })).old;
    const newer = !!existing && overtaken;
    const said = newer ? existing : args;
    const links = await resolveTaskLinksFromText(ctx, { userId: authorId, teamId }, said.title, said.body, said.head_ref);
    const shepherd = chooseShepherdConversation(conversations, args.repository, args.head_ref, committed);

    // The login and the id travel together. An opened without an id leaves a stored pair alone.
    const author = authorFieldsToWrite(existing, args.author_username, args.author_github_id);
    const fields = {
      team_id: teamId,
      github_pr_id: args.github_pr_id,
      repository: args.repository,
      number: args.pr_number,
      title: args.title,
      body: args.body,
      state: "open" as const,
      ...args.ended,
      author_avatar_url: args.author_avatar_url,
      head_ref: args.head_ref,
      head_repository: args.head_repository,
      base_ref: args.base_ref,
      head_sha: args.head_sha,
      draft: args.draft,
      requested_reviewers: args.requested_reviewers,
      labels: args.labels,
      assignees: args.assignees,
      ...(args.auto_merge !== undefined ? { auto_merge: args.auto_merge } : {}),
      task_ids: links.task_ids.length ? links.task_ids : undefined,
      linked_session_ids: linkedIds,
      updated_at: args.updated_at,
    };

    let prId: Id<"pull_requests">;
    if (existing) {
      prId = existing._id;
      await ctx.db.patch(prId, {
        ...(newer ? { linked_session_ids: linkedIds, task_ids: existing.task_ids ?? fields.task_ids } : { ...fields, head_sha: existing.head_sha }),
        ...author,
        shepherd_conversation_id: existing.shepherd_conversation_id ?? shepherd?._id,
        shepherd_enabled: existing.shepherd_enabled ?? false,
      });
    } else {
      prId = await ctx.db.insert("pull_requests", {
        ...fields,
        head_sha: undefined,
        author_github_username: args.author_username,
        ...author,
        pr_comment_posted: false,
        created_at: args.created_at,
        shepherd_conversation_id: shepherd?._id,
        shepherd_enabled: false,
        shepherd_wake_count: 0,
      });
      await releaseWaiting(ctx, args.repository, args.pr_number);
    }

    // The head is written with patchPullRequest, which brings the checks heard of it.
    const offMain = (newer ? existing.state : fields.state) === "merged" && !!args.default_branch && said.base_ref !== args.default_branch;
    const result = await patchPullRequest(ctx, prId, { ...(newer ? {} : { base_sha: args.base_sha, updated_at: args.updated_at, ...(args.head_sha ? { head_sha: args.head_sha } : {}) }), ...(offMain ? { merged_off_main: true } : {}) });
    const pr = result!.pr;
    const open = pr.state === "open";
    await changeForPull(ctx, pr, authorId ?? null, { default_branch: args.default_branch });

    if (pr.shepherd_conversation_id && pr.shepherd_enabled) {
      await ensureShepherdTask(ctx, pr);
    }

    await recordExternalEvent(ctx, {
      source: "github",
      team_id: teamId,
      repository: args.repository,
      kind: "pr_opened",
      actor_login: args.author_username,
      actor_avatar_url: args.author_avatar_url,
      title: `Opened PR #${args.pr_number}: ${args.title}`,
      summary: args.body ? args.body.slice(0, 400) : undefined,
      url: prUrl(args.repository, args.pr_number),
      sha: args.head_sha,
      branch: args.head_ref,
      pr_id: prId,
      pr_number: args.pr_number,
      conversation_id: pr.shepherd_conversation_id,
      task_ids: links.task_ids,
      plan_ids: links.plan_ids,
      project_ids: links.project_ids,
      meta: { pr_state: pr.state, head_ref: args.head_ref, base_ref: args.base_ref },
      dedupe_key: `pr_opened:${prId}`,
      happened_at: args.created_at,
      // One that has ended brings no new code now: dated today, it would read as a change made after its own landing.
      ...(open ? {} : { created_at: args.created_at }),
    });

    if (open) {
      await fireTrigger(ctx, "pr_opened", pr);
      await tellHeardBefore(ctx, pr);
    }
    // Its close told no one, having found no row: what that close would have set off happens here.
    else if (!(await endWasHeard(ctx, pr))) await pullRequestEnded(ctx, pr, { previousState: existing?.state ?? "open", defaultBranch: args.default_branch });
    // Its close was heard before closes linked tasks (ct-120903), on a row a sync had stored.
    else if (!existing?.task_ids?.length) await landMerged(ctx, pr, args.default_branch);
    await ctx.scheduler.runAfter(MERGE_STATE_DELAY_MS, internal.prShepherd.refreshMergeState, {
      pr_id: prId,
      attempt: 0,
    });

    await ctx.db.patch(args.event_id, { processed: true });

    return {
      // Names the session to comment about, and a pull request that has ended gets no comment.
      matched_conversation_id: open ? shepherd?._id ?? null : null,
      pr_id: prId,
      team_id: teamId,
      taken: false,
    };
  },
});

export const postPRCommentIfNeeded = internalMutation({
  args: {
    pr_id: v.id("pull_requests"),
    conversation_id: v.id("conversations"),
    repository: v.string(),
    pr_number: v.number(),
  },
  handler: async (ctx, args) => {
    const pr = await ctx.db.get(args.pr_id);
    if (!pr || pr.pr_comment_posted) {
      return { posted: false, reason: "Already posted or PR not found" };
    }
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) {
      return { posted: false, reason: "Conversation not found" };
    }
    const author = await prCommentToken(ctx, pr.team_id, conversation.user_id);
    if (!author.token) return { posted: false, reason: author.reason };
    const conversationUrl = `https://codecast.sh/conversation/${args.conversation_id}`;
    const commentBody = `## 🎙️ Codecast Conversation\n\n**${conversation.title || "Untitled Conversation"}**\n\nThis PR was created during a Codecast session.\n\n[View full conversation →](${conversationUrl})`;
    try {
      void ctx.scheduler.runAfter(0, internal.githubApi.postPRComment, {
        repository: args.repository,
        pr_number: args.pr_number,
        comment_body: commentBody,
        github_access_token: author.token,
        user_id: conversation.user_id,
      });
      await ctx.db.patch(args.pr_id, {
        pr_comment_posted: true,
      });

      return { posted: true };
    } catch (error) {
      console.error("Failed to post PR comment:", error);
      return { posted: false, reason: `Error: ${error}` };
    }
  },
});

const COMMENT_HANDLERS: Record<string, (ctx: any, payload: any, arrived: number) => Promise<boolean>> = {
  "pull_request_review_comment.created": ingestReviewComment,
  "pull_request_review_comment.edited": handleCommentEdited,
  "pull_request_review_comment.deleted": handleCommentDeleted,
  "issue_comment.created": handleIssueCommentCreated,
  "issue_comment.edited": handleCommentEdited,
  "issue_comment.deleted": handleCommentDeleted,
};

const isCommentKind = (eventType: string) => eventType === "issue_comment" || eventType === "pull_request_review_comment";

/**
 * Catch-up sweep for stored deliveries the immediate processors missed (a
 * scheduler drop, a deploy mid-flight) and for the kinds that only ever ran
 * here. Review comments go through the same ingest function as the immediate
 * path, so both produce identical rows, events and wakes. One call takes up to `limit` comments stored after `after` and
 * says where the next goes on (lateWebhooks.comments).
 */
export const processCommentWebhooks = internalMutation({
  args: {
    limit: v.optional(v.number()),
    after: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<{ processed: number; handled: number; next: number | null; results: { event_id: Id<"github_webhook_events">; status: string; error?: string }[] }> => {
    const limit = args.limit ?? 10;
    // Only deliveries no CI drain owns (they carry no ci_repository). CI is over 95% of what GitHub sends, about ten
    // a second: with them in the range, each one stored threw this pass away, so passes ran up to three minutes apart,
    // and a CI backlog filled the batch ahead of the comments (2026-12-25).
    const queue = ctx.db
      .query("github_webhook_events")
      .withIndex("by_ci_pending", (q) => {
        const pending = q.eq("ci_repository", undefined).eq("processed", false);
        return args.after ? pending.gt("_creationTime", args.after) : pending;
      });
    const events: Doc<"github_webhook_events">[] = [];
    let [next, rows, chars]: [number | null, number, number] = [null, 0, 0];
    for await (const event of queue) {
      // Other handled kinds are flipped by their own processors, and can stay here for days.
      if (isCommentKind(event.event_type) || !githubProcessorOf(event.event_type, event.action)) events.push(event);
      if (events.length === limit || ++rows >= READ_ROWS || (chars += event.payload.length) >= READ_CHARS) {
        next = event._creationTime;
        break;
      }
    }

    const results: { event_id: Id<"github_webhook_events">; status: string; error?: string }[] = [];

    for (const event of events) {
      try {
        // Nothing consumes this kind, and leaving it unprocessed makes every
        // later sweep re-read it.
        if (!HANDLED_EVENT_TYPES.has(event.event_type)) {
          await ctx.db.patch(event._id, { processed: true });
          results.push({ event_id: event._id, status: "unhandled" });
          continue;
        }

        // issueSync's handler was scheduled when it was stored, and neither sets this flag nor reads it. A week of
        // these held the whole head of the queue (2026-12-24), and no pull request comment was read.
        if (event.event_type === "issues") {
          await ctx.db.patch(event._id, { processed: true });
          results.push({ event_id: event._id, status: "handled" });
          continue;
        }

        const payload = JSON.parse(event.payload);
        const handler = COMMENT_HANDLERS[`${event.event_type}.${event.action}`];
        if (!handler) {
          results.push({ event_id: event._id, status: "skipped" });
          continue;
        }

        // A comment delivery is done once handled, whether or not it changed a
        // row: an untracked pull request or our own echo stays that way on every
        // retry. Left unprocessed, such rows filled the head of the queue (a bot
        // editing its PR comments, 2026-10-16).
        const applied = !(await waitsForPull(ctx, event, payload)) && (await handler(ctx, payload, arrivedAt(event)));
        await ctx.db.patch(event._id, { processed: true });
        results.push({ event_id: event._id, status: applied ? "processed" : "no-op" });
      } catch (error) {
        results.push({
          event_id: event._id,
          status: "error",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const handled = results.filter((r) => r.status !== "error" && r.status !== "skipped").length;
    return { processed: results.length, handled, next, results };
  },
});

async function handleCommentEdited(ctx: any, payload: any, arrived: number): Promise<boolean> {
  const comment = payload.comment;

  const existing = await ctx.db
    .query("review_comments")
    .withIndex("by_github_comment_id", (q: any) => q.eq("github_comment_id", comment.id))
    .first();

  // Its `created` was lost or is still to come: this text is the newer one, so the comment is stored with it.
  if (!existing) return await (payload.pull_request ? ingestReviewComment : handleIssueCommentCreated)(ctx, payload, arrived);

  const editedAt = new Date(comment.updated_at).getTime();
  // Compared with GitHub's own last edit: `updated_at` moves here too, when a thread is resolved.
  if (isOlderText({ at: existing.github_edited_at, arrived: existing.github_arrived }, { at: editedAt, arrived })) {
    return false;
  }

  await ctx.db.patch(existing._id, {
    content: comment.body,
    updated_at: editedAt,
    github_edited_at: editedAt,
    github_arrived: arrived,
    // An edited ask is a new ask: the next wake lists it again, whoever spoke since.
    ...(existing.content !== comment.body ? { shepherd_listed_at: undefined } : {}),
  });

  return true;
}

async function handleCommentDeleted(ctx: any, payload: any): Promise<boolean> {
  const comment = payload.comment;
  await noteDeletedOnGithub(ctx, comment.id);

  const existing = await ctx.db
    .query("review_comments")
    .withIndex("by_github_comment_id", (q: any) => q.eq("github_comment_id", comment.id))
    .first();

  if (!existing) {
    return false;
  }

  await ctx.db.delete(existing._id);

  return true;
}

async function handleIssueCommentCreated(ctx: any, payload: any, arrived: number): Promise<boolean> {
  const comment = payload.comment;
  const issue = payload.issue;

  if (!issue.pull_request) {
    return false;
  }

  if (comment.body?.includes("codecast_comment_id:")) {
    return false;
  }

  const repository = normalizeRepository(payload.repository.full_name);
  const prNumber = issue.number;

  const pr = await prByNumber(ctx, repository, prNumber);

  if (!pr) {
    return false;
  }

  const existing = await ctx.db
    .query("review_comments")
    .withIndex("by_github_comment_id", (q: any) => q.eq("github_comment_id", comment.id))
    .first();

  if (existing || await wasDeletedOnGithub(ctx, comment.id)) {
    return false;
  }

  if (!(await storePageComment(ctx, pr, comment, arrived))) return false;

  // Stored for everyone, woken on only for a person with a role who is not the
  // author or the session itself. A redelivery stops at the existing row above.
  if (comment.body?.trim() && await mayWakeShepherd(ctx, pr, comment.user, comment.author_association)) {
    await wakeShepherd(ctx, pr._id, "issue_comment_created", `${comment.user.login} on the pull request`);
  }

  return true;
}

// Deliveries past any use. A stored delivery is read for two things only: the
// duplicate check by delivery_id (GitHub retries within hours) and the
// unprocessed queues (by_ci_pending), which drain within
// minutes. Nothing pruned them, so every delivery stayed forever: 2.9M rows and
// 63 GB of Postgres on 2026-10-22, about 160k more a day (ct-60898). A page
// at a time, paced, so the backlog drains without crowding live writes.
//
// Each page starts after the last one it deleted (`after`). Restarting the
// range from the beginning walks every row the earlier pages deleted, whose
// index entries Convex keeps until its retention removes them: 1,900 pages in,
// that walk read nothing and timed out ("too many system operations"),
// stopping the chain on 2026-10-23. The hourly cron starts a chain only when
// none is running (a drain marker, renewed by every page), so one that stopped
// starts again within the hour and a live one is left alone.
export const WEBHOOK_EVENT_RETENTION_MS = 7 * 24 * 3600_000;
const WEBHOOK_EVENT_PRUNE_PAGE = 200;
const WEBHOOK_EVENT_PRUNE_PACE_MS = 5_000;
const WEBHOOK_EVENT_PRUNE_KEY = "github-webhook-events-prune";
const WEBHOOK_EVENT_PRUNE_STALE_MS = 10 * 60_000;

export const pruneWebhookEvents = internalMutation({
  // news_after: where the page of github_news starts, null once those are done.
  args: { after: v.optional(v.number()), news_after: v.optional(v.union(v.number(), v.null())) },
  handler: async (ctx, args) => {
    if (args.after === undefined && !(await claimDrain(ctx, WEBHOOK_EVENT_PRUNE_KEY, { staleMs: WEBHOOK_EVENT_PRUNE_STALE_MS }))) return 0;
    const cutoff = Date.now() - WEBHOOK_EVENT_RETENTION_MS;
    const old = await ctx.db
      .query("github_webhook_events")
      .withIndex("by_creation_time", (q) =>
        args.after === undefined ? q.lt("_creationTime", cutoff) : q.gt("_creationTime", args.after).lt("_creationTime", cutoff))
      .take(WEBHOOK_EVENT_PRUNE_PAGE);
    for (const row of old) await ctx.db.delete(row._id);
    const news_after = args.news_after === null ? null : await pruneNews(ctx, WEBHOOK_EVENT_PRUNE_PAGE, args.news_after);
    if (old.length === WEBHOOK_EVENT_PRUNE_PAGE || news_after !== null) {
      await ctx.scheduler.runAfter(WEBHOOK_EVENT_PRUNE_PACE_MS, internal.githubWebhooks.pruneWebhookEvents, {
        after: old.at(-1)?._creationTime ?? args.after ?? 0,
        news_after,
      });
      await renewDrain(ctx, WEBHOOK_EVENT_PRUNE_KEY, { staleMs: WEBHOOK_EVENT_PRUNE_STALE_MS });
    } else {
      await releaseDrain(ctx, WEBHOOK_EVENT_PRUNE_KEY);
    }
    return old.length;
  },
});
