// The Lock Screen Live Activity: one merged strip per phone showing every live
// session's work state, pushed from here through APNs or the self-hosted relay.
//
// Why a server-side merge: each daemon reports only its own sessions, and the
// phone shows ONE activity (several would fight for Lock Screen space and hit
// iOS' concurrency limit exactly when four agents are running). So this module
// folds the user's live sessions into one content state — the same
// classifyWorkState verdict the inbox buckets by, through
// notifications.deriveConversationVerdict, so the phone can never file a
// session differently from the web — and pushes it whenever the picture
// changes. The wire shape and the merge itself are the shared contract
// (@codecast/shared/contracts/liveActivity).
//
// How a picture reaches the phone is one decision (resolveLiveActivityPush,
// pure and tested): START through the push-to-start token when nothing runs
// and something should, once the person is away from their desktop; UPDATE through the activity's own token, coalesced to
// one per interval unless a status changed; END when the strip goes quiet,
// with a linger before the system removes it; WAIT out the start grace while
// the device has not yet reported the activity id. Every write site that can
// change the picture calls scheduleLiveActivityRefresh (lib/liveActivityRefresh),
// and a self-rescheduling sweep catches what no write announces: a linger
// running out, a heartbeat that stopped.
//
// The push-to-start token (iOS 17.2+) is what lets the strip appear with the
// app closed. Older phones get the strip only while the app is open: the app
// starts the activity itself from currentState and reports its token, after
// which pushes drive it like any other.

import { mutation, query, internalMutation, internalAction } from "./functions";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { getAuthUserId } from "@convex-dev/auth/server";
import { listLiveManagedSessions } from "./lib/liveSessions";
import {
  LIVE_ACTIVITY_MAX_SEND_ATTEMPTS,
  LIVE_ACTIVITY_END_LEASE_MS,
  coalesceLiveActivityRefresh,
  endLeaseLeftMs,
  liveActivityAttempts,
  liveActivityEnabled,
  recordRefusedLiveActivitySend,
  scheduleLiveActivityRefresh,
  settleLiveActivitySend,
} from "./lib/liveActivityRefresh";
import { auqQuestionPreview, notifPreview } from "./notifications";
import { deriveConversationVerdict } from "./lib/conversationVerdict";
import { needsInputKind, HEARTBEAT_ALIVE_MS } from "./inboxFilters";
import { isAgentSpawnedConversation } from "./ccAccountsShared";
import { APNS_LIVE_ACTIVITY_TOPIC, apnsTokenIsDead, sendApns, type ApnsEnvironment, type ApnsSendResult } from "./apns";
import {
  buildLiveActivityPayload,
  buildRelayLiveActivityPayload,
  liveActivityStrapline,
  pushRelayConfig,
  sendLiveActivityThroughRelay,
  stripLiveActivityContentState,
  stripLiveActivitySession,
} from "./lib/pushRelay";
import { readPresence } from "./pushRouter";
import { pushesStrippedFor } from "./lib/pushPrivacy";
import { focusHolds } from "./lib/priorityFocus";
import { groupMemo } from "./lib/priorityGroup";
import {
  LIVE_ACTIVITY_DETAIL_LIMIT,
  LIVE_ACTIVITY_FAILED_LINGER_MS,
  LIVE_ACTIVITY_PUSH_INTERVAL_MS,
  LIVE_ACTIVITY_START_GRACE_MS,
  LIVE_ACTIVITY_SWEEP_INTERVAL_MS,
  clipLiveActivityText,
  deriveLiveActivityState,
  isLiveActivityQuiet,
  liveActivityStateKey,
  liveActivityStatusKey,
  liveActivityStatusOf,
  nextLiveActivityExpiry,
  type LiveActivitySessionInput,
} from "@codecast/shared/contracts";

export { LIVE_ACTIVITY_MAX_SEND_ATTEMPTS, scheduleLiveActivityRefresh } from "./lib/liveActivityRefresh";
export { buildLiveActivityPayload, stripLiveActivityContentState, stripLiveActivitySession } from "./lib/pushRelay";

