import { personNameFor } from "./lib/personNaming";
import { closeReturnsOnDone, isClosedSession, isSettleVerdictCurrent, openDialogOf, settleHideFields, waitReachedPeople } from "@codecast/shared/contracts";
import { parseDecisionPushAnswer } from "@codecast/shared/contracts/decisionPush";
import { staysHiddenOnStall, isTeamOwnedConversation, resurfaceViewerClosesOnSettle, resurfaceViewerTriageOnStall } from "./lib/viewerTriage";
import { mutation, query, internalAction, internalMutation, internalQuery } from "./functions";
import { deliverSessionNotification, deliverSessionNotificationToParties, idleDigestOn } from "./lib/sessionNotify";
import { notifyNeedsInputWatchers } from "./lib/sessionWatchers";
import { sessionNotifyLevel } from "./lib/sessionWatch";
import { focusHolds } from "./lib/priorityFocus";
export { deliverSessionNotification, deliverSessionNotificationToParties, idleDigestOn };
import { ROLE_ANSWER_MS, roleWroteSincePin, routeUpHears, routeUpWaitingSession } from "./lib/roleRouteUp";
import { agentOwnerFor, agentOwnerHears, leadHoldsBlock, asksBesideCards, routeWaitToAgentOwner, waitLeftOwner } from "./lib/agentOwnerWaits";
import { askingCard, escalateWait, ownersModelOnMemo, rerouteEscalatedWait, standingWait } from "./lib/inboxOwners";
import { declaredOver, liveProcess, reopened } from "./lib/pinReopened";
import { sessionOwnerRow } from "./sessionOwners";
import {
  IDLE_DIGEST_WINDOW_MS,
  summarizeIdleDigest,
  isHostedAgentType,
} from "@codecast/shared/contracts";
import { declaredBlocked, pinAskStands } from "@codecast/shared/contracts/inboxPlacement";
import { v } from "convex/values";
import { commentIdValidator } from "./lib/conversationCommentRows";
import { internal } from "./_generated/api";
import { enqueuePush, readMissedSince } from "./pushRouter";
import { getAuthUserId } from "@convex-dev/auth/server";
import type { Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { verifyApiToken } from "./apiTokens";
import { recordAuthorityEvent } from "./lib/authorityEvents";
import { doorOf, sharedOwnersReads, withOwnersAudit } from "./lib/ownersAudit";
import { canAccessConversation, canAccessDoc, canAccessPlan, canAccessTask } from "./lib/access";
import { canTeamMemberReadSummary, checkConversationAccess, isExpiredTemporary, teamReadLevel, type TeamReadLevel } from "./privacy";
import { callerFirst, findConversationByAnyRefWhere } from "./conversationSessionLookup";
import { ENTITY_TYPE, NOTIFICATION_TYPE } from "./lib/notificationTypes";
import { answersToParent, isAgentSpawnedConversation } from "./ccAccountsShared";
import {
  needsInputKind,
  restoreToInbox,
  ROUTE_UP_STALL_GRACE_MS,
} from "./inboxFilters";
import { displayNotificationActor, rewriteNotificationMessage } from "./lib/notificationActor";
import { identityFieldsOf } from "./lib/sessionIdentityFields";
import { clearPushTokenIfCurrent, reportPushFailures } from "./pushReceipts";
import { sessionLabel } from "./lib/sessionLabel";
import { agentWordsPreview, notifPreview } from "./lib/notifPreview";
import { dialogMessage, routeOpenDialog } from "./lib/dialogPeople";
export { notifPreview };
import { projectNameOf, pushesStrippedFor, stripPushContent, type PushContent } from "./lib/pushPrivacy";
import { expoPushHeaders, expoWireLimit, pushRelayConfig, pushRelayHeaders } from "./lib/pushRelay";
import { buildExpoPushMessage, EXPO_PUSH_MESSAGE_MAX_BYTES, serializeExpoPushMessage, utf8ByteLength } from "./lib/expoPushMessage";
import { stashedAtWithRide } from "./lib/stashRide";
import { deriveConversationVerdict } from "./lib/conversationVerdict";

export const sendPushNotification = internalAction({
  args: {
    push_token: v.string(),
    title: v.string(),
    // iOS second line — "#team", "thread · #team". Android folds it into the
    // title since it has no subtitle slot.
    subtitle: v.optional(v.string()),
    body: v.string(),
    data: v.optional(v.any()),
    // Android notification channel ("chat" gets its own sound/importance).
    channel_id: v.optional(v.string()),
    // iOS: "time-sensitive" for messages addressed to the person, so they
    // banner through Focus summaries the way a message should.
    interruption_level: v.optional(v.string()),
    // App icon badge — the bell's own unread count, so phone and app agree.
    badge: v.optional(v.number()),
    // Whose token this is: decides what the push may say (pushPrivacy.ts),
    // and lets a DeviceNotRegistered ticket clear it instead of eating every
    // future push silently.
    user_id: v.id('users'),
    // Bundled iOS sound file ("huddle-ring.caf" rings a closed app) — the
    // file must ship in the app binary's Resources for the name to resolve.
    sound: v.optional(v.string()),
    // iOS actionable-notification category (the app registers matching
    // actions, e.g. Join/Decline on "huddle_ring").
    category_id: v.optional(v.string()),
    // Expo push TTL in seconds: undeliverable pushes are dropped after this
    // (a ring for a 45s call must not land minutes later).
    ttl: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<any> => {
    // A regulated recipient's push says only what happened and where; the words
    // stay home, as they do for relayed pushes without full content (lib/pushRelay.ts).
    const relay = pushRelayConfig();
    const privacy: { strip: boolean; project: string | null } = await ctx.runQuery(internal.notifications.pushPrivacyFor, {
      user_id: args.user_id,
      conversation_id: typeof args.data?.conversationId === 'string' ? args.data.conversationId : undefined,
      ...(relay && !relay.fullContent ? { strip: true } : {}),
    });
    const stripped = relay || privacy.strip ? stripPushContent({ title: args.title, subtitle: args.subtitle, body: args.body, data: args.data }, privacy.project) : null;
    const content: PushContent = privacy.strip ? stripped! : { title: args.title, subtitle: args.subtitle, body: args.body, data: relay ? stripped!.data : args.data };
    // Number buttons go out only beside the options they name: stripping takes both the words and what the phone checks a number against.
    const numbersGone = !!parseDecisionPushAnswer(args.data) && !content.data?.answer;
    const message = buildExpoPushMessage(numbersGone ? { ...args, category_id: undefined } : args, content);
    const wire = serializeExpoPushMessage(message);
    const wireLimit = expoWireLimit(!!relay);
    if (utf8ByteLength(wire) > wireLimit) {
      throw new Error(`Refusing an Expo push message over ${wireLimit} UTF-8 bytes`);
    }
    try {
      const response = relay
        ? await fetch(relay.sendUrl, { method: 'POST', headers: pushRelayHeaders(relay), body: JSON.stringify({ messages: [message] }) })
        : await fetch('https://exp.host/--/api/v2/push/send', { method: 'POST', headers: expoPushHeaders(), body: wire });
      const responseData = await response.json();
      // The relay refused the request itself (token, budget, input): no ticket to read.
      if (relay && !response.ok) {
        await reportPushFailures(ctx, [{ code: `PushRelay${response.status}`, count: 1, sample: responseData?.error ?? String(response.status) }]);
        return responseData;
      }
      // A ticket only says Expo took the message. A dead token clears now
      // (DeviceNotRegistered); an accepted ticket waits for its receipt
      // (pushReceipts.ts), where a broken credential shows; any other
      // refusal is reported straight away.
      const ticket = responseData?.data;
      const single = Array.isArray(ticket) ? ticket[0] : ticket;
      const code = single?.status === 'error' ? single?.details?.error ?? 'Unknown' : null;
      if (single?.status === 'ok' && single.id) {
        await ctx.runMutation(internal.pushReceipts.recordTicket, {
          ticket_id: single.id,
          push_token: args.push_token,
          user_id: args.user_id,
        });
      } else if (code === 'DeviceNotRegistered') {
        await ctx.runMutation(internal.notifications.clearDeadPushToken, {
          user_id: args.user_id,
          push_token: args.push_token,
        });
      } else if (code) {
        await reportPushFailures(ctx, [{ code, count: 1, sample: single?.message ?? code }]);
      }
      return responseData;
    } catch (error) {
      console.error('Error sending push notification:', error);
      throw error;
    }
  },
});

// Whether a push to this person must be stripped, and the project folder of
// the session it is about (the one name a stripped push gives). `strip` asks
// for the stripped push whatever the recipient's teams say (the push relay).
export const pushPrivacyFor = internalQuery({
  args: { user_id: v.id('users'), conversation_id: v.optional(v.string()), strip: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<{ strip: boolean; project: string | null }> => {
    if (!args.strip && !(await pushesStrippedFor(ctx, args.user_id))) return { strip: false, project: null };
    const convId = args.conversation_id ? ctx.db.normalizeId('conversations', args.conversation_id) : null;
    const conv = convId ? await ctx.db.get(convId) : null;
    return { strip: true, project: projectNameOf(conv?.project_path) };
  },
});

// The token the ticket declared dead — cleared only if the user still carries
// THAT token, so a re-registration that raced the ticket is never wiped.
export const clearDeadPushToken = internalMutation({
  args: { user_id: v.id('users'), push_token: v.string() },
  handler: async (ctx, args) => {
    await clearPushTokenIfCurrent(ctx, args.user_id, args.push_token);
  },
});

export const notifyTeamSessionStart = internalMutation({
  args: {
    conversation_id: v.id("conversations"),
    user_id: v.id("users"),
  },
  handler: async (ctx, args) => {
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation || !conversation.team_id) {
      return;
    }

    // Never notify about machine-started sessions, only human-initiated ones:
    // agent fan-out, and trigger runs (agent_task_id). A repeating run with no
    // session to nest under is born stashed rather than nested, so the
    // spawned check alone lets it through.
    if (isAgentSpawnedConversation(conversation) || conversation.agent_task_id) {
      return;
    }

    // Fire time = registration + a 60s grace delay (see createConversation),
    // so of this budget ~4min covers registration lag.
    const STALE_MS = 5 * 60 * 1000;
    if (conversation.started_at && Date.now() - conversation.started_at > STALE_MS) {
      return;
    }
    const readLevel = await teamReadLevel(ctx, conversation);
    if (readLevel === "none") {
      return;
    }
    const user = await ctx.db.get(args.user_id);
    if (!user) {
      return;
    }
    const memberships = await ctx.db
      .query("team_memberships")
      .withIndex("by_team_id", (q: any) => q.eq("team_id", conversation.team_id))
      .collect();
    const memberUsers = await Promise.all(
      memberships
        .filter((m: any) => m.user_id.toString() !== args.user_id.toString())
        .map((m: any) => ctx.db.get(m.user_id))
    );
    const teamMembers = memberUsers.filter((u: any): u is NonNullable<typeof u> => u !== null);
    const actorName = personNameFor(user, null);
    let body = conversation.title || conversation.project_path?.split("/").pop() || "New session";
    // The first prompt is content: it names an untitled session only for a
    // team the session's content is shared with.
    if (!conversation.title && readLevel === "content") {
      const firstMsg = await ctx.db
        .query("messages")
        .withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", args.conversation_id))
        .order("asc")
        .first();
      if (firstMsg?.content) {
        body = firstMsg.content.slice(0, 200);
      }
    }
    const THROTTLE_MS = 15 * 60 * 1000;
    const now = Date.now();
    for (const member of teamMembers) {
      if ((await sessionNotifyLevel(ctx, member, conversation)) === "muted") {
        continue;
      }
      if (member.notification_preferences?.team_session_start === false) {
        continue;
      }
      const notifId = await ctx.db.insert("notifications", {
        recipient_user_id: member._id,
        type: "team_session_start",
        actor_user_id: args.user_id,
        conversation_id: args.conversation_id,
        message: body,
        read: false,
        created_at: now,
      });
      if (member.push_token && member.notifications_enabled) {
        const recentNotifs = await ctx.db
          .query("notifications")
          .withIndex("by_recipient_created", (q: any) =>
            q.eq("recipient_user_id", member._id).gte("created_at", now - THROTTLE_MS)
          )
          .collect();
        const alreadyPushed = recentNotifs.some(
          (n: any) =>
            n.type === "team_session_start" &&
            n.actor_user_id?.toString() === args.user_id.toString() &&
            n.conversation_id?.toString() !== args.conversation_id.toString()
        );
        if (!alreadyPushed) {
          await enqueuePush(ctx, {
            user: member,
            notification_id: notifId,
            type: "team_session_start",
            title: `${actorName} started coding`,
            body,
            data: {
              conversationId: args.conversation_id,
              type: 'team_session_start',
            },
          });
        }
      }
    }
  },
});

// internal: had zero callers and was a public mutation that let anyone deliver
// an arbitrary-text notification to any user (spam/phishing). Real notifications
// are created by the internal mutations and server-side inserts in this file and
// in agentTasks/notificationRouter.
// The unions come from notificationRouter, which is where they are declared for
// `emit`. Two hand-maintained copies of the same list is how this one fell three
// types behind and would have rejected a caller writing a legitimate row.
export const create = internalMutation({
  args: {
    recipient_user_id: v.id("users"),
    type: NOTIFICATION_TYPE,
    actor_user_id: v.optional(v.id("users")),
    comment_id: v.optional(commentIdValidator),
    conversation_id: v.optional(v.id("conversations")),
    entity_type: v.optional(ENTITY_TYPE),
    entity_id: v.optional(v.string()),
    message: v.string(),
  },
  handler: async (ctx, args) => {
    const recipient = await ctx.db.get(args.recipient_user_id);
    if (!recipient) {
      throw new Error("Recipient not found");
    }
    const prefs = recipient.notification_preferences;
    if (args.type === "mention" && prefs && !prefs.mention) {
      return null;
    }

    // Skip if recipient has muted this actor
    if (args.actor_user_id && recipient.muted_members?.includes(args.actor_user_id)) {
      return null;
    }
    const notificationId = await ctx.db.insert("notifications", {
      recipient_user_id: args.recipient_user_id,
      type: args.type,
      actor_user_id: args.actor_user_id,
      comment_id: args.comment_id,
      conversation_id: args.conversation_id,
      entity_type: args.entity_type,
      entity_id: args.entity_id,
      message: args.message,
      read: false,
      created_at: Date.now(),
    });
    return notificationId;
  },
});

// The session a notification names, as the list shows it: the conversation's
// session_starts card (lib/sessionStarts.ts), which changes only when one of
// its fields does. Reading the conversation itself re-ran this list for every
// subscriber on every streamed message of any session in it: about 40k runs an
// hour at ~150 ms, 5% of prod CPU on 2026-11-12 (ct-92571). A row written before
// the card existed reads the conversation until the backfill fills it in.
async function conversationCardOf(ctx: { db: any }, conversationId: Id<"conversations">) {
  const start = await ctx.db
    .query("session_starts")
    .withIndex("by_conversation", (q: any) => q.eq("conversation_id", conversationId))
    .first();
  if (start?.card && start.access) {
    return { _id: conversationId, agent_type: start.agent_type, ...start.card, access: { ...start.access, _id: conversationId, started_at: start.started_at } };
  }
  const conv = await ctx.db.get(conversationId);
  return conv && { ...conv, access: conv };
}

/** The rows whose text is the session's own words (its last reply, its first prompt, what it waits on) or a comment
 *  on it. One about something else (a task, a code comment) names that thing in entity_type and keeps its text. */
const QUOTES_SESSION = new Set(["session_activity", "team_session_start", "session_idle", "session_blocked", "session_error", "permission_request", "mention", "comment_reply", "conversation_comment"]);
const quotesSession = (n: { type: string; entity_type?: string }) => QUOTES_SESSION.has(n.type) && (!n.entity_type || n.entity_type === "conversation");

/**
 * What a bell row may still say of the session it names. The row was written
 * while its reader could open the session and is kept after: a session made
 * private or a team left takes the name away, and with the content closed the
 * words go too.
 */
async function sessionStillShown(ctx: { db: any }, userId: Id<"users">, access: any): Promise<TeamReadLevel> {
  if ((await checkConversationAccess(ctx, userId, access)) !== "denied") return "content";
  return !isExpiredTemporary(access) && (await canTeamMemberReadSummary(ctx, userId, access)) ? "summary" : "none";
}

export const list = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      return [];
    }
    const notifications = await ctx.db
      .query("notifications")
      .withIndex("by_recipient_created", (q) => q.eq("recipient_user_id", userId))
      .order("desc")
      .take(50);
    const enriched = await Promise.all(
      notifications.map(async (notification) => {
        const actor = notification.actor_user_id
          ? await ctx.db.get(notification.actor_user_id)
          : null;
        const named = notification.conversation_id
          ? await conversationCardOf(ctx, notification.conversation_id)
          : null;
        const shown = named ? await sessionStillShown(ctx, userId, named.access) : "none";
        const conversation = shown === "none" ? null : named;
        const text = shown === "content" || !quotesSession(notification) ? notification.message : (conversation?.title ?? "Session no longer shared with you");
        // A chat line's author is not always the user on the row: Slack inbound
        // lines are stored under the workspace bridge (the snapshot, or for old
        // rows the message's external_author, is who posted), and a line a
        // session typed is stored under its human (the session is who spoke).
        const message = notification.chat_message_id
          ? await ctx.db.get(notification.chat_message_id)
          : null;
        const face = displayNotificationActor(notification, actor, message);
        return {
          ...notification,
          message: rewriteNotificationMessage(text, face.name, actor?.name),
          actor: actor ? {
            _id: actor._id,
            name: face.name,
            github_username: actor.github_username,
            github_avatar_url: face.avatar,
          } : null,
          actor_session: face.session,
          conversation: conversation ? {
            _id: conversation._id,
            title: conversation.title,
            project_path: conversation.project_path,
            agent_type: conversation.agent_type,
            // Who the session is (docs/architecture/session-characters.md S1),
            // so the row's session chip wears the same face as its card.
            ...(await identityFieldsOf(conversation, (id: any) => ctx.db.get(id))),
          } : null,
        };
      })
    );
    return enriched;
  },
});

