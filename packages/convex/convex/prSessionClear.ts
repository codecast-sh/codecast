// Opt-in: a session leaves the inbox when its pull request ends.
//
// A person turns on "clear sessions when their pull request merges"
// (users.clear_sessions_on_pr, off when absent), with a second value that also
// covers a pull request closed unmerged. The close webhook (githubWebhooks
// processPRClosedEvent) schedules clearForClosedPr, which dismisses the
// sessions that pushed to the pull request ("committed" links, never the
// "observed" ones that only sat on its branch) and belong to a person who
// opted in. Each person's setting reaches their own sessions only: a
// teammate's session on the same pull request is theirs to clear.
//
// The dismiss is the one a manual dismiss makes (dispatch's patch of
// inbox_dismissed_at, then applyHideTransition: the agent is retired, the
// nested group comes down with it, and a restore undoes it). A team-owned
// session is cleared on its owner's own triage row, as a manual dismiss is.
//
// Left alone: a session still working, asking the person (needs input) or
// parked on a wake of its own (dormant, a snooze included); a pinned one; one
// already dismissed or stopped; a role's seat; a nested session, which its
// lead's dismiss takes.
//
// Webhook redelivery sends the same close twice, and a person may restore a
// session in between. Every committed link is stamped (`cleared_for`) with the
// pull request's end (merged_at, else closed_at) when it is judged, so a
// second run for the same end changes nothing. A reopened pull request that
// ends again has a later end and is judged again.

import { v } from "convex/values";
import { internalMutation } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { applyHideTransition } from "./cleanup";
import { classifyNamedWorkState } from "./conversations";
import { noteWriteCause } from "./lifecycleEvents";
import { isTeamOwnedConversation, recordViewerTriage, viewerTriageFor } from "./lib/viewerTriage";
import { clearsOnPrEnd, parseClearOnPrMode, type ClearOnPrMode } from "@codecast/shared/contracts/prClearSetting";

/** Committed links one pull request judges at a time; a branch that many sessions pushed to is far under it. */
const LINKS_MAX = 200;

/** The setting's one writer (the store's setClearSessionsOnPr rides it); null turns it off. */
export async function setClearSessionsOnPrFor(ctx: { db: any }, userId: Id<"users">, mode: ClearOnPrMode | null): Promise<void> {
  if (mode !== null && !parseClearOnPrMode(mode)) throw new Error("Unknown setting");
  await ctx.db.patch(userId, { clear_sessions_on_pr: mode ?? undefined });
}

/** Why this session must stay, or null when the pull request's end may clear it. */
export async function clearRefusal(ctx: { db: any }, conv: Doc<"conversations">, now: number): Promise<string | null> {
  if (conv.inbox_killed_at) return "it is already stopped";
  if (conv.is_subagent || conv.parent_conversation_id) return "it is nested in another session";
  if (conv.standing_role_id) return "it is a role's standing session";
  // A team session's pin and dismiss are the owner's own, on their triage row (lib/viewerTriage).
  const mine = (await isTeamOwnedConversation(ctx, conv._id, conv)) ? await viewerTriageFor(ctx, conv.user_id, conv._id) : conv;
  if (mine.inbox_dismissed_at) return "it is already dismissed";
  if (mine.inbox_pinned_at) return "a person pinned it";
  // Done only, as retireOnLive judges it: working is running, needs_input waits on the person,
  // dormant waits on a wake of its own (a snooze too), and idle never did the work.
  const { state } = await classifyNamedWorkState(ctx, conv, now);
  return state === "done" ? null : `it is not done (${state})`;
}

/** The dismiss a person's own gesture makes, for the session's owner. */
async function dismissForOwner(ctx: { db: any }, conv: Doc<"conversations">, now: number, cause: string): Promise<void> {
  if (await isTeamOwnedConversation(ctx, conv._id, conv)) {
    await recordViewerTriage(ctx, conv.user_id, conv._id, { inbox_dismissed_at: now });
    return;
  }
  const patch = { inbox_dismissed_at: now };
  await ctx.db.patch(conv._id, patch);
  // `conv` is the pre-patch row: the transition gate reads its old flags. No forceKill: this is a dismiss, not a kill.
  await applyHideTransition(ctx, conv, patch, { cause });
}

/** Judge every committed link of an ended pull request once; the count is the sessions dismissed. */
export async function clearSessionsForEndedPr(ctx: { db: any }, prId: Id<"pull_requests">, now = Date.now()): Promise<{ cleared: number }> {
  const pr = await ctx.db.get(prId);
  if (!pr || (pr.state !== "merged" && pr.state !== "closed")) return { cleared: 0 };
  const merged = pr.state === "merged";
  const end: number = (merged ? (pr.merged_at ?? pr.closed_at) : pr.closed_at) ?? 0;
  const links = await ctx.db.query("pull_request_sessions").withIndex("by_pull_request", (q: any) => q.eq("pull_request_id", prId)).take(LINKS_MAX);
  const owners = new Map<string, boolean>();
  let cleared = 0;
  for (const link of links) {
    if ((link.tier ?? "observed") !== "committed" || link.cleared_for === end) continue;
    await ctx.db.patch(link._id, { cleared_for: end });
    const conv = await ctx.db.get(link.conversation_id);
    if (!conv?.user_id) continue;
    const key = String(conv.user_id);
    if (!owners.has(key)) owners.set(key, clearsOnPrEnd((await ctx.db.get(conv.user_id))?.clear_sessions_on_pr, merged));
    if (!owners.get(key)) continue;
    if (await clearRefusal(ctx, conv, now)) continue;
    await dismissForOwner(ctx, conv, now, merged ? "pr_merged" : "pr_closed");
    cleared++;
  }
  return { cleared };
}

/** Scheduled by the close webhook, in a transaction of its own: a failure here must not undo the event. */
export const clearForClosedPr = internalMutation({
  args: { pr: v.id("pull_requests") },
  handler: async (ctx, args): Promise<{ cleared: number }> => {
    noteWriteCause(ctx, "pr:clearSessions");
    return await clearSessionsForEndedPr(ctx, args.pr);
  },
});