const ENVIRONMENT = v.union(v.literal("production"), v.literal("sandbox"));

// ── The device's side ────────────────────────────────────────────────────────

async function rowFor(ctx: any, userId: Id<"users">): Promise<Doc<"live_activities"> | null> {
  return ctx.db
    .query("live_activities")
    .withIndex("by_user", (q: any) => q.eq("user_id", userId))
    .first();
}

async function upsertRow(
  ctx: any,
  userId: Id<"users">,
  patch: Partial<Doc<"live_activities">>,
): Promise<Doc<"live_activities">> {
  const now = Date.now();
  const row = await rowFor(ctx, userId);
  if (row) {
    await ctx.db.patch(row._id, { ...patch, updated_at: now });
    return (await ctx.db.get(row._id))!;
  }
  const id = await ctx.db.insert("live_activities", {
    user_id: userId,
    environment: patch.environment ?? "production",
    ...patch,
    updated_at: now,
  });
  return (await ctx.db.get(id))!;
}

// ActivityKit handed the app a push-to-start token. Registered on every launch
// (the token can rotate), and a fresh registration asks for the current
// picture at once so a phone that just installed the app sees what is running.
export const registerPushToStartToken = mutation({
  args: { token: v.string(), environment: ENVIRONMENT },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    const token = args.token.toLowerCase();
    const existing = await rowFor(ctx, userId);
    const changed = existing?.push_to_start_token !== token || existing?.environment !== args.environment;
    await upsertRow(ctx, userId, {
      push_to_start_token: token,
      push_to_start_token_at: Date.now(),
      environment: args.environment,
    });
    if (changed) await scheduleLiveActivityRefresh(ctx, userId, { urgent: true });
    return { ok: true };
  },
});

// An activity exists on the device (after our start push, or one the app began
// itself) and this is its id and update token. Binding it is what lets updates
// and the end address it; the immediate refresh brings the picture current.
export const reportActivity = mutation({
  args: { activity_id: v.string(), token: v.string(), environment: ENVIRONMENT },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    const row = await rowFor(ctx, userId);
    const ending = !!row?.pending_end && row.pending_end.activity_id === args.activity_id;
    // The activity being ended, reported after another replaced it (the app
    // adopts every one still running): keep ending it, at its current token.
    if (ending && (row.activity_id || row.start_sent_at)) {
      const token = args.token.toLowerCase();
      if (row.pending_end!.token !== token) {
        // An end in flight to the old token can no longer answer for the marker.
        await ctx.db.patch(row._id, { pending_end: { ...row.pending_end!, token, in_flight_at: undefined } });
        await scheduleLiveActivityRefresh(ctx, userId, { urgent: true });
      }
      return { ok: true };
    }
    await upsertRow(ctx, userId, {
      activity_id: args.activity_id,
      activity_token: args.token.toLowerCase(),
      environment: args.environment,
      start_sent_at: undefined,
      dismissed_status_key: undefined,
      // Bound again, so the usual decision ends it if it should end.
      ...(ending ? { pending_end: undefined } : {}),
    });
    await scheduleLiveActivityRefresh(ctx, userId, { urgent: true });
    return { ok: true };
  },
});

// The activity ended on the device: the system dismissed it after our end push,
// or the person swiped it away. Only the bound activity clears the binding,
// so a late report about an old activity never unbinds a newer one. A swipe
// (the strip was not quiet) remembers the picture it dismissed: no start goes
// out for that same picture.
export const reportActivityEnded = mutation({
  args: { activity_id: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    const row = await rowFor(ctx, userId);
    // Gone from the phone already: its refused end has nothing left to do.
    if (row?.pending_end?.activity_id === args.activity_id) await ctx.db.patch(row._id, { pending_end: undefined });
    if (!row || row.activity_id !== args.activity_id) return { ok: true, cleared: false };
    await ctx.db.patch(row._id, {
      activity_id: undefined,
      activity_token: undefined,
      start_sent_at: undefined,
      dismissed_status_key: row.last_status_key,
      last_state_key: undefined,
      updated_at: Date.now(),
    });
    return { ok: true, cleared: true };
  },
});