export const getMissedSince = query({
  args: { seq: v.number(), epoch: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { epoch: null, entries: [] };
    return await readMissedSince(ctx, userId, args);
  },
});

export const getUnreadCount = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      return 0;
    }
    const unreadNotifications = await ctx.db
      .query("notifications")
      .withIndex("by_recipient_read", (q) =>
        q.eq("recipient_user_id", userId).eq("read", false)
      )
      .collect();
    return unreadNotifications.length;
  },
});

export const markAsRead = mutation({
  args: {
    notificationId: v.id("notifications"),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      throw new Error("Not authenticated");
    }
    const notification = await ctx.db.get(args.notificationId);
    if (!notification) {
      throw new Error("Notification not found");
    }
    if (notification.recipient_user_id !== userId) {
      throw new Error("Unauthorized");
    }
    await ctx.db.patch(args.notificationId, { read: true });
  },
});

// Each patch of a notification reads its row and runs the write triggers
// (change log, view revisions, parked-wake), so one execution can mark
// only so many before Convex's 4096-read limit refuses the whole mutation and
// nothing is marked (ct-119845). A click marks one batch at once and hands the
// rest to follow-up executions of the same size.
const MARK_READ_BATCH = 200;

// `before` is the newest notification that was unread at the click, so one
// that arrives while the follow-ups run stays unread.
async function markUnreadPage(ctx: MutationCtx, userId: Id<"users">, before?: number) {
  const page = await ctx.db
    .query("notifications")
    .withIndex("by_recipient_read", (q) => {
      const unread = q.eq("recipient_user_id", userId).eq("read", false);
      return before === undefined ? unread : unread.lte("_creationTime", before);
    })
    .order("desc")
    .take(MARK_READ_BATCH);
  for (const notification of page) await ctx.db.patch(notification._id, { read: true });
  if (page.length === MARK_READ_BATCH) {
    await ctx.scheduler.runAfter(0, internal.notifications.markAllAsReadContinue, {
      user_id: userId,
      before: before ?? page[0]._creationTime,
    });
  }
}

