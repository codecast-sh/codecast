import { openToken } from "./lib/sealed";
import { v } from "convex/values";
import { inlineForeignText } from "@codecast/shared/contracts";
import { internalMutation, internalQuery, internalAction, mutation, query, type ActionCtx } from "./functions";
import { internal } from "./_generated/api";
import { Doc, Id } from "./_generated/dataModel";
import { requireUser } from "./lib/auth";
import { canAccessConversation, canAccessPullRequest } from "./lib/access";
import { patchTask } from "./agentTasks";
import { insertTask } from "./lib/triggerInsert";
import { moveShepherdTask, triggerSpent } from "./lib/agentTaskRows";
import { scheduleTriggerMatch } from "./lib/triggerMatch";
import { recordExternalEvent } from "./externalEvents";
import { foldChecksState, foldShepherdState, prUrl } from "./lib/gitRefs";
import { MAX_COMMENTS, QUIET_REASONS, TERMINAL_REASONS, buildWakePrompt, isCurrentWakeReason, pickWakeReason } from "./lib/prWakePrompt";
import { gatherWakeContext } from "./lib/prWakeContext";
import { isLinked, shepherdOwner } from "./lib/prWakeAuthor";
import { holdsUnread } from "./lib/prWakeUnread";
import { MAX_WAKE_RETRIES, SHEPHERD_MAX_RUNTIME_MS, chainLive, newChainMark, wakeRetryDelay } from "./lib/prWakeRetry";
import { syncPullRequestSessions } from "./lib/prSessions";
import { checksOnHead } from "./lib/checkEntries";
import { checksHeardOf, headNews, knownSince, noteNews, pullNews } from "./lib/githubNews";
import { settleOnPull } from "./lib/codeChangePull";
import { GITHUB_API_BASE, fetchMergeState, type MergeStateResult } from "./prMergeState";
import { sweepBaseValidator, type SweepBase } from "./lib/baseSweep";
import { getPullRequest, moveRowPartFields, splitPrPatch, withPrParts } from "./lib/prParts";
import { installationAccess, installationTokenForPR, recordAppAccess, type InstallationAccess } from "./lib/prAppAccess";

// GitHub computes mergeability lazily after a push; a repository with hundreds
// of open PRs takes minutes to answer for all of them, so each retry waits
// twice as long as the one before (15s, 30s, 60s, 120s).
const mergeStateRetryMs = (attempt: number) => 15_000 * 2 ** attempt;
const MAX_MERGE_STATE_ATTEMPTS = 4;
const RETIRE_RETRY_MS = 5 * 60 * 1000;
const MAX_RETIRE_ATTEMPTS = 12;

type Ctx = { db: any; scheduler?: any };
type PR = Doc<"pull_requests">;

// ── Folding PR state ──

/**
 * Fire a derived pull request trigger.
 *
 * Standing triggers are armed on names like "pr_check_failed" rather than the
 * raw GitHub event kinds, so a task can wait for the thing that matters instead
 * of decoding webhook payloads. Every derived event is about exactly one pull
 * request, so the repository and number always ride along and a trigger that
 * names a pr_number only fires for that one.
 */
export async function firePrTrigger(
  ctx: Parameters<typeof scheduleTriggerMatch>[0],
  eventType: string,
  pr: Doc<"pull_requests">,
): Promise<void> {
  await scheduleTriggerMatch(ctx, {
    event_type: eventType,
    repository: pr.repository,
    pr_number: pr.number,
    team_id: pr.team_id,
  });
}

/**
 * The one writer for a pull request row that keeps its folded fields honest.
 *
 * Every webhook processor patches through here, so `checks_state` always agrees
 * with `checks`, `shepherd_state` always agrees with the whole row, and the
 * session card's `pr_status` is refreshed in the same breath. Returns the row
 * as it now stands, plus what the folded state was before, so a caller can tell
 * a real transition from a repeat.
 */