// The current picture, for the app: the pre-17.2 local start, the in-app
// mirror of the strip, and a debugging eye on what the server would push.
export const currentState = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const user = await ctx.db.get(userId);
    const enabled = liveActivityEnabled(user);
    const now = Date.now();
    const sessions = enabled ? await collectLiveActivitySessions(ctx, userId, now) : [];
    const state = deriveLiveActivityState(sessions, now);
    const row = await rowFor(ctx, userId);
    const quiet = isLiveActivityQuiet(state);
    const startPending = !!row?.start_sent_at && now - row.start_sent_at < LIVE_ACTIVITY_START_GRACE_MS;
    const dismissed = !!row?.dismissed_status_key && row.dismissed_status_key === liveActivityStatusKey(state);
    return {
      enabled,
      state,
      quiet,
      activity_id: row?.activity_id ?? null,
      has_push_to_start: !!row?.push_to_start_token,
      // The app may start the activity itself: something is live, nothing is
      // bound or in flight, and the person did not just swipe this picture away.
      may_start: enabled && !quiet && !row?.activity_id && !startPending && !dismissed,
    };
  },
});

// ── The sessions on the strip ────────────────────────────────────────────────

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
      ? clipLiveActivityText(String(conv.session_error), LIVE_ACTIVITY_DETAIL_LIMIT)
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
    const row = liveActivitySessionOf(conv, verdict, session.agent_status_updated_at ?? conv.updated_at);
    if (row) out.push(strip ? stripLiveActivitySession(row) : row);
  }
  return out;
}

// ── The push decision ────────────────────────────────────────────────────────

export type LiveActivityDecision =
  | { action: "none" }
  | { action: "start" }
  | { action: "update"; urgent: boolean }
  | { action: "end" }
  | { action: "wait"; at: number };

export interface LiveActivityConditions {
  now: number;
  quiet: boolean;
  stateKey: string;
  statusKey: string;
  hasStartToken: boolean;
  activityBound: boolean;
  startSentAt: number | null;
  lastPushAt: number | null;
  lastStateKey: string | null;
  lastStatusKey: string | null;
  dismissedStatusKey: string | null;
  // The person is at a desktop right now (readPresence, the same signal that
  // holds ordinary pushes). A start is the one push that alerts, and the
  // likeliest cause of one is the person's own message starting a session.
  present: boolean;
  // Relay traffic holds even a status change until the interval. The scheduled
  // refresh re-derives the latest state, and an end still bypasses the wait.
  coalesceUrgent?: boolean;
}

// Pure. Tested directly; performLiveActivityRefresh only executes it.
export function resolveLiveActivityPush(c: LiveActivityConditions): LiveActivityDecision {
  const startPending = c.startSentAt !== null && c.now - c.startSentAt < LIVE_ACTIVITY_START_GRACE_MS;
  if (c.quiet) {
    if (c.activityBound) return { action: "end" };
    // A start went out and the id has not landed yet: nothing to end until it
    // does (the device's report re-runs this), so wait out the grace.
    if (startPending) return { action: "wait", at: c.startSentAt! + LIVE_ACTIVITY_START_GRACE_MS };
    return { action: "none" };
  }
  if (c.activityBound) {
    if (c.lastStateKey === c.stateKey) return { action: "none" };
    const urgent = c.lastStatusKey !== null && c.lastStatusKey !== c.statusKey;
    const ready = (c.lastPushAt ?? 0) + LIVE_ACTIVITY_PUSH_INTERVAL_MS;
    if ((!urgent || c.coalesceUrgent) && c.now < ready) return { action: "wait", at: ready };
    return { action: "update", urgent };
  }
  if (startPending) return { action: "wait", at: c.startSentAt! + LIVE_ACTIVITY_START_GRACE_MS };
  if (!c.hasStartToken) return { action: "none" };
  // The person swiped this exact picture away. A new event earns a new strip.
  if (c.dismissedStatusKey !== null && c.dismissedStatusKey === c.statusKey) return { action: "none" };
  // At the desktop: the strip waits until they step away, checked each sweep.
  if (c.present) return { action: "wait", at: c.now + LIVE_ACTIVITY_SWEEP_INTERVAL_MS };
  return { action: "start" };
}