// The lines a person saw, in one write: the bell sends what it listed. An id
// that is gone, read already or someone else's is passed over, so one deleted
// row never keeps the rest unread.
async function markIdsRead(ctx: MutationCtx, userId: Id<"users">, ids: Id<"notifications">[]) {
  for (const id of ids.slice(0, MARK_READ_BATCH)) {
    const notification = await ctx.db.get(id);
    if (notification?.recipient_user_id === userId && !notification.read) await ctx.db.patch(id, { read: true });
  }
  if (ids.length > MARK_READ_BATCH) {
    await ctx.scheduler.runAfter(0, internal.notifications.markManyAsReadContinue, {
      user_id: userId,
      notificationIds: ids.slice(MARK_READ_BATCH),
    });
  }
}

export const markManyAsRead = mutation({
  args: { notificationIds: v.array(v.id("notifications")) },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      throw new Error("Not authenticated");
    }
    await markIdsRead(ctx, userId, args.notificationIds);
  },
});

export const markManyAsReadContinue = internalMutation({
  args: { user_id: v.id("users"), notificationIds: v.array(v.id("notifications")) },
  handler: async (ctx, args) => {
    await markIdsRead(ctx, args.user_id, args.notificationIds);
  },
});

export const markAllAsRead = mutation({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      throw new Error("Not authenticated");
    }
    await markUnreadPage(ctx, userId);
  },
});

export const markAllAsReadContinue = internalMutation({
  args: { user_id: v.id("users"), before: v.number() },
  handler: async (ctx, args) => {
    await markUnreadPage(ctx, args.user_id, args.before);
  },
});

// ── The needs-input digest ───────────────────────────────────────────────────
//
// One alert an hour, not one per session. A fleet of sessions settling over an
// afternoon used to raise a desktop banner and a phone push EACH, because every
// settle writes its own notification row and the banner is driven off row
// arrivals. The rows are worth keeping — each one is the clickable record of a
// session waiting — so the fold-up happens to the ALERT, not to the list: rows
// written while a window is open carry `quiet`, which the desktop banner and
// the push both skip, and one aggregate row at the window's end carries the
// alert for all of them.
//
// The first settle in a quiet hour still alerts at once and OPENS the window,
// so a lone session waiting on you is as immediate as it ever was. Alerts are
// therefore always at least a window apart. On by default; the switch is
// `session_idle_digest` (absent reads as ON).
// The window and the wording live in the shared contracts, so the fold-up the
// phone shows and the one the web bell renders are the same fold-up.
export { IDLE_DIGEST_WINDOW_MS, summarizeIdleDigest };


export const createSessionNotification = mutation({
  args: {
    api_token: v.string(),
    conversation_id: v.id("conversations"),
    type: v.union(
      v.literal("session_idle"),
      v.literal("permission_request"),
      v.literal("session_error")
    ),
    title: v.string(),
    message: v.string(),
  },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) {
      return { error: "Unauthorized" };
    }

    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation || conversation.user_id !== auth.userId) {
      return { error: "Not found" };
    }
    return performDaemonSessionPush(ctx, conversation, args);
  },
});