export async function patchPullRequest(
  ctx: Ctx,
  prId: Id<"pull_requests">,
  updates: Record<string, any>,
): Promise<{ pr: PR; previousState: string | undefined; stateChanged: boolean } | null> {
  const row = await ctx.db.get(prId);
  if (!row) return null;
  const before = await withPrParts(ctx, row);

  const patch: Record<string, any> = { ...updates };
  const merged: any = { ...before, ...patch };
  // Whatever brings another head (a push, an edit, a read from GitHub), the checks follow it here and nowhere else.
  const head = patch.head_sha ?? before.head_sha;
  // Checks are written to a pull request only at their commit, and statuses while it is open: the rest were kept by commit.
  if (head && (head !== before.head_sha || (patch.state === "open" && before.state !== "open"))) {
    patch.checks = merged.checks = checksOnHead(before as any, head, await checksHeardOf(ctx, before.repository, head));
  }
  if ("checks" in patch) {
    merged.checks_state = foldChecksState(merged.checks);
    patch.checks_state = merged.checks_state;
  }

  const previousState = before.shepherd_state;
  const state = foldShepherdState(merged);
  if (state !== previousState) {
    patch.shepherd_state = state;
    patch.shepherd_state_at = Date.now();
  }
  // Write only what changed: the merge-state poll and the CI drain mostly re-send what GitHub told us (ct-60898).
  for (const key of Object.keys(patch)) {
    if (JSON.stringify(patch[key]) === JSON.stringify((before as any)[key])) delete patch[key];
  }
  // Part fields go to their own rows (lib/prParts.ts, ct-101301); the row is patched only when its own fields
  // moved (updated_at alone is not a move), and a row still carrying part fields sheds them here, once.
  const { main, side } = splitPrPatch(patch);
  const strip = await moveRowPartFields(ctx, row, side);
  const rowMoved = Object.keys(main).some((key) => key !== "updated_at");
  if (rowMoved || Object.keys(strip).length) await ctx.db.patch(prId, rowMoved ? { ...main, ...strip, updated_at: main.updated_at ?? Date.now() } : strip);
  const after = (await getPullRequest(ctx, prId)) as PR;
  await syncPullRequestSessions(ctx, after);

  if (after.shepherd_conversation_id) {
    await refreshConversationPrStatus(ctx, after.shepherd_conversation_id);
  }
  if (after.state === "merged" || after.state === "closed") {
    await closeOutShepherd(ctx, after, after.state);
  }
  // One that closed holds its change's task no longer, and one that came back does (changes.md CH8).
  if (after.state !== before.state) await settleOnPull(ctx, after);
  // Tasks waiting on this PR settle in a transaction of their own, from every
  // path that moves it (webhook, refresh, reconcile): task-graph.md TG2.
  if (after.waiting_task_ids?.length && (after.state !== before.state || after.checks_state !== before.checks_state)) {
    await ctx.scheduler?.runAfter(0, internal.taskWaits.settlePr, { pr_id: prId });
  }

  return { pr: after, previousState, stateChanged: state !== previousState };
}

/**
 * The reviewers' verdict, recomputed from the latest review each reviewer left.
 *
 * A "commented" review says nothing about whether the PR may land, and a
 * dismissed one has been withdrawn, so neither counts. One outstanding request
 * for changes outranks any number of approvals.
 */
export async function recomputeReviewDecision(ctx: Ctx, pr: PR): Promise<string> {
  const reviews = await ctx.db
    .query("reviews")
    .withIndex("by_pull_request", (q: any) => q.eq("pull_request_id", pr._id))
    .collect();

  const latest = new Map<string, any>();
  for (const review of reviews) {
    if (review.state !== "approved" && review.state !== "changes_requested") continue;
    const who = review.author_github_username ?? String(review.reviewer_user_id ?? "");
    if (!who) continue;
    const prior = latest.get(who);
    if (!prior || (review.submitted_at ?? 0) >= (prior.submitted_at ?? 0)) latest.set(who, review);
  }

  const verdicts = [...latest.values()].map((r) => r.state);
  if (verdicts.includes("changes_requested")) return "changes_requested";
  if (verdicts.includes("approved")) return "approved";
  if ((pr.requested_reviewers ?? []).length > 0) return "review_required";
  return "none";
}

/**
 * Mirror the pull request a session shepherds onto its conversation row, so the
 * inbox card and the thread panel can show it without a second query. An open
 * PR wins over a merged one; when the session shepherds nothing, the field is
 * cleared rather than left describing a PR that closed last week.
 */
export async function refreshConversationPrStatus(
  ctx: Ctx,
  conversationId: Id<"conversations">,
): Promise<void> {
  const conversation = await ctx.db.get(conversationId);
  if (!conversation) return;

  const prs: PR[] = await ctx.db
    .query("pull_requests")
    .withIndex("by_shepherd_conversation", (q: any) => q.eq("shepherd_conversation_id", conversationId))
    .collect();

  const open = prs.filter((pr) => pr.state === "open").sort((a, b) => b.updated_at - a.updated_at);
  const rest = prs.sort((a, b) => b.updated_at - a.updated_at);
  const chosen = open[0] ?? rest[0];

  if (!chosen) {
    if (conversation.pr_status) await ctx.db.patch(conversationId, { pr_status: undefined });
    return;
  }

  const next = {
    pr_id: chosen._id,
    repository: chosen.repository,
    number: chosen.number,
    title: chosen.title,
    state: chosen.shepherd_state ?? foldShepherdState(chosen),
    at: Date.now(),
    team_id: chosen.team_id,
  };
  const current = conversation.pr_status;
  const same =
    current &&
    String(current.pr_id) === String(next.pr_id) &&
    current.state === next.state &&
    current.title === next.title &&
    String(current.team_id) === String(next.team_id);
  if (same) return;

  await ctx.db.patch(conversationId, { pr_status: next });
}