// ── The refresh ──────────────────────────────────────────────────────────────

export async function performLiveActivityRefresh(
  ctx: any,
  userId: Id<"users">,
  due?: number,
): Promise<{ action: string; reason?: string }> {
  const row = await rowFor(ctx, userId);
  if (!row) return { action: "none", reason: "no_row" };
  if (due !== undefined && row.refresh_due_at !== due) return { action: "none", reason: "superseded" };
  // The fire that owns the stamp clears it. A look without a due (an early look
  // inside a relay hold) leaves a pending fire to come, and the re-arms below
  // yield to it, so a look that finds nothing to send writes nothing. An
  // overdue stamp is cleared by anyone: its fire was lost or is late.
  const pendingDue = row.refresh_due_at;
  if (pendingDue !== undefined && (due !== undefined || pendingDue <= Date.now())) {
    await ctx.db.patch(row._id, { refresh_due_at: undefined });
  }

  const now = Date.now();
  const user = await ctx.db.get(userId);
  const enabled = liveActivityEnabled(user);
  const relay = pushRelayConfig();
  // The relay sends to production only, so under it a sandbox row has no token
  // to address: nothing is derived, sent or written beyond saying so once.
  if (relay && row.environment !== "production") {
    if (!row.relay_skip_logged) {
      console.error(`Live Activity relay skips a ${row.environment} phone; only production is supported`);
      await ctx.db.patch(row._id, { relay_skip_logged: true });
    }
    return { action: "none", reason: "relay_sandbox" };
  }
  const collected = enabled ? await collectLiveActivitySessions(ctx, userId, now) : [];
  // Strip before deriving so the state key, alert and payload all describe the
  // same relay-safe picture. The app's own currentState remains unchanged.
  const sessions = relay && !relay.liveActivityFullContent ? collected.map(stripLiveActivitySession) : collected;
  const state = deriveLiveActivityState(sessions, now);
  const quiet = isLiveActivityQuiet(state);
  const stateKey = liveActivityStateKey(state);
  const statusKey = liveActivityStatusKey(state);
  const activityBound = !!row.activity_id && !!row.activity_token;
  // Presence only matters for a start, so it is read only when one could follow.
  const present =
    !quiet && !activityBound && !!user && !!row.push_to_start_token
      ? (await readPresence(ctx, user, now)).active
      : false;

  const decision = resolveLiveActivityPush({
    now,
    quiet,
    stateKey,
    statusKey,
    hasStartToken: !!row.push_to_start_token,
    activityBound,
    startSentAt: row.start_sent_at ?? null,
    lastPushAt: row.last_push_at ?? null,
    lastStateKey: row.last_state_key ?? null,
    lastStatusKey: row.last_status_key ?? null,
    dismissedStatusKey: row.dismissed_status_key ?? null,
    present,
    coalesceUrgent: relay !== null,
  });

  // Captured before the patches below: a row read is a snapshot in Convex,
  // but the tests' in-memory db mutates in place, and the send must name the
  // credential the decision was made with either way.
  const startToken = row.push_to_start_token;
  const activityToken = row.activity_token;
  const activityId = row.activity_id;
  const previousStatusKey = row.last_status_key;

  // A refused end keeps its marker until it lands, whatever has happened since:
  // it names an activity the row has let go of, which stays on the phone beside
  // any newer one until it is ended. Only the relay leaves markers.
  const marker = row.pending_end;
  const leaseLeft = relay ? endLeaseLeftMs(marker, now) : 0;
  const endDue = !!relay && !!marker && leaseLeft === 0;
  // A refused send holds every send until its retry time.
  const holdMs = relay ? (row.retry_after_at ?? 0) - now : 0;
  const sends = decision.action === "start" || decision.action === "update" || decision.action === "end";
  if (holdMs > 0 && (sends || endDue)) {
    await coalesceLiveActivityRefresh(ctx, userId, { delayMs: holdMs });
    return { action: "wait" };
  }
  if (marker && !relay) await ctx.db.patch(row._id, { pending_end: undefined, updated_at: now });
  // A quiet strip has no sweep: this wake-up is what finds a lost end.
  if (marker && leaseLeft > 0) await coalesceLiveActivityRefresh(ctx, userId, { delayMs: leaseLeft });
  // Queued ahead of whatever the decision sends.
  if (endDue) {
    await ctx.db.patch(row._id, { pending_end: { ...marker!, in_flight_at: now }, updated_at: now });
    await coalesceLiveActivityRefresh(ctx, userId, { delayMs: LIVE_ACTIVITY_END_LEASE_MS });
    await ctx.scheduler.runAfter(0, internal.liveActivity.push, {
      user_id: userId,
      event: "end",
      token: marker!.token,
      activity_id: marker!.activity_id,
      environment: marker!.environment,
      content_state: { ...marker!.content_state, updatedAt: new Date(now).toISOString() },
      urgent: true,
      now,
    });
  }

  const sendToken = decision.action === "start" ? startToken : decision.action === "update" ? activityToken : undefined;
  const attempts = relay && sendToken ? await liveActivityAttempts(row, decision.action, sendToken, stateKey) : undefined;
  // Refused too often: nothing is sent until the picture changes.
  const spent = (attempts?.retry_count ?? 0) >= LIVE_ACTIVITY_MAX_SEND_ATTEMPTS;

  const next: LiveActivityDecision = spent ? { action: "none" } : decision;
  let deferredEnd = false;
  switch (next.action) {
    case "start": {
      await ctx.db.patch(row._id, {
        start_sent_at: now,
        last_push_at: now,
        last_state_key: stateKey,
        last_status_key: statusKey,
        dismissed_status_key: undefined,
        ...attempts,
        updated_at: now,
      });
      await ctx.scheduler.runAfter(0, internal.liveActivity.push, {
        user_id: userId,
        event: "start",
        token: startToken!,
        environment: row.environment,
        content_state: state,
        alert: { title: state.headline, body: state.detail ?? liveActivityStrapline(state) },
        state_key: stateKey,
        retry_count: attempts?.retry_count,
        urgent: true,
        now,
      });
      break;
    }
    case "update": {
      await ctx.db.patch(row._id, {
        last_push_at: now,
        last_state_key: stateKey,
        last_status_key: statusKey,
        ...attempts,
        updated_at: now,
      });
      await ctx.scheduler.runAfter(0, internal.liveActivity.push, {
        user_id: userId,
        event: "update",
        token: activityToken!,
        activity_id: activityId!,
        environment: row.environment,
        content_state: state,
        state_key: stateKey,
        prev_status_key: previousStatusKey,
        retry_count: attempts?.retry_count,
        urgent: next.urgent,
        now,
      });
      break;
    }
    case "end": {
      // One marker per row: a second end would overwrite the first, and a
      // refusal of that one could no longer be told from a stale send. The
      // lease or retry wake-up brings the next refresh, which decides again.
      if (relay && marker) {
        deferredEnd = true;
        break;
      }
      await ctx.db.patch(row._id, {
        activity_id: undefined,
        activity_token: undefined,
        start_sent_at: undefined,
        last_push_at: now,
        last_state_key: undefined,
        last_status_key: undefined,
        ...(relay
          ? {
              pending_end: { token: activityToken!, activity_id: activityId!, environment: row.environment, content_state: state, attempts: 0, in_flight_at: now },
            }
          : {}),
        updated_at: now,
      });
      if (relay) await coalesceLiveActivityRefresh(ctx, userId, { delayMs: LIVE_ACTIVITY_END_LEASE_MS });
      await ctx.scheduler.runAfter(0, internal.liveActivity.push, {
        user_id: userId,
        event: "end",
        token: activityToken!,
        activity_id: activityId!,
        environment: row.environment,
        content_state: state,
        urgent: true,
        now,
        ...(enabled ? {} : { dismiss_now: true }),
      });
      break;
    }
    case "wait": {
      await coalesceLiveActivityRefresh(ctx, userId, { delayMs: next.at - now });
      return { action: "wait" };
    }
    case "none":
      break;
  }

  // While anything is on the strip (or a start is in flight), keep a sweep
  // coming: the next linger expiry if one is sooner, else the interval. The
  // scheduler yields to a pending fire that is already sooner.
  const running = !quiet || decision.action === "start" || (row.start_sent_at && !activityBound);
  if (running) {
    const expiry = nextLiveActivityExpiry(sessions, now);
    const at = Math.min(expiry ?? Infinity, now + LIVE_ACTIVITY_SWEEP_INTERVAL_MS);
    await coalesceLiveActivityRefresh(ctx, userId, { delayMs: at - now });
  }
  if (spent) return { action: "none", reason: "retry_exhausted" };
  if (deferredEnd) return { action: endDue ? "end" : "wait" };
  return { action: endDue && decision.action === "none" ? "end" : decision.action };
}