// The daemon's own push for a session (createSessionNotification).
export async function performDaemonSessionPush(
  ctx: any,
  conversation: any,
  args: { type: "session_idle" | "permission_request" | "session_error"; title: string; message: string },
): Promise<{ notified: true } | { skipped: true }> {
  // A daemon titles every permission push alike; the person needs to know
  // which session is asking.
  const title = args.type === "permission_request"
    ? `${sessionLabel(conversation)} · needs permission`
    : args.title;
  const delivered = await deliverSessionNotificationToParties(
    ctx, conversation, args.type, title, args.message,
  );

  // Stamp the needs-input dedupe key so the server-side check
  // (checkNeedsInput) stands down for the episode this push already covered:
  // "session_idle" here is the legacy no-hook watcher path, and a
  // "permission_request" push covers the permission_blocked flavor even if
  // the pending_permissions record is slow to land. Under the owners model
  // the key means "this episode's people were rung", so a push that reached
  // nobody (an agent owner answers it) leaves it for the check that rings
  // them once the wait reaches them.
  const dedupeKind =
    args.type === "session_idle" ? "idle" :
    args.type === "permission_request" ? "permission_blocked" : null;
  if (dedupeKind && (delivered || !(await ownersModelOnMemo(ctx, conversation)))) {
    await ctx.db.patch(conversation._id, {
      needs_input_notified_key: `${conversation.message_count || 0}:${dedupeKind}`,
    });
  }

  if (delivered && args.type === "session_idle") {
    await ctx.scheduler.runAfter(0, internal.idleSummary.generateIdleSummary, {
      conversation_id: conversation._id,
    });
  }

  return delivered ? { notified: true } : { skipped: true };
}