// ── The standing trigger ──

/** What the trigger's row says of it. A fixed sentence: one made from the prompt would describe only the first message. */
const SHEPHERD_SUMMARY = "Wakes this session when its pull request needs it.";

/**
 * The pull request's standing trigger, created on first need.
 *
 * It is an event trigger with nothing that fires it automatically: `wake` below
 * is the only thing that ever sets its run_at. The event filter exists so the
 * row is addressable and so a person can see, in their trigger list, which pull
 * request it belongs to.
 */
export async function ensureShepherdTask(ctx: Ctx, pr: PR): Promise<Id<"agent_tasks"> | null> {
  if (!pr.shepherd_enabled || !pr.shepherd_conversation_id || pr.state !== "open") return null;

  if (pr.shepherd_task_id) {
    const existing = await ctx.db.get(pr.shepherd_task_id);
    if (existing) {
      if (existing.status !== "scheduled" && existing.status !== "running") return null;
      await moveTrigger(ctx, existing, pr, pr.shepherd_conversation_id);
      return pr.shepherd_task_id;
    }
  }

  const conversation = await ctx.db.get(pr.shepherd_conversation_id);
  if (!conversation) return null;

  const { id } = await insertTask(ctx as any, conversation.user_id, {
    title: `Shepherd ${inlineForeignText(pr.title) || "a pull request"}`,
    prompt: buildWakePrompt({ pr: await withPrParts(ctx, pr, ["merge", "checks"]), reason: "bound" }),
    originating_conversation_id: String(pr.shepherd_conversation_id),
    project_path: conversation.project_path,
    schedule_type: "event",
    event_filter: { event_type: "pr_shepherd", repository: pr.repository, pr_number: pr.number },
    mode: "apply",
    max_runtime_ms: SHEPHERD_MAX_RUNTIME_MS,
    display_summary: SHEPHERD_SUMMARY,
  });

  await ctx.db.patch(pr._id, { shepherd_task_id: id });
  return id;
}

/**
 * Move the trigger to the session that now shepherds its pull request. Its text was built for the session it leaves, so it is
 * built again for the new one, with the reason of a wake still due. What a run reported stays with
 * the session it ran in.
 */
async function moveTrigger(ctx: Ctx, task: Doc<"agent_tasks">, pr: PR, conversationId: Id<"conversations">): Promise<void> {
  if (String(task.originating_conversation_id) === String(conversationId)) return;
  await moveShepherdTask(ctx, task, conversationId);
  const moved = (await ctx.db.get(task._id)) as Doc<"agent_tasks">;
  if (String(moved.originating_conversation_id) !== String(conversationId)) return;
  const fresh = ((await getPullRequest(ctx, pr._id, ["merge", "checks"])) as PR | null) ?? pr;
  const context = await gatherWakeContext(ctx, fresh, holdsUnread(fresh, task) ? fresh.shepherd_last_wake_at : undefined);
  await patchTask(ctx, moved, {
    prompt: buildWakePrompt({ pr: fresh, ...context, reason: (task.run_at != null && fresh.shepherd_last_wake_reason) || "bound" }),
    last_run_summary: undefined,
    display_summary: SHEPHERD_SUMMARY,
    display_title: undefined,
  });
}

/** Stand the trigger down. Used when the PR ends and when a person turns it off. */
export async function retireShepherdTask(ctx: Ctx, pr: PR, summary?: string): Promise<void> {
  if (!pr.shepherd_task_id) return;
  const task = await ctx.db.get(pr.shepherd_task_id);
  // Standing down a trigger a kill had cancelled: restoring that session must not re-arm it.
  if (task?.canceled_on_kill_at) await patchTask(ctx, task, { canceled_on_kill_at: undefined });
  if (!task || task.status === "completed" || task.status === "cancelled") return;
  await patchTask(ctx, task, {
    status: "completed", run_at: undefined, lease_holder: undefined, lease_expires_at: undefined,
    ...(summary ? { last_run_summary: summary } : {}),
  });
}

