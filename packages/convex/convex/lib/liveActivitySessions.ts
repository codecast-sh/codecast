// The sessions on the Lock Screen strip: which of a person's live sessions it
// shows and what each says about itself. liveActivity.ts merges and pushes them.

import type { Doc, Id } from "../_generated/dataModel";
import { listLiveManagedSessions } from "./liveSessions";
import { maskedSessionError, readsSessionAccount, sessionAccountNames, sessionErrorFor } from "./poolLogins";
import { auqQuestionPreview, notifPreview } from "../notifications";
import { deriveConversationVerdict } from "./conversationVerdict";
import { needsInputKind, HEARTBEAT_ALIVE_MS } from "../inboxFilters";
import { isAgentSpawnedConversation } from "../ccAccountsShared";
import { stripLiveActivitySession } from "./pushRelay";
import { pushesStrippedFor } from "./pushPrivacy";
import { focusHolds } from "./priorityFocus";
import { groupMemo } from "./priorityGroup";
import {
  LIVE_ACTIVITY_DETAIL_LIMIT,
  LIVE_ACTIVITY_FAILED_LINGER_MS,
  clipLiveActivityText,
  liveActivityStatusOf,
  type LiveActivitySessionInput,
} from "@codecast/shared/contracts";

function basename(path: string | undefined | null): string | null {
  if (!path) return null;
  const parts = path.replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] || null;
}

function firstLine(text: string | undefined | null): string | null {
  const line = (text ?? "").split("\n").find((l) => l.trim().length > 0);
  return line ? line.trim() : null;
}

// Rows the strip never shows, mirroring the needs-input push's etiquette: the
// user's own live sessions, not the machinery under them. Workers of a fleet
// are represented by their lead; a schedule run parks idle after every turn by
// design; a hidden row was filed away by the person.
function isStripCandidate(conv: any): boolean {
  if (!conv || !conv.message_count) return false;
  if (conv.inbox_killed_at || conv.inbox_stashed_at || conv.inbox_dismissed_at) return false;
  if (conv.is_subagent || conv.is_workflow_sub || conv.parent_conversation_id || conv.worktree_name) return false;
  if (isAgentSpawnedConversation(conv) || conv.agent_task_id) return false;
  return true;
}

// What one session says about itself on the strip. The pinned state's first
// line (`cast state`) names the work in the agent's own words and is the best
// title when it exists; the generated title is the fallback. The detail is the
// ask when waiting, the error when failed, otherwise the row's subtitle.
export function liveActivitySessionOf(
  conv: any,
  verdict: {
    state: any;
    agentStatus: string | undefined;
    activity: { isUnresponsive: boolean };
    awaitingInput: boolean;
    lastMsg: any;
  },
  statusChangedAt: number,
  // The start error as the strip's person may read it (collectLiveActivitySessions): masked before it is clipped, so a cut cannot leave half a name.
  error: string | null | undefined = conv?.session_error,
): LiveActivitySessionInput | null {
  const kind =
    verdict.state === "needs_input"
      ? needsInputKind({
          awaitingInput: verdict.awaitingInput,
          agentStatus: verdict.agentStatus,
          isUnresponsive: verdict.activity.isUnresponsive,
        })
      : null;
  const dead = kind === "stopped" || kind === "unresponsive";
  const broken = conv.pending_api_error === true || !!conv.session_error;
  const status = broken ? "failed" : liveActivityStatusOf(verdict.state, { failed: dead });
  if (!status) return null;

  const title =
    firstLine(conv.thread_state) ??
    (conv.title?.trim() || undefined) ??
    basename(conv.project_path) ??
    "Session";
  let detail: string | null = null;
  if (status === "waiting") {
    detail =
      auqQuestionPreview(verdict.lastMsg) ??
      (verdict.lastMsg?.role === "assistant" ? notifPreview(verdict.lastMsg.content, LIVE_ACTIVITY_DETAIL_LIMIT) : null) ??
      conv.idle_summary ??
      "Waiting for your input";
  } else if (status === "failed") {
    detail = conv.session_error
      ? clipLiveActivityText(String(error ?? ""), LIVE_ACTIVITY_DETAIL_LIMIT)
      : conv.pending_api_error
        ? "Parked on an API error"
        : "The agent stopped";
  } else if (status === "done") {
    detail = conv.idle_summary ?? null;
  } else {
    detail = conv.subtitle ?? null;
  }
  return {
    id: conv._id.toString(),
    title,
    detail,
    agent: conv.agent_type ?? "claude",
    project: basename(conv.project_path),
    status,
    startedAt: conv._creationTime,
    updatedAt: statusChangedAt,
  };
}

// Every session that belongs on the user's strip right now. Managed rows are
// read back far enough to catch a failure still inside its linger; the
// derivation drops what has expired.
//
// A parked (hibernated) session is read only when a running worker names it as
// its parent: its lead row stands for that work. Every other parked session is
// left out unread, because reading each one's conversation passed Convex's
// 4,096-read limit for an account with thousands parked (2026-12-21). What that
// gives up: a session parked soon after it asked or failed leaves the strip
// early, and one just messaged returns only once it wakes.
export async function collectLiveActivitySessions(
  ctx: any,
  userId: Id<"users">,
  now: number,
): Promise<LiveActivitySessionInput[]> {
  const managed = await listLiveManagedSessions(ctx, userId, {
    now,
    aliveMs: LIVE_ACTIVITY_FAILED_LINGER_MS + HEARTBEAT_ALIVE_MS,
  });
  const parked = new Map<string, Doc<"managed_sessions">>();
  const queue: Doc<"managed_sessions">[] = [];
  for (const session of managed) {
    if (session.agent_status !== "hibernated") queue.push(session);
    else if (session.conversation_id) parked.set(session.conversation_id.toString(), session);
  }
  const out: LiveActivitySessionInput[] = [];
  const seen = new Set<string>();
  // The strip's state rides every APNs push: a regulated recipient's names
  // the project and the status, never the session's words (pushPrivacy.ts).
  const strip = queue.length > 0 && (await pushesStrippedFor(ctx, userId));
  // "Only my top priorities": the strip shows only the sessions that may
  // interrupt, so a held one can neither start it nor say "An agent needs you".
  const user = queue.length > 0 ? await ctx.db.get(userId) : null;
  const readGroup = groupMemo();
  const masksMemo = { ctx }; // one memo of the masks for this read
  // The queue grows as it is walked: a running worker adds its parked lead.
  for (const session of queue) {
    if (!session.conversation_id) continue;
    const key = session.conversation_id.toString();
    if (seen.has(key)) continue;
    seen.add(key);
    const conv = await ctx.db.get(session.conversation_id);
    const parkedLead = conv?.is_subagent && conv.parent_conversation_id ? parked.get(conv.parent_conversation_id.toString()) : undefined;
    if (parkedLead) queue.push(parkedLead);
    if (!isStripCandidate(conv)) continue;
    if (user && (await focusHolds(ctx, user, conv, readGroup))) continue;
    const verdict = await deriveConversationVerdict(ctx, conv, session, now);
    const mayRead = String(conv.user_id) === String(userId) || typeof conv.cc_pin_fixed !== "boolean" && readsSessionAccount(userId, conv.user_id, await ctx.db.get(conv.user_id));
    const said = await maskedSessionError(masksMemo, userId, conv, sessionErrorFor(conv.session_error, mayRead, sessionAccountNames(conv)));
    const row = liveActivitySessionOf(conv, verdict, session.agent_status_updated_at ?? conv.updated_at, said);
    if (row) out.push(strip ? stripLiveActivitySession(row) : row);
  }
  return out;
}