// ── Needs-input push ─────────────────────────────────────────────────────────
//
// Pushes "this session is waiting on you" when a session TRANSITIONS into the
// inbox's needs-input bucket — the same classification that drives the web
// inbox grouping and its idle sound (classifyWorkState server-side;
// isSessionWaitingForInput / waitingSoundKey are the client mirrors). The
// daemon can't own this: it only reports raw agent_status, and "needs input"
// is a composite verdict (status + idle grace + queued messages + open polls)
// that can settle 45s AFTER the last write. So the write sites SCHEDULE a
// re-check — managedSessions.updateAgentStatus / heartbeat on a status change,
// messages.addMessages on an AskUserQuestion arrival — and this mutation
// recomputes the verdict at fire time. Deduped per (message_count, kind), the
// idle sound's exact key: one waiting episode pushes once, each new turn can
// push again.
//
// Exported as a plain function so the fake-db tests can drive the real logic
// (same pattern as pendingMessages).
export async function performNeedsInputCheck(
  ctx: any,
  args: { conversation_id: any; status_ts?: number },
): Promise<{ notified: boolean; reason?: string }> {
  const conv = await ctx.db.get(args.conversation_id);
  if (!conv || !conv.message_count) return { notified: false, reason: "no_content" };
  // A killed row is retired for good — the teardown is deliberate, and its
  // frozen flags never resurface anything.
  if (conv.inbox_killed_at) return { notified: false, reason: "killed" };
  // So is a closed one, for every machine report: its "stopped" is the
  // teardown the person asked for, never a stall to surface or route up.
  if (isClosedSession(conv)) return { notified: false, reason: "closed" };
  // Hidden rows (stashed, or a folded run carrying the legacy dismissed stamp)
  // do NOT return yet: the stall rule below needs the same derivation this
  // push uses. "Stash hides work, not stalls" — a hidden session may be quiet,
  // never quietly stuck, so a HARD block (open question, permission prompt,
  // dead process) clears the hide and the row surfaces in Needs You. The
  // push-etiquette guards (pinned, subagents, spawned fleets, schedule runs)
  // apply to the CHIME only and move below the stall block: a folded schedule
  // run stalled on a permission prompt is exactly the invisible-stall trap.
  const hidden = !!(conv.inbox_dismissed_at || (await stashedAtWithRide(ctx, conv)));

  const session = await ctx.db
    .query("managed_sessions")
    .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", args.conversation_id))
    .first();
  // Scheduled off a specific status change: if the status has moved since, the
  // newer write has its own check in flight — this one is stale.
  if (args.status_ts !== undefined && session?.agent_status_updated_at !== args.status_ts) {
    return { notified: false, reason: "superseded" };
  }

  const now = Date.now();
  const { state, agentStatus, activity, awaitingInput, hasPending, lastMsg, boundary } =
    await deriveConversationVerdict(ctx, conv, session, now);

  // A SESSION BOUNDARY — a resume, a clear, or a manual /compact landing the
  // pane at an idle prompt — settles the row with no turn behind it. Nothing
  // completed, so nothing is announced: no chime, no unstash, and above all no
  // needs_input_notified_key. That last one is why the gate sits HERE rather
  // than beside the chime: the key names the waiting episode this check
  // covered, and a boundary writing it would read as "already announced" and
  // swallow the real settle that follows at the same message count. Returning
  // first is what keeps the key an identity for real settles only (ct-49533).
  //
  // A boundary write does not schedule this check at all, so this is normally
  // unreachable; a check scheduled by another path (the AskUserQuestion
  // recheck in messages.ts) can still land on one.
  // A terminal dialog is the exception: a resume on a new machine is where most
  // of them open, and one that is on screen waits for a person.
  if (boundary && !(awaitingInput && openDialogOf(conv))) return { notified: false, reason: "session_boundary" };

  // An open question names its own ask, so the card says what is being asked.
  // The answer moves updated_at past it, which retires it (isSettleVerdictCurrent).
  const question = awaitingInput ? auqQuestionPreview(lastMsg, 400) : null;
  if (question && (conv.settle_verdict !== "needs_input" || conv.settle_ask?.text !== question || !isSettleVerdictCurrent(conv))) {
    await ctx.db.patch(conv._id, { settle_verdict: "needs_input", settle_verdict_at: now, settle_ask: { need: "answer", text: question } });
  }

  // The session's subscribers hear every waiting episode, before any of the
  // owner's quiet rules below (sessionWatch.notifyNeedsInputWatchers). A
  // terminal dialog's hear it with its people (lib/dialogPeople).
  let watchersTold: Set<string> | undefined;
  if (state === "needs_input" && !(awaitingInput && openDialogOf(conv))) {
    const watchKind = needsInputKind({ awaitingInput, agentStatus, isUnresponsive: activity.isUnresponsive });
    watchersTold = await notifyNeedsInputWatchers(ctx, conv, {
      kind: watchKind,
      key: `${conv.message_count}:${watchKind}`,
      title: sessionLabel(conv),
      message: needsInputMessage(watchKind, lastMsg, conv),
    });
  }

  // The route up (org-staffing.md S28). A hand (a session that reports to a
  // role) that ends a turn needing input tells its role at once, however it
  // asks: an open prompt, a dead process, a declared block, a question in
  // prose. The role, not the person, is its first reader. A role's standing
  // session tells the role it reports to the same way; one that reports to a
  // person is its own card in that person's inbox (the anchor rule in
  // placeInboxRow), so it tells nobody. What it tells is the role's
  // needs-input trigger, fired once per ask (agentTasks.routeUpWaitingSession).
  // A role that cannot be told (its trigger paused or cancelled, no standing
  // session, the org off, its machine away) is no reader at all: `unheard` sends the settle on
  // to the person's own notify below, so the wait is never swallowed.
  //
  // Under the owners model (team feature session_owners) the reader is the
  // session's agent owner, its role or the session it works for
  // (lib/agentOwnerWaits), and one it cannot reach, or that already passed
  // this wait up, sends the wait to the person owners: wait_up_at files it
  // under Needs You and the push below rings them.
  let unheard = false;
  const model = await agentOwnerFor(ctx, conv);
  // A standing escalation whose person can no longer open the session (its
  // visibility changed since, or their membership's did) goes on to someone
  // who can; the check that rerouting schedules rings them.
  if (model?.reachedPeople && (await rerouteEscalatedWait(ctx, conv))) return { notified: false, reason: "rerouted" };
  const agent = model?.agent ?? null;
  const routed = model ? !!agent : !!(conv.org_role_id || conv.standing_role_id);
  // The terminal's own dialog goes to people, past every stand-down below, and
  // brings a hidden row back as any stall does (lib/dialogPeople).
  const dialog = await routeOpenDialog(ctx, conv, { stopped: agentStatus === "stopped", asking: awaitingInput });
  if (dialog) {
    if (await isTeamOwnedConversation(ctx, conv._id, conv)) await resurfaceViewerTriageOnStall(ctx, conv);
    if (hidden) await restoreToInbox(ctx, conv);
    return { notified: dialog === "told", reason: dialog === "dup" ? "dup" : undefined };
  }
  if (routed && state === "needs_input" && !model?.reachedPeople) {
    const kind = needsInputKind({ awaitingInput, agentStatus, isUnresponsive: activity.isUnresponsive });
    const declared = declaredBlocked(conv);
    const stuck = awaitingInput || kind === "permission_blocked" || kind === "stopped" || kind === "unresponsive";
    // A stall or a declared block is certain now. A plain turn is not yet: a
    // finished turn lands here too, so it waits for the settle classifier,
    // which fires the route up on a needs-input verdict
    // (idleSummary.setIdleSummary). Only whether anyone can hear is known now.
    const since = (stuck ? session?.agent_status_updated_at : conv.thread_state_at) ?? lastMsg?.timestamp ?? now;
    // A permission prompt or a stopped process gets ROUTE_UP_STALL_GRACE_MS to
    // clear on its own: the check runs again then, and a status change in
    // between supersedes it, so a stall that cleared never wakes the role.
    const graceLeft = stuck && !awaitingInput && !declared ? since + ROUTE_UP_STALL_GRACE_MS - now : 0;
    if (graceLeft > 0) {
      await ctx.scheduler.runAfter(graceLeft, internal.notifications.checkNeedsInput, {
        conversation_id: conv._id,
        status_ts: session?.agent_status_updated_at,
      });
    } else if (stuck || declared) {
      const wait = { why: stuck ? kind : "blocked", since, stuck };
      unheard = (await (agent ? routeWaitToAgentOwner(ctx, conv, agent, wait) : routeUpWaitingSession(ctx, conv, wait))) === "unreachable";
    } else {
      unheard = (await (agent ? agentOwnerHears(ctx, conv, agent) : routeUpHears(ctx, conv))) === "unreachable";
    }
  }
  if (agent && state === "needs_input" && (unheard || model?.reachedPeople)) {
    unheard = true;
    if (!model?.reachedPeople) await escalateWait(ctx, conv);
  }
  // A child no window seats for its person (lib/inboxOwners unseatedChild: a
  // dead parent's, until its release is written, or a released subagent its
  // runner did not start) has no agent: its wait escalates, as an unreachable
  // parent's would, so its person lists it.
  if (model?.orphaned && state === "needs_input" && !model.reachedPeople && !cutOffForDeadLead(conv)) await escalateWait(ctx, conv);
  // One pinned done with a card still open waits on its person too, whom the card itself rang.
  else if (model?.orphaned && !model.reachedPeople && (await askingCard(ctx, conv))) {
    await escalateWait(ctx, conv);
    return { notified: false, reason: "decision_card" };
  }

  // ── The stall rule ─────────────────────────────────────────────────────────
  // Only the HARD kinds count as a stall: the machine cannot proceed (open
  // AskUserQuestion, permission prompt) or is gone (dead / unresponsive with
  // output). A plain finished turn — the needs_input fallthrough — is quiet
  // progress and never breaks a hide; neither does the classifier. Clearing
  // both stamps mirrors --needs-attention (agentTasks.completeTaskRun) and the
  // blocked declaration (conversations.setThreadState): one contract, three
  // doors. No push from here — the row surfacing in Needs You IS the signal,
  // and the machine-turn guard below would suppress the chime anyway.
  //
  // A finished turn nobody classified (no pin; the settle classifier has not
  // spoken) files under Needs You, so it brings back a closed session a
  // machine woke, by settleHideFields: an ordinary one now, a role's, anchor's
  // or standing trigger's home only once the classifier says it asked
  // (idleSummary.performSetIdleSummary).
  const stallKind = needsInputKind({ awaitingInput, agentStatus, isUnresponsive: activity.isUnresponsive });
  const stalled =
    state === "needs_input" &&
    (awaitingInput || stallKind === "permission_blocked" || stallKind === "stopped" || stallKind === "unresponsive");
  const asksPerson = awaitingInput || stallKind === "permission_blocked";
  const settle = { returnsOnDone: closeReturnsOnDone(conv), asked: false };
  // A team session's hides are each person's own (lib/viewerTriage), and the
  // same two rules reach them. Its row carries none, so it goes on below.
  if (state === "needs_input" && (await isTeamOwnedConversation(ctx, conv._id, conv))) {
    if (stalled) await resurfaceViewerTriageOnStall(ctx, conv, asksPerson);
    else await resurfaceViewerClosesOnSettle(ctx, conv, settle);
  }
  if (hidden) {
    if (stalled) {
      if (staysHiddenOnStall(conv, asksPerson)) return { notified: false, reason: "hidden" };
      await restoreToInbox(ctx, conv);
      return { notified: false, reason: "unstashed_stall" };
    }
    const back = state === "needs_input" ? settleHideFields(conv, settle) : null;
    if (back) {
      await ctx.db.patch(conv._id, back);
      return { notified: false, reason: "closed_settle" };
    }
    return { notified: false, reason: "hidden" };
  }
  // A session a role looks after reaches the person through the role
  // (org-staffing.md S28): its own settle rings nobody. The role reads it
  // first and raises what needs a person in its own thread, and that card
  // chimes like any session waiting on them.
  // A role's standing session that reports to a role rides that role's card
  // the same way (S28), so it rings nobody either.
  if ((model ? !!agent : !!conv.org_role_id) && !unheard) {
    return { notified: false, reason: model ? "agent_owner" : "under_role" };
  }
  // ── Push etiquette (chime only) ────────────────────────────────────────────
  // An escalated wait (its agent owner could not hear it or passed it up, or
  // its parent died) is meant for its people: the push etiquette below (a pin,
  // a schedule run, the machine-turn guard, the daemon's own permission push)
  // never swallows it.
  const escalated = !!model && (unheard || waitReachedPeople(conv));
  // The sound skips pinned (isSessionWaitingForInput's !is_pinned arms).
  if (conv.inbox_pinned_at && !escalated) return { notified: false, reason: "pinned" };
  // Mirror of the web's isSub guard (inboxStore), exactly and in the same
  // order: a released child (parent_released_at: a person took it over) skips
  // both stand-downs and is heard like any session they own; otherwise a
  // child that answers to its parent stands down here (reason "subagent": the
  // shared answersToParent; a workflow sub keeps this reason too, though
  // isAgentSpawnedConversation would also catch it) and an agent-spawned row
  // at the gate just below (reason "agent_spawned"). The
  // idle sound skips these, so the push does too. A worktree (local
  // --isolated, path-stamped, or a cloud host's) is a LOCATION, not a parent,
  // so a human-started worktree session pushes. Agent fan-out in worktrees
  // (cast spawn --isolated/--cloud from inside a session, agent-team fleets)
  // still stands down at the agent_spawned gate because those rows carry
  // spawned_by_conversation_id / agent_name; a fan-out started from a plain
  // terminal has no spawner and pushes per worker — intended: human-started
  // fan-out is first-class. The schedule_run stand-down further down is
  // server-only (the chime has no agent_task_id case).
  // Under the owners model who owns it decides who hears, so these two
  // stand-downs are the model's own: a child its parent session owns never
  // reaches here unless the wait went up to its people.
  const takenOver = conv.parent_released_at != null;
  if (!model && !takenOver && (answersToParent(conv) || conv.is_workflow_sub)) {
    return { notified: false, reason: "subagent" };
  }
  // The bar is "a session the USER was driving is waiting on THEM". Machine-
  // initiated sessions never clear it: agent fan-out (cast spawn, agent-team
  // fleets — the same classification that gates the "started coding" team
  // notification) and schedule runs park idle after every turn by design.
  if (!model && !takenOver && isAgentSpawnedConversation(conv)) {
    return { notified: false, reason: "agent_spawned" };
  }
  if (conv.agent_task_id && !escalated) {
    return { notified: false, reason: "schedule_run" };
  }
  // The settle classifier is NOT scheduled from here any more: this check
  // stands down for pinned / agent-spawned / schedule-run rows before this
  // point, and those need a verdict too. It has its own entry off the same
  // status change (managedSessions.scheduleNeedsInputCheck →
  // idleSummary.classifySettle).
  // A hosted assistant conversation asks only through its decision row (the
  // approval card, which rings on its own), the same rule as the server's
  // ownAsk and the web's sessionHasOpenQuestion. A settled answer is the
  // person's to read, never "waiting for you": nine finished answers once
  // rang as nine conversations needing them (pl-840).
  if (isHostedAgentType(conv.agent_type)) return { notified: false, reason: "hosted" };
  if (state !== "needs_input") return { notified: false, reason: "not_needs_input" };

  const kind = needsInputKind({ awaitingInput, agentStatus, isUnresponsive: activity.isUnresponsive });
  // Dead/unresponsive sessions land in needs-input on the web too, but a push
  // for every deliberately closed terminal session is noise — keep the push to
  // the genuinely-waiting kinds.
  if (kind === "stopped" || kind === "unresponsive") {
    // A dead session asks nobody anything: its escalation ends, so it holds
    // no one's inbox.
    if (escalated) await ctx.db.patch(conv._id, { wait_up_at: undefined, wait_up_count: undefined, wait_up_person: undefined });
    return { notified: false, reason: "dead" };
  }

  // The waiting episode's identity, and only a REAL settle ever reaches it —
  // the boundary return above is what keeps it that way (ct-49533). The key
  // stays this exact shape because the daemon's own permission push writes it
  // too (notifySession, always for a real settle) and the two must match for
  // that stand-down to work. Under the owners model it means "this episode's
  // people were covered": the daemon's push stamps it only on a delivery
  // (one its agent owner answered reaches nobody), and this check only past
  // the agent's stand-down. So it alone decides whether this check stands down.
  const key = `${conv.message_count}:${kind}`;
  if (conv.needs_input_notified_key === key) return { notified: false, reason: "dup" };

  // The waiting turn must have been STARTED by the human. A turn kicked off by
  // another session's cast send (arrives wrapped in <session-message>) or by a
  // schedule injection into a live conversation (<scheduled-task>, the
  // taskScheduler --context current path) parks the session idle without the
  // user having asked anything — that's the machinery talking to itself, not a
  // session waiting on its human. Runs after the verdict so the extra indexed
  // read is only paid when we'd otherwise push.
  const lastUserMsg = await ctx.db
    .query("messages")
    .withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv._id))
    .order("desc")
    .filter((q: any) => q.eq(q.field("role"), "user"))
    .first();
  // An escalated wait (its agent owner could not be told, or passed it up)
  // is meant for its people whoever started the turn: an agent-owned session
  // is driven by session messages and scheduled frames as a rule.
  if (!escalated && isMachineStartedTurn(lastUserMsg?.content)) {
    return { notified: false, reason: "machine_turn" };
  }

  // The daemon already pushes "Permission needed" when it creates the pending
  // permission record — only cover the recordless blocks (AskUserQuestion and
  // scraped prompts, which the daemon's SKIP_TOOLS deliberately skips). Off
  // the owners model only: under it a daemon push that rang its people
  // stamped the key (`dup` above), and one that rang nobody (its agent owner
  // answered) left the ringing to this check.
  if (kind === "permission_blocked" && !model) {
    const open = await ctx.db
      .query("pending_permissions")
      .withIndex("by_conversation_status", (q: any) =>
        q.eq("conversation_id", conv._id).eq("status", "pending"),
      )
      .first();
    if (open) {
      await ctx.db.patch(conv._id, { needs_input_notified_key: key });
      return { notified: false, reason: "daemon_permission_push" };
    }
  }

  // Mark BEFORE delivering so a conflicting retry can't double-push. Under
  // the owners model a wait its agent owner answered returned above, so this
  // episode is its people's: covered, whatever their notification settings,
  // and escalatedAsks files it by this key.
  await ctx.db.patch(conv._id, { needs_input_notified_key: key });

  const delivered = await deliverSessionNotificationToParties(
    ctx, conv, "session_idle", sessionLabel(conv), needsInputMessage(kind, lastMsg, conv), watchersTold,
  );
  return { notified: delivered };
}