/**
 * Hand the shepherd a fresh briefing and let it run.
 *
 * A trigger that is mid-run cannot be re-prompted without losing the run, so
 * the wake retries with growing waits until the run has surely ended (see
 * lib/prWakeRetry). Rebuilding the prompt on the retry is the point: what lands
 * is what is true when the agent is free, not what was true when the webhook
 * arrived.
 *
 * One live chain per pull request, named by `shepherd_wake_chain_until`: a wake
 * that finds the run going joins the chain while its mark is in the future,
 * else starts one, and the chain's handover takes every waiting reason at once.
 * Each retry carries its chain's mark and stops, changing nothing, when the row
 * holds another (handed over, given up, or a newer chain's). A retry from before
 * the mark existed carries none and counts as a new wake.
 */
export async function wakeShepherd(
  ctx: Ctx,
  prId: Id<"pull_requests">,
  reason: string,
  detail?: string,
  attempt = 0,
  chain?: number,
): Promise<{ woken: boolean; reason?: string }> {
  const pr = (await ctx.db.get(prId)) as PR | null;
  if (!pr) return { woken: false, reason: "no_pr" };
  const now = Date.now();
  if (attempt > 0 && chain == null) attempt = 0;
  if (attempt > 0 && chain !== pr.shepherd_wake_chain_until) return { woken: false, reason: "delivered" };
  // Nothing waits on a shepherd that is off or over: a reason left behind would
  // read as a chain in flight when the shepherd comes back.
  if (!pr.shepherd_enabled || !pr.shepherd_conversation_id || pr.state !== "open") {
    if (pr.shepherd_pending_reasons?.length || pr.shepherd_wake_chain_until != null) {
      await ctx.db.patch(prId, { shepherd_pending_reasons: [], shepherd_wake_chain_until: undefined });
    }
    return { woken: false, reason: !pr.shepherd_enabled || !pr.shepherd_conversation_id ? "disabled" : "terminal" };
  }
  if (QUIET_REASONS.has(reason) || TERMINAL_REASONS.has(reason)) return { woken: false, reason: "not_actionable" };

  const taskId = await ensureShepherdTask(ctx, pr);
  if (!taskId) {
    // Finished without the pull request hearing of it: stop showing it as watched.
    const spent = pr.shepherd_task_id ? await ctx.db.get(pr.shepherd_task_id) : null;
    if (spent && triggerSpent(spent.status)) await ctx.db.patch(prId, { shepherd_enabled: false });
    // A paused trigger ends this chain here: its mark must not pass for a live one after the resume.
    if (attempt > 0) await ctx.db.patch(prId, { shepherd_wake_chain_until: undefined });
    return { woken: false, reason: "no_task" };
  }

  const task = await ctx.db.get(taskId);
  if (!task) return { woken: false, reason: "no_task" };

  // Remember this reason whether or not the wake lands now. A shepherd that is
  // mid-run collects several before it is free, and the newest is rarely the
  // most urgent one to lead with.
  const stored = pr.shepherd_pending_reasons ?? [];
  const pending = stored.filter((r) => isCurrentWakeReason(pr, r));
  if (!pending.includes(reason) && (attempt === 0 || isCurrentWakeReason(pr, reason))) pending.push(reason);
  if (pending.length === 0) {
    await ctx.db.patch(prId, { shepherd_pending_reasons: [], ...(attempt > 0 ? { shepherd_wake_chain_until: undefined } : {}) });
    return { woken: false, reason: "not_actionable" };
  }

  if (task.status === "running") {
    // A write only when the list changed, not on every try.
    if (pending.length !== stored.length || pending.some((r, i) => r !== stored[i])) {
      await ctx.db.patch(prId, { shepherd_pending_reasons: pending });
    }
    // Past the run's own limit it is not coming back: let go of the reasons and
    // the mark, so nothing passes for a chain in flight. The next wake rebuilds
    // from the rows. Only this chain's own retry gets here with its number.
    if (attempt >= MAX_WAKE_RETRIES) {
      await ctx.db.patch(prId, { shepherd_pending_reasons: [], shepherd_wake_chain_until: undefined });
      return { woken: false, reason: "still_running" };
    }
    if (attempt === 0 && chainLive(pr.shepherd_wake_chain_until, now)) return { woken: false, reason: "joined" };
    const mark = attempt === 0 ? newChainMark(now) : chain;
    if (attempt === 0) await ctx.db.patch(prId, { shepherd_wake_chain_until: mark });
    await ctx.scheduler?.runAfter(wakeRetryDelay(attempt), internal.prShepherd.wake, {
      pr_id: prId,
      reason,
      detail,
      attempt: attempt + 1,
      chain: mark,
    });
    return { woken: false, reason: "retry_scheduled" };
  }

  const { headline, others } = pickWakeReason(pending);

  // Re-read immediately before building. Everything above may have written to
  // the row, and a prompt that describes a head commit the branch has already
  // moved past sends the shepherd after the wrong commit.
  const fresh = ((await getPullRequest(ctx, prId, ["merge", "checks"])) as PR | null) ?? pr;
  const context = await gatherWakeContext(ctx, fresh, holdsUnread(fresh, task) ? fresh.shepherd_last_wake_at : undefined);
  const prompt = buildWakePrompt({
    pr: fresh,
    ...context,
    reason: headline,
    // The detail belongs to the reason that was passed in. It only describes
    // the headline when they are the same event.
    detail: headline === reason ? detail : undefined,
    other_reasons: others,
  });

  await patchTask(ctx, task, {
    prompt,
    status: "scheduled",
    run_at: Date.now(),
  });

  // Stamp the page comments this wake listed for the first time: only a word
  // spoken after this moment can have answered them (lib/prOutstanding).
  const stamped = new Set<string>();
  for (const c of context.comments.slice(-MAX_COMMENTS)) {
    if (!c.id || c.file_path || c.listed) continue;
    await ctx.db.patch(c.id as Id<"review_comments">, { shepherd_listed_at: now });
    stamped.add(c.id);
  }
  // The message this one replaces was never read: what it listed and this one does not is not listed any more.
  for (const id of context.unlisted) if (!stamped.has(String(id))) await ctx.db.patch(id, { shepherd_listed_at: undefined });

  await ctx.db.patch(prId, {
    shepherd_last_wake_at: now,
    shepherd_last_wake_reason: headline,
    shepherd_wake_count: (pr.shepherd_wake_count ?? 0) + 1,
    // Handed over, so the slate is clean for whatever arrives next, and any
    // chain still retrying finds its mark gone and stops.
    shepherd_pending_reasons: [],
    shepherd_wake_chain_until: undefined,
  });

  await refreshConversationPrStatus(ctx, pr.shepherd_conversation_id);
  return { woken: true };
}