export const requestRefresh = internalMutation({
  args: { user_id: v.id("users"), urgent: v.optional(v.boolean()), delayMs: v.optional(v.number()) },
  handler: (ctx, args): Promise<boolean> => coalesceLiveActivityRefresh(ctx, args.user_id, args),
});

export const refresh = internalMutation({
  args: { user_id: v.id("users"), due: v.optional(v.number()) },
  handler: (ctx, args) => performLiveActivityRefresh(ctx, args.user_id, args.due),
});

// ── The send ─────────────────────────────────────────────────────────────────

export const push = internalAction({
  args: {
    user_id: v.id("users"),
    event: v.union(v.literal("start"), v.literal("update"), v.literal("end")),
    token: v.string(),
    activity_id: v.optional(v.string()),
    environment: ENVIRONMENT,
    content_state: v.any(),
    alert: v.optional(v.object({ title: v.string(), body: v.string() })),
    state_key: v.optional(v.string()),
    prev_status_key: v.optional(v.string()),
    retry_count: v.optional(v.number()),
    urgent: v.boolean(),
    now: v.number(),
    dismiss_now: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    // A start must go at 10 (Apple ignores power-considerate starts); a routine
    // update rides at 5 so a quiet phone is not woken for it.
    const priority = args.urgent || args.event !== "update" ? 10 : 5;
    const relay = pushRelayConfig();
    if (relay && args.environment !== "production") {
      console.error(`Live Activity relay skipped a ${args.environment} token; only production is supported`);
      return { ok: false, status: 0, reason: "Live Activity relay supports production tokens only" };
    }
    const contentState = relay && !relay.liveActivityFullContent ? stripLiveActivityContentState(args.content_state) : args.content_state;
    const alert = relay && !relay.liveActivityFullContent && args.event === "start"
      ? { title: contentState.headline, body: contentState.detail ?? liveActivityStrapline(contentState) }
      : args.alert;
    const build = relay ? buildRelayLiveActivityPayload : buildLiveActivityPayload;
    const payload = build({ ...args, content_state: contentState, alert });
    const res: ApnsSendResult & { retryAfterMs?: number; final?: boolean } = relay
      ? await sendLiveActivityThroughRelay(relay, { token: args.token, priority, payload })
      : await sendApns(ctx, {
          token: args.token,
          topic: APNS_LIVE_ACTIVITY_TOPIC,
          pushType: "liveactivity",
          priority,
          environment: args.environment as ApnsEnvironment,
          payload,
        });
    const send = {
      user_id: args.user_id,
      event: args.event,
      token: args.token,
      activity_id: args.activity_id,
      state_key: args.state_key,
      prev_status_key: args.prev_status_key,
      retry_count: args.retry_count,
    };
    if (res.ok) {
      // A first send that landed left nothing to clean up, unless it was an end.
      if (relay && (args.event === "end" || args.retry_count)) await ctx.runMutation(internal.liveActivity.finishLiveActivitySend, send);
      return res;
    }
    if (apnsTokenIsDead(res)) {
      await ctx.runMutation(internal.liveActivity.clearDeadToken, {
        user_id: args.user_id,
        event: args.event,
        token: args.token,
        activity_id: args.activity_id,
      });
    } else if (relay) {
      await ctx.runMutation(internal.liveActivity.recordLiveActivityFailure, { ...send, retry_after_ms: res.retryAfterMs, final: res.final });
    }
    console.error(`APNs live activity ${args.event} failed:`, res.status, res.reason);
    return res;
  },
});