function needsInputMessage(kind: string, lastMsg: any, conv: any): string {
  if (openDialogOf(conv)) return dialogMessage(conv, lastMsg);
  return (kind === "awaiting_input" ? auqQuestionPreview(lastMsg) : null) ??
    agentWordsPreview(lastMsg) ??
    conv.idle_summary ??
    "Waiting for your input";
}

// Machine-authored user turns: another session's cast send and the schedule
// injector both wrap their prompts in a sentinel tag the human never types.
function isMachineStartedTurn(content: string | undefined | null): boolean {
  const c = (content || "").trimStart();
  return c.startsWith("<session-message") || c.startsWith("<scheduled-task") || c.startsWith("<session-escalation");
}

// The first question of an open AskUserQuestion poll — the most useful push
// body for "Claude is asking you something". tool_calls[].input is a JSON
// string (messages schema).
export function auqQuestionPreview(lastMsg: any, max?: number): string | null {
  const tc = lastMsg?.tool_calls?.find((t: any) => t.name === "AskUserQuestion");
  if (!tc) return null;
  try {
    const q = JSON.parse(tc.input)?.questions?.[0]?.question;
    return notifPreview(typeof q === "string" ? q : null, max);
  } catch {
    return null;
  }
}

// The fold-up. Runs at the end of an open window and delivers ONE alert for
// every session that started waiting inside it.
//
// Two facts are re-read rather than trusted: a session the person already
// answered (its message count moved past the episode the row announced) and a
// session they stashed are dropped, so the alert never names work that is no
// longer waiting. When nothing survives, the window closes WITHOUT stamping an
// alert — a quiet hour must not spend the next hour's budget, so the next
// session to settle alerts at once.
//
// Exported plain for the fake-db tests, same pattern as performNeedsInputCheck.
export async function performIdleDigestFlush(
  ctx: any,
  userId: any,
): Promise<{ notified: boolean; reason?: string; count?: number }> {
  const user = await ctx.db.get(userId);
  if (!user) return { notified: false, reason: "no_user" };
  const state = user.idle_digest_state;
  const now = Date.now();
  const since = state?.last_alerted_at ?? 0;
  const windowEndsAt = since + IDLE_DIGEST_WINDOW_MS;
  // The window moved after this flush was armed (an alert landed inside it).
  // Wait out the rest rather than alerting early.
  if (now < windowEndsAt) {
    await ctx.db.patch(user._id, {
      idle_digest_state: { last_alerted_at: since, flush_due_at: windowEndsAt },
    });
    await ctx.scheduler.runAfter(windowEndsAt - now, internal.notifications.idleDigestFlush, {
      user_id: user._id,
    });
    return { notified: false, reason: "early" };
  }

  const rows = await ctx.db
    .query("notifications")
    .withIndex("by_recipient_created", (q: any) =>
      q.eq("recipient_user_id", user._id).gte("created_at", since),
    )
    .collect();
  const waiting = rows.filter((n: any) => n.quiet && n.type === "session_idle" && !n.read);

  const titles: string[] = [], named = new Set<string>();
  for (const row of waiting) {
    const conv = row.conversation_id ? await ctx.db.get(row.conversation_id) : null;
    if (!conv || conv.inbox_killed_at || conv.inbox_dismissed_at || (await stashedAtWithRide(ctx, conv))) continue;
    // Rows written before hosted conversations stood down above.
    if (isHostedAgentType(conv.agent_type)) continue;
    // Held by "only my top priorities": it stays in the bell, never in an alert.
    if (await focusHolds(ctx, user, conv)) continue;
    // The episode this row announced, still current: the dedupe key names the
    // message count the session settled at, so a reply (which grows the count)
    // reads as answered.
    if (!String(conv.needs_input_notified_key ?? "").startsWith(`${conv.message_count || 0}:`)) continue;
    titles.push(sessionLabel(conv));
    named.add(String(conv._id));
  }
  const only = named.size === 1 ? [...named][0] : undefined; // one named: the banner opens it

  if (titles.length === 0) {
    // Close the window without spending an alert.
    await ctx.db.patch(user._id, { idle_digest_state: { last_alerted_at: since } });
    return { notified: false, reason: "nothing_waiting" };
  }

  // Replace, don't stack: the bell holds at most one fold-up, and the fresh
  // _id is what the desktop banner watcher reads as "new".
  for (const row of rows) {
    if (row.type === "sessions_need_input") await ctx.db.delete(row._id);
  }

  const { title, message } = summarizeIdleDigest(titles);
  // Stamp BEFORE delivering so a racing second flush can't double-alert.
  await ctx.db.patch(user._id, { idle_digest_state: { last_alerted_at: now } });
  const notifId = await ctx.db.insert("notifications", {
    recipient_user_id: user._id,
    type: "sessions_need_input",
    ...(only ? { conversation_id: only } : {}),
    message,
    read: false,
    created_at: now,
  });
  if (user.push_token && user.notifications_enabled) {
    await enqueuePush(ctx, {
      user,
      notification_id: notifId,
      type: "sessions_need_input",
      title,
      body: message,
      data: { type: "sessions_need_input", count: titles.length, ...(only ? { conversationId: only } : {}) },
    });
  }
  return { notified: true, count: titles.length };
}