/**
 * What keeps people from waking this shepherd, for its line on the page: its owner has no linked GitHub account, so
 * only teammates with one wake it (lib/prWakeAuthor). Null when nothing does, or the pull request is not the caller's to see.
 */
export const wakeLimits = query({
  args: { pr_id: v.id("pull_requests") },
  handler: async (ctx, args): Promise<{ owner_unlinked: true; mine: boolean } | null> => {
    const userId = await requireUser(ctx);
    const pr = await ctx.db.get(args.pr_id);
    if (!pr?.shepherd_enabled || pr.state !== "open" || !(await canAccessPullRequest(ctx, userId, pr))) return null;
    const owner = await shepherdOwner(ctx, pr);
    return owner && !isLinked(owner) ? { owner_unlinked: true, mine: owner.userId === String(userId) } : null;
  },
});

export const wake = internalMutation({
  args: {
    pr_id: v.id("pull_requests"),
    reason: v.string(),
    detail: v.optional(v.string()),
    attempt: v.optional(v.number()),
    // The mark of the retry chain this try belongs to (shepherd_wake_chain_until). None on a retry scheduled before the mark existed.
    chain: v.optional(v.number()),
    // A review's GitHub id. When codecast already handed that review to the
    // owning session as a message, this wake has nothing left to say.
    unless_delivered_review: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    if (args.unless_delivered_review != null) {
      const review = await ctx.db
        .query("reviews")
        .withIndex("by_github_review_id", (q) => q.eq("github_review_id", args.unless_delivered_review))
        .first();
      if (review?.session_delivered_at) return { woken: false, reason: "delivered_directly" };
    }
    return await wakeShepherd(ctx, args.pr_id, args.reason, args.detail, args.attempt ?? 0, args.chain);
  },
});

/**
 * Stand the trigger down after the final run has had its chance.
 *
 * Called on a delay from the merge/close wake so the agent still gets to close
 * the work out; it waits again rather than cutting a run short.
 */