const SEND_RECORD = {
  user_id: v.id("users"),
  event: v.union(v.literal("start"), v.literal("update"), v.literal("end")),
  token: v.string(),
  activity_id: v.optional(v.string()),
  state_key: v.optional(v.string()),
  prev_status_key: v.optional(v.string()),
  retry_count: v.optional(v.number()),
};

export const finishLiveActivitySend = internalMutation({
  args: SEND_RECORD,
  handler: (ctx, args) => settleLiveActivitySend(ctx, args),
});

export const recordLiveActivityFailure = internalMutation({
  args: { ...SEND_RECORD, retry_after_ms: v.optional(v.number()), final: v.optional(v.boolean()) },
  handler: (ctx, args) => recordRefusedLiveActivitySend(ctx, args),
});

// The token APNs declared dead — cleared only if the row still carries THAT
// token, so a re-registration that raced the failure is never wiped. A dead
// activity token also drops the binding, so the next change starts afresh.
export const clearDeadToken = internalMutation({
  args: {
    user_id: v.id("users"),
    event: v.union(v.literal("start"), v.literal("update"), v.literal("end")),
    token: v.string(),
    activity_id: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const row = await rowFor(ctx, args.user_id);
    if (!row) return;
    if (args.event === "start") {
      if (row.push_to_start_token === args.token) {
        await ctx.db.patch(row._id, {
          push_to_start_token: undefined,
          start_sent_at: undefined,
          last_state_key: undefined,
          last_status_key: undefined,
          retry_key: undefined,
          retry_count: undefined,
          updated_at: Date.now(),
        });
      }
      return;
    }
    if (row.pending_end?.token === args.token) {
      await ctx.db.patch(row._id, { pending_end: undefined, updated_at: Date.now() });
    }
    if (row.activity_token === args.token) {
      await ctx.db.patch(row._id, {
        activity_id: undefined,
        activity_token: undefined,
        last_state_key: undefined,
        last_status_key: undefined,
        retry_key: undefined,
        retry_count: undefined,
        updated_at: Date.now(),
      });
    }
  },
});

// Config probe: a start push to a bogus token. APNs validates the provider JWT
// and the topic before the token, so `BadDeviceToken` proves the key and the
// liveactivity topic are accepted; `TopicDisallowed` means the app id has no
// Live Activity entitlement on this key. Never touches a real device.
export const probeLiveActivityConfig = internalAction({
  args: { environment: v.optional(ENVIRONMENT) },
  handler: async (ctx, args) => {
    const now = Date.now();
    const state = deriveLiveActivityState([], now);
    const res = await sendApns(ctx, {
      token: "00".repeat(32),
      topic: APNS_LIVE_ACTIVITY_TOPIC,
      pushType: "liveactivity",
      priority: 10,
      environment: args.environment,
      payload: buildLiveActivityPayload({ event: "start", content_state: state, urgent: true, now }),
    });
    return {
      ...res,
      verdict:
        res.reason === "BadDeviceToken"
          ? "KEY + TOPIC OK (auth accepted, token rejected as expected)"
          : res.reason,
    };
  },
});