export const idleDigestFlush = internalMutation({
  args: { user_id: v.id("users") },
  handler: (ctx, args) => performIdleDigestFlush(ctx, args.user_id),
});

export const checkNeedsInput = internalMutation({
  args: {
    conversation_id: v.id("conversations"),
    // agent_status_updated_at at scheduling time; the check aborts if the
    // status moved on since (a newer transition owns its own check).
    status_ts: v.optional(v.number()),
  },
  handler: (ctx, args) => performNeedsInputCheck(ctx, args),
});

// A parent that dies (killed or deleted) no longer owns its children: they
// fall back to their people, their implicit starter included (the shared
// rule reads a dead parent as released). This writes that release down on
// each child under the owners model that still matters to a person (its
// process is alive, or a wait stands), so the nested window lists a subagent
// for its starter: one past the kill cascade's reach, or a deleted parent's,
// which the cascade never takes. A child that is finished (declaredOver) is
// history even while its process still heartbeats, like an idle one with no
// process: it stays unreleased and in nobody's inbox, and cannot crowd out
// the nested window's real releases. A wait the parent was told stood "With
// <parent>" and rang nobody, and the needs-input check runs only when the
// child's own status moves, so its check runs again here and reaches the
// child's people, as it does for a card of the child's that is still open.
// Paged, 50 children a call, over the sessions nested under it (a spawned
// peer was never its child), so the kill or delete mutation never carries it.
const DEAD_PARENT_PAGE = 50;

// Its model provider cut the worker off (a usage limit, a dead sign-in) before
// it asked a person anything. The lead that wanted its result is gone, so the
// stop is nobody's to clear: a finished run left seven stopped reviewers in its
// person's Needs You (ct-122138).
function cutOffForDeadLead(child: any): boolean {
  return child.parent_released_at == null && child.pending_api_error === true &&
    (child.pending_api_error_kind === "limit" || child.pending_api_error_kind === "auth") &&
    // A nested worker gets no settle verdict, so its own pin is where it asks; a person's message takes that pin down.
    child.thread_state_status !== "blocked" && !child.settle_ask?.need;
}

export async function performReleaseDeadParentChildren(
  ctx: { db: any; scheduler: any },
  args: { parent_id: string; released_at: number; cursor?: string | null },
): Promise<{ released: number; rechecked: number }> {
  const page = await ctx.db
    .query("conversations")
    .withIndex("by_parent_conversation_id", (q: any) => q.eq("parent_conversation_id", args.parent_id))
    .paginate({ numItems: DEAD_PARENT_PAGE, cursor: args.cursor ?? null });
  let released = 0;
  let rechecked = 0;
  const now = Date.now();
  const shared = sharedOwnersReads(ctx);
  for (const child of page.page) {
    if (child.inbox_killed_at || child.status !== "active" || !(await ownersModelOnMemo(ctx, child))) continue;
    const card = await askingCard(ctx, child);
    // Cut off with a card still open, it did ask its person.
    if (!card && cutOffForDeadLead(child)) continue;
    const waiting = card || standingWait(child);
    const live = await liveProcess(ctx, child, now);
    if (!waiting && (!live || declaredOver(child, live, args.released_at))) continue;
    if (child.parent_released_at == null) {
      // Its parent no longer owns it: an owners change no person made, so its
      // runner is the actor and `parent_ended` says why (lib/ownersAudit).
      const pin_reopened_at = child.pin_reopened_at ?? (child.is_subagent && child.thread_state_status === "done" && live && reopened(child, live) ? child.last_turn_at : undefined);
      await withOwnersAudit(ctx, child, { user_id: child.user_id }, "parent_ended", () => ctx.db.patch(child._id, { parent_released_at: args.released_at, pin_reopened_at }), {
        rowsUnchanged: true, ownersModel: true, read: shared.read,
      });
      released++;
    }
    if (waiting) {
      await ctx.scheduler.runAfter(0, internal.notifications.checkNeedsInput, { conversation_id: child._id });
      rechecked++;
    }
  }
  if (!page.isDone) {
    await ctx.scheduler.runAfter(0, internal.notifications.releaseDeadParentChildren, { ...args, cursor: page.continueCursor });
  }
  return { released, rechecked };
}

// A member's visibility change can shut out the person a wait on one of
// their sessions escalated to (teams.applyMembershipVisibilityChange, the one
// writer of it): each standing escalation on their active sessions in that
// team goes on to someone who can open it (rerouteEscalatedWait). Paged.
const MEMBER_ESCALATIONS_PAGE = 100;
export async function performRerouteMemberEscalations(
  ctx: { db: any; scheduler: any },
  args: { user_id: string; team_id: string; cursor?: string | null },
): Promise<{ rerouted: number }> {
  const page = await ctx.db
    .query("conversations")
    .withIndex("by_team_user_status_updated", (q: any) => q.eq("team_id", args.team_id).eq("user_id", args.user_id).eq("status", "active"))
    .filter((q: any) => q.neq(q.field("wait_up_person"), undefined))
    .paginate({ numItems: MEMBER_ESCALATIONS_PAGE, cursor: args.cursor ?? null });
  let rerouted = 0;
  for (const conv of page.page) if (await rerouteEscalatedWait(ctx, conv)) rerouted++;
  if (!page.isDone) await ctx.scheduler.runAfter(0, internal.notifications.rerouteMemberEscalations, { ...args, cursor: page.continueCursor });
  return { rerouted };
}

export const rerouteMemberEscalations = internalMutation({
  args: { user_id: v.string(), team_id: v.string(), cursor: v.optional(v.union(v.string(), v.null())) },
  handler: (ctx, args) => performRerouteMemberEscalations(ctx, args),
});