export const retire = internalMutation({
  args: {
    pr_id: v.id("pull_requests"),
    attempt: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<{ retired: boolean }> => {
    const pr = await ctx.db.get(args.pr_id);
    if (!pr?.shepherd_task_id) return { retired: false };
    if (pr.state === "open" && pr.shepherd_enabled) return { retired: false };
    const task = await ctx.db.get(pr.shepherd_task_id);
    if (!task || task.status === "completed") return { retired: false };

    const attempt = args.attempt ?? 0;
    if (task.status === "running" && attempt < MAX_RETIRE_ATTEMPTS) {
      await ctx.scheduler.runAfter(RETIRE_RETRY_MS, internal.prShepherd.retire, {
        pr_id: args.pr_id,
        attempt: attempt + 1,
      });
      return { retired: false };
    }

    await retireShepherdTask(ctx, pr);
    return { retired: true };
  },
});

/** Bind a pull request to the session that will shepherd it. */
export async function bindShepherd(
  ctx: Ctx,
  pr: PR,
  conversationId: Id<"conversations"> | undefined,
  enabled: boolean,
): Promise<void> {
  const patch: Record<string, any> = { shepherd_enabled: enabled && pr.state === "open", shepherd_pending_reasons: [], shepherd_wake_chain_until: undefined };
  if (enabled && pr.shepherd_task_id) {
    const task = await ctx.db.get(pr.shepherd_task_id);
    if (task && task.status !== "scheduled" && task.status !== "running") {
      await retireShepherdTask(ctx, pr);
      patch.shepherd_task_id = undefined;
    }
  }
  if (conversationId) patch.shepherd_conversation_id = conversationId;
  await ctx.db.patch(pr._id, patch);

  const updated = (await ctx.db.get(pr._id)) as PR;
  if (updated.shepherd_enabled && updated.shepherd_conversation_id) {
    await ensureShepherdTask(ctx, updated);
  } else {
    await retireShepherdTask(ctx, updated);
  }
  if (updated.shepherd_conversation_id) {
    await refreshConversationPrStatus(ctx, updated.shepherd_conversation_id);
  }
}

export const bindPRToConversation = internalMutation({
  args: {
    pr_id: v.id("pull_requests"),
    conversation_id: v.id("conversations"),
    enabled: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const pr = await ctx.db.get(args.pr_id);
    if (!pr) return { ok: false };
    if (args.enabled === undefined) {
      await patchPullRequest(ctx, pr._id, {
        shepherd_conversation_id: args.conversation_id,
        shepherd_enabled: pr.shepherd_enabled ?? false,
      });
    } else {
      await bindShepherd(ctx, pr, args.conversation_id, args.enabled);
    }
    return { ok: true };
  },
});

export const setShepherd = mutation({
  args: {
    pr_id: v.id("pull_requests"),
    conversation_id: v.optional(v.id("conversations")),
    enabled: v.boolean(),
  },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    const pr = await ctx.db.get(args.pr_id);
    if (!pr || !(await canAccessPullRequest(ctx, userId, pr))) throw new Error("Pull request not found");

    if (args.conversation_id) {
      const conversation = await ctx.db.get(args.conversation_id);
      if (!conversation || !(await canAccessConversation(ctx, userId, conversation))) {
        throw new Error("Conversation not found");
      }
    }

    await bindShepherd(ctx, pr, args.conversation_id, args.enabled);
    return { ok: true };
  },
});

export const getPR = internalQuery({
  args: { pr_id: v.id("pull_requests") },
  handler: async (ctx, args) => await ctx.db.get(args.pr_id),
});

// ── Merge state ──
//
// GitHub computes "does this still merge" lazily: the first read after a push
// answers `mergeable: null` and kicks off the computation. So this runs on a
// delay, and re-runs itself a few times while the answer is still null.

