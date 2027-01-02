import { internalMutation, mutation } from "./functions";
import type { MutationCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { verifyApiToken } from "./apiTokens";
import { bumpWindow, windowSpent } from "./ipRateLimit";
import { sessionLabel } from "./lib/decisionRing";
import { AGENT_NOTICE_PER_WINDOW, AGENT_NOTICE_USER_PER_WINDOW, AGENT_NOTICE_WINDOW_MS, checkAgentNotice } from "@codecast/shared/contracts/agentNotice";
import { v, type ObjectType } from "convex/values";
import { commentIdValidator } from "./lib/conversationCommentRows";
import { enqueuePush } from "./pushRouter";
import { isTeamMember } from "./privacy";
import { canAccessConversation, canAccessDoc, canAccessPlan, canAccessTask } from "./lib/access";
import { ENTITY_TYPE, NOTIFICATION_TYPE } from "./lib/notificationTypes";
import { isEphemeralTask } from "./lib/taskExecution";
import { projectNameOf, pushesStrippedFor, stripPushContent } from "./lib/pushPrivacy";
import { buildExpoPushMessage, expoPushMessageBytes } from "./lib/expoPushMessage";
import { expoWireLimit, pushRelayConfig } from "./lib/pushRelay";
import { sessionNotifyLevel } from "./lib/sessionWatch";
import { decisionAreasPushOn, decisionPushOn, sessionIdleOn } from "@codecast/shared/contracts";
import { findConversationBySessionReference } from "./conversationSessionLookup";

export const PREFERENCE_MAP: Record<string, string> = {
  task_assigned: "task_activity",
  task_status_changed: "task_activity",
  task_commented: "task_activity",
  task_completed: "task_activity",
  task_failed: "task_activity",
  task_unblocked: "task_activity",
  doc_updated: "doc_activity",
  doc_commented: "doc_activity",
  plan_status_changed: "plan_activity",
  plan_task_completed: "plan_activity",
  mention: "mention",
  comment_reply: "mention",
  conversation_comment: "mention",
  artifact_commented: "artifact_activity",
  team_session_start: "team_session_start",
  permission_request: "permission_request",
  session_idle: "session_idle",
  session_error: "session_error",
  session_assigned: "session_assigned",
  // A priority passed to you comes with the sessions you now own: the same switch.
  priority_passed: "session_assigned",
  // A direct @you in chat is a mention like any other, so it rides the existing
  // key rather than inventing a second switch for the same idea. Thread replies
  // and @here are chat activity, which people mute separately.
  chat_mention: "mention",
  chat_reply: "chat_activity",
  chat_here: "chat_activity",
  // A DM is addressed to you by construction — same class as a mention.
  chat_dm: "mention",
  chat_added: "chat_activity",
  chat_post: "chat_activity",
  // A machine under load has its own switch: muting it must not also mute the
  // session errors (signed out, usage limit) a person does have to act on.
  daemon_overloaded: "machine_alerts",
  machine_overloaded: "machine_alerts",
  daemon_down: "machine_alerts",
  shared_folders: "machine_alerts",
  // The digest says the same thing its members say, so it rides the same
  // switch: muting "session idle" mutes the fold-up too.
  sessions_need_input: "session_idle",
  // The role is addressing the person by name about their own goals: the
  // same class as a mention, under the switch a person already has.
  goal_stall: "mention",
  // News about what the team can do, like a teammate starting a session.
  device_shared: "team_session_start",
  // The line's news about a cause is task news, under the switch a person
  // already has for their tasks.
  card_waiting: "task_activity",
  change_shipped: "task_activity",
  cause_reopened: "task_activity",
  // A deploy took off what the person's own push put live: addressed to them
  // by name, a mention's class.
  deploy_dropped_work: "mention",
  // An automatic deploy failed and holds its commit, addressed to the person it ran as.
  auto_deploy_failed: "mention",
  deploy_behind: "mention",
  // Production is still paused, addressed to the person who lifts it.
  production_paused: "mention",
  // Decision notices have their own switch. An unset one reads as the mention
  // switch they used to ride (decisionPushOn), so nothing changes until a
  // person flips it. Someone acted on a question addressed to you by name:
  decision_answered_for_you: "decision",
  // a decision handed to you by name, with a note:
  decision_passed: "decision",
  decision_escalated: "decision",
  // a teammate's decision shared to you because you cover its project, under
  // a switch of its own that follows "decision" until set (decisionAreasPushOn):
  decision_assigned: "decision_areas",
  // a card waiting on you (lib/decisionPush.ts, which applies this switch itself):
  decision_waiting: "decision",
  // a session of theirs blocked on them (lib/blockedPush.ts, which applies this switch itself):
  session_blocked: "decision",
  // and a comment on a decision you own or discuss.
  decision_comment: "decision",
  decision_time_moved: "decision",
  // Someone asking into your team (yours to decide), and being let into one:
  // both addressed to one person by name, the same class as a mention.
  team_join_request: "mention",
  team_join_approved: "mention",
  // A watch that names the person by hand alerting: addressed to them, a mention's class.
  metric_alert: "mention",
  // A role the person answers for moved machines: addressed to them by name.
  role_moved: "mention",
  // An agent's `cast alert` has its own switch, so a person can silence
  // agents without silencing people.
  agent_notice: "agent_notice",
};

// The switches for news addressed to the person by name, which a muted session does not silence.
const ADDRESSED_PREFS = new Set(["mention", "decision", "decision_areas"]);

function isNotificationEnabled(
  prefs: Record<string, any> | undefined,
  notificationType: string
): boolean {
  const prefKey = PREFERENCE_MAP[notificationType];
  if (prefKey === "session_idle") return sessionIdleOn(prefs);
  if (prefKey === "decision") return decisionPushOn(prefs);
  if (prefKey === "decision_areas") return decisionAreasPushOn(prefs);
  if (!prefs) return true;
  if (!prefKey) return true;
  const val = prefs[prefKey];
  if (val === undefined) return true;
  return val !== false;
}

// Who performed the act behind a subscription. See schema entity_subscriptions.via.
export const SUBSCRIPTION_VIA = v.union(v.literal("human"), v.literal("agent"));
export type SubscriptionVia = "human" | "agent";

type SubscriptionReason = "creator" | "assignee" | "mentioned" | "commenter" | "watching";

/** Follow an entity, or re-engage a muted follow (ensureSubscribed), from inside any mutation. */
export async function ensureSubscription(
  ctx: { db: any },
  args: { user_id: Id<"users">; entity_type: string; entity_id: string; reason: SubscriptionReason; via?: SubscriptionVia },
) {
  const existing = await ctx.db
    .query("entity_subscriptions")
    .withIndex("by_user_entity", (q: any) =>
      q
        .eq("user_id", args.user_id)
        .eq("entity_type", args.entity_type)
        .eq("entity_id", args.entity_id)
    )
    .first();

  if (existing) {
    const patch: Record<string, unknown> = {};
    // A human act on a row an agent (or legacy write) enrolled upgrades it:
    // the person has now shown attention. Never downgrade human to agent.
    if (args.via === "human" && existing.via !== "human") patch.via = "human";
    // Re-engagement clears a mute (a handoff or an explicit unwatch): the
    // person's own human act, or attention directed AT them — an assignment
    // or a mention — whoever typed it. Agent acts never unmute.
    if (
      existing.muted &&
      (args.via === "human" || args.reason === "assignee" || args.reason === "mentioned")
    ) {
      patch.muted = false;
    }
    if (Object.keys(patch).length > 0) await ctx.db.patch(existing._id, patch);
    return existing._id;
  }

  return await ctx.db.insert("entity_subscriptions", {
    user_id: args.user_id,
    entity_type: args.entity_type,
    entity_id: args.entity_id,
    reason: args.reason,
    ...(args.via ? { via: args.via } : {}),
    muted: false,
    created_at: Date.now(),
  });
}

export const ensureSubscribed = internalMutation({
  args: {
    user_id: v.id("users"),
    entity_type: ENTITY_TYPE,
    entity_id: v.string(),
    reason: v.union(
      v.literal("creator"),
      v.literal("assignee"),
      v.literal("mentioned"),
      v.literal("commenter"),
      v.literal("watching")
    ),
    via: v.optional(SUBSCRIPTION_VIA),
  },
  handler: async (ctx, args) => ensureSubscription(ctx, args),
});

// The durable "handed off / not following" marker on one (user, entity). A
// muted row grants no thread membership and no fan-out, whatever its reason,
// and it survives agent acts; only re-engagement (ensureSubscribed above) or
// an explicit unwatch clears it. Muting a person with no subscription row
// files one, so the marker exists to deny the identity legs (owner, assignee)
// that never read subscriptions to enroll.
export const setSubscriptionMuted = internalMutation({
  args: {
    user_id: v.id("users"),
    entity_type: ENTITY_TYPE,
    entity_id: v.string(),
    muted: v.boolean(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("entity_subscriptions")
      .withIndex("by_user_entity", (q: any) =>
        q
          .eq("user_id", args.user_id)
          .eq("entity_type", args.entity_type)
          .eq("entity_id", args.entity_id)
      )
      .first();
    if (existing) {
      if (existing.muted !== args.muted) await ctx.db.patch(existing._id, { muted: args.muted });
      return existing._id;
    }
    if (!args.muted) return null;
    return await ctx.db.insert("entity_subscriptions", {
      user_id: args.user_id,
      entity_type: args.entity_type,
      entity_id: args.entity_id,
      reason: "watching",
      muted: true,
      created_at: Date.now(),
    });
  },
});

const EMIT_ARGS = {
  event_type: NOTIFICATION_TYPE,
  // Absent for actors without an account (an anonymous artifact commenter);
  // actor_name/actor_avatar carry their display identity instead.
  actor_user_id: v.optional(v.id("users")),
  actor_name: v.optional(v.string()),
  actor_avatar: v.optional(v.string()),
  entity_type: ENTITY_TYPE,
  entity_id: v.string(),
  message: v.string(),
  link: v.optional(v.string()),
  conversation_id: v.optional(v.id("conversations")),
  // A decision notice's conversation names its session, not its card. Push
  // coalescing needs the card's stable id to keep distinct questions apart.
  decision_id: v.optional(v.string()),
  comment_id: v.optional(commentIdValidator),
  // Chat deep link: entity_id already carries the channel, this names the exact
  // message. Both ride into the push payload so a tap lands on the message
  // rather than on the app.
  chat_message_id: v.optional(v.id("chat_messages")),
  chat_thread_root_id: v.optional(v.id("chat_messages")),
  direct_recipient_id: v.optional(v.id("users")),
  // The caller already decided who this is news for (a task comment reaches
  // the same people its Threads row moves for). Skips the subscription scan.
  recipient_ids: v.optional(v.array(v.id("users"))),
  // The push banner's parts, when they differ from the bell row. The bell
  // keeps `message` (one full sentence); a phone banner reads like a
  // messaging app: title = who, subtitle = where, body = the words alone.
  push_subtitle: v.optional(v.string()),
  push_body: v.optional(v.string()),
  // false = bell row only, no phone push. A line a machine wrote in chat
  // rings the bell and never buzzes a pocket (agent-channels.md C3).
  push: v.optional(v.boolean()),
  // true = bell row only: no desktop banner and no phone push. For news worth
  // finding later that nobody should be interrupted for.
  quiet: v.optional(v.boolean()),
  // true = delivered whatever the recipient's notification switches say: the only way something they alone must act on
  // reaches them (an approval card with no session to ask it in, changeApprovalCards).
  always: v.optional(v.boolean()),
  // true = the phone push breaks through Focus (iOS time-sensitive), like a
  // permission request does. Rides the push data to pushRouter's flush.
  time_sensitive: v.optional(v.boolean()),
};

function notificationPushData(args: ObjectType<typeof EMIT_ARGS>): Record<string, any> {
  return {
    entity_type: args.entity_type,
    entity_id: args.entity_id,
    conversationId: args.conversation_id,
    decision_id: args.decision_id,
    type: args.event_type,
    link: args.link,
    // Chat taps route on these ids: mobile opens /chat/<channelId>,
    // or the thread screen when threadRootId is present — a reply's
    // words live in the thread, so that is where the tap must land.
    channelId: args.entity_type === "chat_channel" ? args.entity_id : undefined,
    messageId: args.chat_message_id,
    threadRootId: args.chat_thread_root_id,
    ...(args.time_sensitive ? { timeSensitive: true } : {}),
  };
}

/** Whether someone watching a work item or a session may read it now. Any other kind has no watchers' rule of its own. */
async function watcherReads(ctx: MutationCtx, userId: Id<"users">, type: string, id: string): Promise<boolean> {
  if (type === "task") {
    const rowId = ctx.db.normalizeId("tasks", id);
    const row = rowId && (await ctx.db.get(rowId));
    return !!row && (await canAccessTask(ctx, userId, row));
  }
  if (type === "plan") {
    const rowId = ctx.db.normalizeId("plans", id);
    const row = rowId && (await ctx.db.get(rowId));
    return !!row && (await canAccessPlan(ctx, userId, row));
  }
  if (type === "conversation") {
    const rowId = ctx.db.normalizeId("conversations", id);
    const row = rowId && (await ctx.db.get(rowId));
    return !!row && (await canAccessConversation(ctx, userId, row));
  }
  return true;
}

// The one fan-out. Callable inside a mutation's own transaction, so a
// caller with a plain ctx (sessionDecisions) notifies without a nested
// runMutation.
export async function emitNotification(ctx: MutationCtx, args: ObjectType<typeof EMIT_ARGS>) {
  // Ephemeral bookkeeping rings nobody (task-graph.md TG9). A comment on it
  // arrives already narrowed to the people it calls on (commentReaches), and a
  // run's card waits on the one person it names, whose only notice this is
  // (lib/decisionRing.ts lineNoticesCard): the task may just carry the run.
  if (args.event_type !== "task_commented" && args.event_type !== "card_waiting" && (await isEphemeralTask(ctx, args.entity_type, args.entity_id))) return { notified: 0 };
  const now = Date.now();
  const actor = args.actor_user_id ? await ctx.db.get(args.actor_user_id) : null;
  // A snapshot wins: Slack inbound names the person who posted, not the
  // workspace bridge the row is stored under. Same for a session-typed line.
  const actorName = args.actor_name || actor?.name || actor?.github_username || "Someone";

  type UserDoc = NonNullable<Awaited<ReturnType<typeof ctx.db.get<"users">>>>;
  const recipients: UserDoc[] = [];

  const actorId = args.actor_user_id?.toString();
  const named = args.recipient_ids ?? (args.direct_recipient_id ? [args.direct_recipient_id] : null);
  if (named) {
    const seen = new Set<string>();
    for (const id of named) {
      if (id.toString() === actorId || seen.has(id.toString())) continue;
      seen.add(id.toString());
      const u = await ctx.db.get(id);
      if (u) recipients.push(u);
    }
  } else {
    const subs = await ctx.db
      .query("entity_subscriptions")
      .withIndex("by_entity", (q: any) =>
        q
          .eq("entity_type", args.entity_type)
          .eq("entity_id", args.entity_id)
      )
      .collect();

    const seen = new Set<string>();
    for (const sub of subs) {
      if (sub.muted) continue;
      const uid = sub.user_id.toString();
      if (uid === actorId || seen.has(uid)) continue;
      seen.add(uid);
      const u = await ctx.db.get(sub.user_id);
      // The notice carries the thing's title or a comment's words, and a watch outlives the watcher's access.
      if (u && (await watcherReads(ctx, u._id, args.entity_type, args.entity_id))) recipients.push(u);
    }
  }

  // A chat notification carries the message's own text in the bell and in the
  // phone banner, so who receives it is a privacy decision, not a routing one.
  // chat.ts already computes the recipient list and re-checks membership, but
  // this is the fan-out every future caller reaches for — and it does not
  // otherwise re-check anything — so the channel's own gate is applied here
  // too. A member removed from the team stops receiving the text immediately,
  // even if a stale subscription row outlives them.
  let allowed = recipients;
  if (args.entity_type === "chat_channel") {
    const channelId = ctx.db.normalizeId("chat_channels", args.entity_id);
    const channel = channelId ? await ctx.db.get(channelId) : null;
    if (!channel) return { notified: 0 };
    const members: typeof recipients = [];
    for (const recipient of recipients) {
      // The one membership check, from privacy.ts. A local copy of this query
      // is how a future rule (a hidden membership, a pending invite) gets
      // applied everywhere except the fan-out that ships message text.
      if (await isTeamMember(ctx, recipient._id, channel.team_id)) {
        members.push(recipient);
      }
    }
    allowed = members;
  }
  // A doc's notice carries its title or a comment's words: a subscription that
  // outlived the reader's access brings nothing.
  if (args.entity_type === "doc") {
    const docId = ctx.db.normalizeId("docs", args.entity_id);
    const doc = docId ? await ctx.db.get(docId) : null;
    if (!doc) return { notified: 0 };
    const readers: typeof recipients = [];
    for (const recipient of recipients) {
      if (await canAccessDoc(ctx, recipient._id, doc)) readers.push(recipient);
    }
    allowed = readers;
  }

  let created = 0;
  // News about a session reaches nobody who muted it (or its project, folder
  // or runner), except what is addressed to them by name or must reach them.
  const addressed = args.always || ADDRESSED_PREFS.has(PREFERENCE_MAP[args.event_type]);
  const conv = !addressed && args.conversation_id ? await ctx.db.get(args.conversation_id) : null;

  for (const recipient of allowed) {
    if (
      !args.always &&
      !isNotificationEnabled(
        recipient.notification_preferences as any,
        args.event_type
      )
    ) {
      continue;
    }
    if (conv && (await sessionNotifyLevel(ctx, recipient, conv)) === "muted") continue;

    const notifId = await ctx.db.insert("notifications", {
      recipient_user_id: recipient._id,
      type: args.event_type as any,
      actor_user_id: args.actor_user_id,
      actor_name: args.actor_name,
      actor_avatar: args.actor_avatar,
      entity_type: args.entity_type as any,
      entity_id: args.entity_id,
      link: args.link,
      conversation_id: args.conversation_id,
      comment_id: args.comment_id,
      chat_message_id: args.chat_message_id,
      message: args.message,
      read: false,
      created_at: now,
      ...(args.time_sensitive ? { time_sensitive: true } : {}),
      ...(args.quiet ? { quiet: true } : {}),
    });

    created++;

    if (args.push !== false && !args.quiet && recipient.push_token && recipient.notifications_enabled) {
      await enqueuePush(ctx, {
        user: recipient,
        notification_id: notifId,
        type: args.event_type,
        title: actorName,
        subtitle: args.push_subtitle,
        body: args.push_body ?? args.message,
        data: notificationPushData(args),
      });
    }
  }

  return { notified: created };
}

export const emit = internalMutation({
  args: EMIT_ARGS,
  handler: (ctx, args) => emitNotification(ctx, args),
});

// ── An agent alerts its own person (`cast alert`) ───────────────────────────

export type AgentNoticeResult = { ok: true; delivered: boolean } | { ok: false; error: string };

// The ring stamp is minted only when the outbox flushes. Reserve the largest
// real values here so accepting an alert cannot depend on a short early seq.
const AGENT_NOTICE_RING_HEADROOM = {
  notificationSeq: Number.MAX_SAFE_INTEGER,
  notificationEpoch: "00000000-0000-0000-0000-000000000000",
  notificationKey: `00000000-0000-0000-0000-000000000000.${Number.MAX_SAFE_INTEGER}`,
};

/** The exact single-push wire shape, with delivery-time headroom, for preflight and boundary tests. */
export function agentNoticeExpoMessage(opts: {
  pushToken?: string;
  sessionLabel: string;
  title: string;
  body: string;
  link?: string;
  urgent?: boolean;
  conversationId: string;
  project: string | null;
  strip: boolean;
}): Record<string, any> {
  const data = {
    ...notificationPushData({
      event_type: "agent_notice",
      entity_type: "conversation",
      entity_id: opts.conversationId,
      conversation_id: opts.conversationId,
      link: opts.link,
      time_sensitive: opts.urgent,
    } as ObjectType<typeof EMIT_ARGS>),
    ...AGENT_NOTICE_RING_HEADROOM,
  };
  const content = {
    title: opts.sessionLabel,
    subtitle: opts.body ? opts.title : undefined,
    body: opts.body || opts.title,
    data,
  };
  return buildExpoPushMessage({
    push_token: opts.pushToken ?? "",
    ...content,
    interruption_level: opts.urgent ? "time-sensitive" : undefined,
    badge: 99,
  }, opts.strip ? stripPushContent(content, opts.project) : content);
}

/**
 * An agent's alert to the person who owns its session, and only to them: there
 * is no recipient argument. The session must be one the caller's own account
 * runs, so a token can alert nobody but its own person, and each session may
 * send only a few alerts per window. Unlike the internal `notifications.create`
 * (internal because it let anyone send any text to anyone), this cannot reach
 * another account. Delivery follows the person's "Agent alerts" switch and the
 * ordinary push routing: presence hold, dedup, and reading the row cancels it.
 */
export async function agentNoticeCore(
  ctx: MutationCtx,
  userId: Id<"users">,
  args: { session_id?: string; title: string; body?: string; urgent?: boolean; link?: string },
): Promise<AgentNoticeResult> {
  const checked = checkAgentNotice(args);
  if (!checked.ok) return checked;
  const conv: Doc<"conversations"> | null = args.session_id
    ? await findConversationBySessionReference(ctx, args.session_id, userId)
    : null;
  if (!conv) {
    return { ok: false, error: "cast alert works only inside an agent session of your own" };
  }
  const owner = await ctx.db.get(conv.user_id);
  if (!owner || owner.is_bot) return { ok: false, error: "This session runs as an agent account, so it has no person to alert" };
  const message = checked.body ? `${checked.title}: ${checked.body}` : checked.title;
  const duplicate = (await ctx.db
    .query("notifications")
    .withIndex("by_recipient_conversation", (q: any) =>
      q.eq("recipient_user_id", conv.user_id).eq("conversation_id", conv._id))
    .collect()).find((n: any) => n.type === "agent_notice" && !n.read && n.message === message);
  const linkChanged = duplicate && (duplicate.link ?? undefined) !== checked.link;
  const urgentUpgrade = duplicate && args.urgent === true && duplicate.time_sensitive !== true;
  if (duplicate && !linkChanged && !urgentUpgrade) return { ok: true, delivered: true };
  // Urgency is an upgrade, never a downgrade: a plain retry of an urgent alert
  // is idempotent, and changing its link keeps the time-sensitive delivery.
  const urgent = args.urgent === true || duplicate?.time_sensitive === true;

  const label = sessionLabel(conv);
  const bytes = expoPushMessageBytes(agentNoticeExpoMessage({
    pushToken: owner.push_token,
    sessionLabel: label,
    title: checked.title,
    body: checked.body,
    link: checked.link,
    urgent,
    conversationId: String(conv._id),
    project: projectNameOf(conv.project_path),
    strip: await pushesStrippedFor(ctx, owner._id),
  }));
  const wireLimit = expoWireLimit(!!pushRelayConfig());
  if (bytes > wireLimit) {
    return { ok: false, error: `The alert, link and session name are too large for a phone push (${bytes} UTF-8 bytes; maximum ${wireLimit}); shorten them or leave it in the session` };
  }

  const userBudgetKey = `agent-notice:user:${userId}`;
  const conversationBudgetKey = `agent-notice:conversation:${conv._id}`;
  // Preflight writes nothing: a refusal, a muted recipient and an idempotent
  // repeat must leave both windows exactly as they were.
  const userWait = await windowSpent(ctx.db, userBudgetKey, AGENT_NOTICE_USER_PER_WINDOW, AGENT_NOTICE_WINDOW_MS);
  if (userWait !== null) {
    const minutes = Math.max(1, Math.ceil(userWait / 60_000));
    return { ok: false, error: `Your sessions have sent ${AGENT_NOTICE_USER_PER_WINDOW} alerts in ${AGENT_NOTICE_WINDOW_MS / 60_000} minutes; try again in ${minutes} minute${minutes === 1 ? "" : "s"}, or leave it in the session` };
  }
  const conversationWait = await windowSpent(ctx.db, conversationBudgetKey, AGENT_NOTICE_PER_WINDOW, AGENT_NOTICE_WINDOW_MS);
  if (conversationWait !== null) {
    const minutes = Math.max(1, Math.ceil(conversationWait / 60_000));
    return { ok: false, error: `This session has sent ${AGENT_NOTICE_PER_WINDOW} alerts in ${AGENT_NOTICE_WINDOW_MS / 60_000} minutes; try again in ${minutes} minute${minutes === 1 ? "" : "s"}, or leave it in the session` };
  }
  const notice = {
    event_type: "agent_notice" as const,
    actor_name: label,
    entity_type: "conversation" as const,
    entity_id: String(conv._id),
    conversation_id: conv._id,
    direct_recipient_id: conv.user_id,
    message,
    push_subtitle: checked.body ? checked.title : undefined,
    push_body: checked.body || checked.title,
    link: checked.link,
    ...(urgent ? { time_sensitive: true } : {}),
  };
  let notified: number;
  if (duplicate) {
    // One unread bell row remains the source of truth. A changed link or an
    // urgent upgrade patches its staged push; after a flush, stage a fresh one.
    await ctx.db.patch(duplicate._id, {
      link: checked.link,
      ...(urgent ? { time_sensitive: true } : {}),
    });
    const pending = (await ctx.db
      .query("push_outbox")
      .withIndex("by_user", (q: any) => q.eq("user_id", owner._id))
      .collect()).filter((row: any) => String(row.notification_id) === String(duplicate._id));
    for (const row of pending) {
      await ctx.db.patch(row._id, { data: notificationPushData(notice) });
    }
    if (pending.length === 0 && owner.push_token && owner.notifications_enabled) {
      await enqueuePush(ctx, {
        user: owner,
        notification_id: duplicate._id,
        type: "agent_notice",
        title: label,
        subtitle: notice.push_subtitle,
        body: notice.push_body,
        data: notificationPushData(notice),
      });
    }
    notified = 1;
  } else {
    ({ notified } = await emitNotification(ctx, notice));
  }
  if (notified > 0) {
    await bumpWindow(ctx.db, userBudgetKey, AGENT_NOTICE_USER_PER_WINDOW, AGENT_NOTICE_WINDOW_MS);
    await bumpWindow(ctx.db, conversationBudgetKey, AGENT_NOTICE_PER_WINDOW, AGENT_NOTICE_WINDOW_MS);
  }
  return { ok: true, delivered: notified > 0 };
}

/** `cast alert "<title>" "<body>"` (POST /cli/alert). The session's owner is the only recipient. */
export const alertFromCli = mutation({
  args: {
    api_token: v.string(),
    session_id: v.optional(v.string()),
    title: v.string(),
    body: v.optional(v.string()),
    urgent: v.optional(v.boolean()),
    link: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<AgentNoticeResult> => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) return { ok: false, error: "Unauthorized" };
    const { api_token: _token, ...rest } = args;
    return agentNoticeCore(ctx, auth.userId, rest);
  },
});