export const releaseDeadParentChildren = internalMutation({
  // `spawned` is a deploy-window alias (ct-102140): a page the previous
  // build queued over the spawned peers, which no parent owns now. Its cursor
  // is another index's, so it ends here.
  args: { parent_id: v.string(), released_at: v.number(), spawned: v.optional(v.boolean()), cursor: v.optional(v.union(v.string(), v.null())) },
  handler: (ctx, { spawned, ...args }) => (spawned ? Promise.resolve({ released: 0, rechecked: 0 }) : performReleaseDeadParentChildren(ctx, args)),
});

// The ask a session's role was told about (routeUpWaitingSession), still
// unanswered after ROLE_ANSWER_MS, goes to its people as if the role had
// passed it up. Only a real ask: a declared block, a pin's ask that the
// role has not written to the session since, or a turn the settle check read as
// needing the person. A block the session keeps pinned over later turns is the same ask and
// is not told again, so it is looked at again. `once` is the catch-up pass's
// look (settleCatchUp.ts), which books no other.
export async function performRaiseHeldAsk(ctx: any, args: { conversation_id: Id<"conversations">; episode?: string; once?: boolean }): Promise<"raised" | "later" | "over"> {
  const conv = await ctx.db.get(args.conversation_id);
  if (!conv || conv.inbox_killed_at || isClosedSession(conv) || conv.hand_wake_notified_key !== args.episode) return "over";
  const blocked = conv.thread_state_status === "blocked";
  const model = await agentOwnerFor(ctx, conv);
  if (model?.agent?.kind !== "role") return "over";
  const asks = (declaredBlocked(conv) && !(await leadHoldsBlock(ctx, conv))) || (pinAskStands(conv) && !(await roleWroteSincePin(ctx, model.agent.id, conv))) || (conv.settle_verdict === "needs_input" && !!conv.settle_ask?.need && isSettleVerdictCurrent(conv));
  const session = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conv._id)).first();
  const raise = asks && !model.reachedPeople && (await asksBesideCards(ctx, conv)) && (await deriveConversationVerdict(ctx, conv, session, Date.now())).state === "needs_input";
  if (raise) {
    await escalateWait(ctx, conv);
    await ctx.scheduler.runAfter(0, internal.notifications.checkNeedsInput, { conversation_id: conv._id });
  }
  if (blocked && !args.once) await ctx.scheduler.runAfter(ROLE_ANSWER_MS, internal.notifications.raiseHeldAsk, args);
  return raise ? "raised" : blocked ? "later" : "over";
}

export const raiseHeldAsk = internalMutation({
  args: { conversation_id: v.id("conversations"), episode: v.optional(v.string()), once: v.optional(v.boolean()) },
  handler: (ctx, args) => performRaiseHeldAsk(ctx, args),
});

// A session's agent owner (its role, or the session it works for) passes
// what the session waits on up to its person owners (`cast own <s> --pass-up`):
// the wait files under Needs You and the needs-input check rings them. Only
// under the owners model (team feature session_owners), and only while an
// agent owns it: without one its waits already reach its people.
// Only the agent owner itself (the owning session, or the role's own standing
// session, named by from_session) or a person who owns the session may.
export async function performPassWaitUp(ctx: any, userId: Id<"users">, session: string, fromSession?: string, opts: { tokenId?: Id<"api_tokens"> } = {}): Promise<{ short_id: string }> {
  const readable = async (c: any) => (await checkConversationAccess(ctx, userId, c)) !== "denied";
  const conv = await findConversationByAnyRefWhere(ctx, session, readable, callerFirst(userId));
  if (!conv) throw new Error(`No session found for "${session}"`);
  const model = await agentOwnerFor(ctx, conv);
  if (!model) throw new Error("Passing a wait up needs the session owners feature on the session's team");
  if (!model.agent) throw new Error("No agent owns it: its waits already reach its people");
  const personOwner = !!(await sessionOwnerRow(ctx, conv._id, userId));
  const sender = fromSession?.trim() ? await findConversationByAnyRefWhere(ctx, fromSession.trim(), readable, callerFirst(userId)) : null;
  // The sender must be a session the caller runs: the agent owner's own
  // session acting, never one they can merely read.
  const isAgent = !!sender && String(sender.user_id) === String(userId) && (model.agent.kind === "session"
    ? String(sender._id) === model.agent.id
    : String(sender.standing_role_id ?? "") === model.agent.id);
  if (!isAgent && !personOwner) throw new Error("Only its agent owner, from its own session, or a person who owns it can pass its wait up");
  if (!model.reachedPeople) {
    if (model.agent.kind === "session") await waitLeftOwner(ctx, conv);
    await escalateWait(ctx, conv);
    // Who answers the session changed hands: an authority event, as an
    // owners change is (lib/ownersAudit).
    await recordAuthorityEvent(ctx, {
      kind: "session_wait_passed_up",
      actor_user_id: userId,
      ...(sender ? { actor_conversation_id: sender._id } : {}),
      ...(opts.tokenId ? { actor_token_id: opts.tokenId } : {}),
      conversation: conv,
      detail: { before: { answered_by: { kind: model.agent.kind, id: String(model.agent.id) } }, after: { answered_by: "people" }, via: `${doorOf(opts.tokenId)}:pass_up` },
    });
  }
  await ctx.scheduler.runAfter(0, internal.notifications.checkNeedsInput, { conversation_id: conv._id });
  return { short_id: conv.short_id ?? String(conv._id).slice(0, 7) };
}

export const passWaitUp = mutation({
  args: { session: v.string(), from_session: v.optional(v.string()), api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const token = args.api_token ? await verifyApiToken(ctx, args.api_token, false) : null;
    const userId = args.api_token ? token?.userId : await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    return performPassWaitUp(ctx, userId as Id<"users">, args.session, args.from_session, { tokenId: token?.tokenId as Id<"api_tokens"> | undefined });
  },
});

const ENTITY_TYPE_VALIDATOR = v.union(
  v.literal("task"),
  v.literal("doc"),
  v.literal("plan"),
  v.literal("conversation")
);

const WATCH_TABLE = { task: "tasks", doc: "docs", plan: "plans", conversation: "conversations" } as const;

export const isWatching = query({
  args: {
    entity_type: ENTITY_TYPE_VALIDATOR,
    entity_id: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    if (!args.entity_id) return false;
    const userId = await getAuthUserId(ctx);
    if (!userId) return false;
    const sub = await ctx.db
      .query("entity_subscriptions")
      .withIndex("by_user_entity", (q: any) =>
        q.eq("user_id", userId).eq("entity_type", args.entity_type).eq("entity_id", args.entity_id)
      )
      .first();
    return sub ? !sub.muted : false;
  },
});

export const toggleWatch = mutation({
  args: {
    entity_type: ENTITY_TYPE_VALIDATOR,
    entity_id: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    const existing = await ctx.db
      .query("entity_subscriptions")
      .withIndex("by_user_entity", (q: any) =>
        q.eq("user_id", userId).eq("entity_type", args.entity_type).eq("entity_id", args.entity_id)
      )
      .first();
    if (existing) {
      if (existing.reason === "watching") {
        await ctx.db.delete(existing._id);
        return { watching: false };
      }
      await ctx.db.patch(existing._id, { muted: !existing.muted });
      return { watching: existing.muted };
    }
    // A watcher receives what is said on the thing: only someone who can
    // read it may start watching it.
    const entityId = ctx.db.normalizeId(WATCH_TABLE[args.entity_type], args.entity_id);
    const entity: any = entityId ? await ctx.db.get(entityId) : null;
    const readable = !!entity && (
      args.entity_type === "task" ? await canAccessTask(ctx, userId, entity)
      : args.entity_type === "doc" ? await canAccessDoc(ctx, userId, entity)
      : args.entity_type === "plan" ? await canAccessPlan(ctx, userId, entity)
      : await canAccessConversation(ctx, userId, entity)
    );
    if (!readable) throw new Error("Not found");
    await ctx.db.insert("entity_subscriptions", {
      user_id: userId,
      entity_type: args.entity_type,
      entity_id: args.entity_id,
      reason: "watching",
      muted: false,
      created_at: Date.now(),
    });
    return { watching: true };
  },
});