export const applyMergeState = internalMutation({
  args: {
    pr_id: v.id("pull_requests"),
    mergeable: v.optional(v.union(v.boolean(), v.null())),
    mergeable_state: v.optional(v.string()),
    head_sha: v.optional(v.string()),
    base_sha: v.optional(v.string()),
    draft: v.optional(v.boolean()),
    requested_reviewers: v.optional(v.array(v.string())),
    behind_by: v.optional(v.number()),
    state: v.optional(v.string()),
    // GitHub's time on what was read, and when it was asked. Optional: a read begun before this deploy sends none.
    said_at: v.optional(v.number()),
    read_at: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<{ retry: boolean }> => {
    const before = await ctx.db.get(args.pr_id);
    if (!before) return { retry: false };

    // GitHub can answer with how things stood before a delivery we have worked off already, and two reads can be written in
    // the other order than they were asked. Such a read is neither written nor told: after a delivery GitHub is asked
    // again, and a later read has written all that this one would.
    const read_at = args.read_at ?? Date.now();
    const said_at = args.said_at ?? read_at;
    if (await knownSince(ctx, pullNews(before.github_pr_id), said_at, read_at)) return { retry: true };
    if (await knownSince(ctx, headNews(before.github_pr_id), said_at, read_at)) return { retry: false };
    // Noted also when it only confirms the row, or an older push still to come would take the head back.
    if (args.said_at !== undefined) await noteNews(ctx, { about: headNews(before.github_pr_id), said_at }, read_at);

    // `mergeable: null` is not an answer, it is "ask again in a moment", and
    // GitHub gives it after every push to the base branch. Writing it down
    // used to drop a conflicted PR to "behind" (the fold only calls conflicts
    // on a definite `false`), and the retry 15s later put it back, so every
    // commit to main wrote a pr_behind/pr_conflict pair into the timeline.
    // Each field is written only when it carries an answer, so an unknown
    // never overwrites what GitHub last told us.
    const patch: Record<string, any> = {};
    if (args.mergeable === true || args.mergeable === false) patch.mergeable = args.mergeable;
    if (args.mergeable_state !== undefined && args.mergeable_state !== "unknown") {
      patch.mergeable_state = args.mergeable_state;
    }
    if (args.head_sha) patch.head_sha = args.head_sha;
    if (args.base_sha) patch.base_sha = args.base_sha;
    if (args.draft !== undefined) patch.draft = args.draft;
    if (args.requested_reviewers) patch.requested_reviewers = args.requested_reviewers;
    if (args.behind_by !== undefined) patch.behind_by = args.behind_by;

    const result = await patchPullRequest(ctx, args.pr_id, patch);
    if (!result) return { retry: false };

    // Only a real change is worth an event or a wake: this refresh runs on
    // every push and every merge-state poll, and most of those change nothing.
    if (result.stateChanged) {
      const state = result.pr.shepherd_state;
      const eventKind =
        state === "conflicts" ? "pr_conflict" : state === "behind" ? "pr_behind" : "pr_ready";
      // The prompt already spells out what each state means, so a detail that
      // repeats it reads as a stutter ("...merges cleanly: ...merges cleanly").
      // Say something the sentence does not already carry, or say nothing.
      const detail =
        state === "conflicts"
          ? result.pr.base_ref
            ? `against ${result.pr.base_ref}`
            : undefined
          : state === "behind"
            ? `${result.pr.behind_by ?? 0} commit${result.pr.behind_by === 1 ? "" : "s"} behind ${result.pr.base_ref ?? "the base branch"}`
            : undefined;

      if (state === "conflicts" || state === "behind" || result.previousState === "conflicts" || result.previousState === "behind") {
        await recordExternalEvent(ctx, {
          source: "github",
          team_id: result.pr.team_id,
          repository: result.pr.repository,
          kind: eventKind,
          title:
            state === "conflicts"
              ? `PR #${result.pr.number} has conflicts`
              : state === "behind"
                ? `PR #${result.pr.number} is behind ${result.pr.base_ref ?? "its base"}`
                : `PR #${result.pr.number} merges cleanly again`,
          url: prUrl(result.pr.repository, result.pr.number),
          pr_id: result.pr._id,
          pr_number: result.pr.number,
          branch: result.pr.head_ref,
          conversation_id: result.pr.shepherd_conversation_id,
          task_ids: result.pr.task_ids,
          meta: {
            behind_by: result.pr.behind_by,
            mergeable_state: result.pr.mergeable_state,
            shepherd_state: state,
          },
          dedupe_key: `merge_state:${result.pr._id}:${state}:${result.pr.head_sha ?? ""}:${result.pr.behind_by ?? 0}`,
        });

        await firePrTrigger(ctx, eventKind, result.pr);

        await wakeShepherd(
          ctx,
          result.pr._id,
          state === "conflicts" ? "conflict" : state === "behind" ? "behind" : "ready",
          detail,
        );
      }
    }

    return { retry: args.mergeable === null || args.mergeable === undefined };
  },
});

/**
 * What a merge state refresh reads with when the team's App installation cannot serve: the pull request author's own
 * token, when the author owns a linked session (githubWebhooks.getAuthorTokenForPR). Only the two refreshes below use
 * it, since nobody's account is acting through them: not the details view a person opens (prDetails.refresh), not the
 * CLI (prCli), not the base sweep's read of a branch head, and not a comment mirror. No other member's token is ever
 * used.
 */
const authorToken = (ctx: ActionCtx, pr: PR): Promise<string | null> =>
  ctx.runQuery(internal.githubWebhooks.getAuthorTokenForPR, { pr_id: pr._id });

export const refreshMergeState = internalAction({
  args: {
    pr_id: v.id("pull_requests"),
    attempt: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<MergeStateResult> => {
    const attempt = args.attempt ?? 0;
    const result = await fetchMergeState(ctx, args.pr_id, async (pr) => (await installationTokenForPR(ctx, pr)) ?? (await authorToken(ctx, pr)));
    if (result.retry && attempt < MAX_MERGE_STATE_ATTEMPTS) {
      await ctx.scheduler.runAfter(mergeStateRetryMs(attempt), internal.prShepherd.refreshMergeState, {
        pr_id: args.pr_id,
        attempt: attempt + 1,
      });
    }
    return result;
  },
});

// A push to a base branch touches every open PR aimed at it, and a busy repo
// has hundreds. One job per PR filled the scheduler's ten slots with GitHub
// round trips for minutes after each merge to main (meadowlark, ~212 PRs, ~425
// jobs a push), so every other scheduled write in prod waited behind them.
// A batch holds one slot and runs a few requests at a time.
const MERGE_STATE_BATCH_SIZE = 100;
const MERGE_STATE_BATCH_CONCURRENCY = 4;

/** Schedule merge state refreshes for many pull requests at once. */
export async function scheduleMergeStateRefreshes(
  ctx: { scheduler: any },
  prIds: Id<"pull_requests">[],
  delayMs: number,
  base?: SweepBase,
): Promise<void> {
  for (let i = 0; i < prIds.length; i += MERGE_STATE_BATCH_SIZE) {
    await ctx.scheduler.runAfter(delayMs, internal.prShepherd.refreshMergeStates, {
      pr_ids: prIds.slice(i, i + MERGE_STATE_BATCH_SIZE),
      attempt: 0,
      ...(base ? { base } : {}),
    });
  }
}

/** True when GitHub's head of `base.branch` is a later commit than the push this sweep was scheduled for. */
export async function basePushedSince(repository: string, base: SweepBase, token: string): Promise<boolean> {
  const response = await fetch(`${GITHUB_API_BASE}/repos/${repository}/branches/${encodeURIComponent(base.branch)}`, {
    headers: { Authorization: `Bearer ${await openToken(token, "github")}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
  }).catch(() => null);
  if (!response?.ok) return false;
  const head = (await response.json().catch(() => null))?.commit?.sha;
  return typeof head === "string" && head !== base.sha;
}

export const refreshMergeStates = internalAction({
  args: {
    pr_ids: v.array(v.id("pull_requests")),
    attempt: v.number(),
    base: v.optional(sweepBaseValidator),
  },
  handler: async (ctx, args): Promise<void> => {
    // The installation is asked once for each team and repository, and a refusal is shared like a token: asking again
    // for every PR is how one refused key filled the backend's action slots (ct-118182). Each PR's row still records
    // the answer, and an author's own token never travels: the fallback answers for that PR's own author only.
    const apps = new Map<string, Promise<InstallationAccess>>();
    const tokenFor = async (pr: PR): Promise<string | null> => {
      const key = `${pr.team_id}:${pr.repository}`;
      const asked = apps.get(key) ?? installationAccess(ctx, pr.repository, pr.team_id);
      apps.set(key, asked);
      const { token, access } = await asked;
      await recordAppAccess(ctx, pr._id, access, pr.github_app_access);
      return token ?? (await authorToken(ctx, pr));
    };

    if (args.base && args.attempt === 0 && args.pr_ids.length > 0) {
      const first: PR | null = await ctx.runQuery(internal.prShepherd.getPR, { pr_id: args.pr_ids[0] });
      const token = first ? await tokenFor(first) : null;
      if (first && token && (await basePushedSince(first.repository, args.base, token))) return;
    }

    const queue = [...args.pr_ids];
    const unanswered: Id<"pull_requests">[] = [];
    const worker = async () => {
      for (let id = queue.shift(); id; id = queue.shift()) {
        try {
          const result = await fetchMergeState(ctx, id, tokenFor);
          if (result.retry) unanswered.push(id);
        } catch (error) {
          console.error(`[prShepherd] merge state refresh failed for ${id}:`, error);
        }
      }
    };
    await Promise.all(Array.from({ length: MERGE_STATE_BATCH_CONCURRENCY }, worker));

    if (unanswered.length > 0 && args.attempt < MAX_MERGE_STATE_ATTEMPTS) {
      await ctx.scheduler.runAfter(mergeStateRetryMs(args.attempt), internal.prShepherd.refreshMergeStates, {
        pr_ids: unanswered,
        attempt: args.attempt + 1,
      });
    }
  },
});

export async function closeOutShepherd(ctx: Ctx, pr: PR, reason: "merged" | "closed"): Promise<void> {
  await ctx.db.patch(pr._id, { shepherd_enabled: false, shepherd_pending_reasons: [], shepherd_wake_chain_until: undefined });
  await retireShepherdTask(ctx, pr,
    `Verified ${prUrl(pr.repository, pr.number)} ${reason}; retired PR shepherding. This does not verify completion of an in-flight run or linked tasks.`);
}
