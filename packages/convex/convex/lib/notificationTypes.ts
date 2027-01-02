import { v } from "convex/values";

// The notification unions, imported by every module that writes a
// notification, so a new type cannot be added to one list and missed by the
// others. They live in a leaf because notificationRouter.ts reaches
// notifications.ts back through its imports: a union defined in either one and
// read at load by the other throws a TDZ ReferenceError whenever the defining
// module loads first.
export const ENTITY_TYPE = v.union(
  v.literal("task"),
  v.literal("doc"),
  v.literal("plan"),
  v.literal("conversation"),
  v.literal("artifact"),
  v.literal("chat_channel"),
  // A machine, for the daemon loop freeze alert. Nothing subscribes to a device:
  // the alert goes to its owner through direct_recipient_id.
  v.literal("device"),
  // A place in a repository (`owner/repo@sha` or `owner/repo#12`), for a code
  // comment that names someone. Direct recipients only, like a device: nobody
  // subscribes to a commit.
  v.literal("code"),
  // A role, by short id: a goal stall notice to a person who reports to it
  // (org-roles-run-work.md R6). Direct recipients only.
  v.literal("org_role"),
  // A team, for a join request found by work email (teamDiscovery.ts).
  // Direct recipients only.
  v.literal("team"),
  // A machine by its daemon device id, for the overload alert: it opens that
  // machine's offload review on Resources. Direct recipients only.
  v.literal("machine"),
  // One of the person's passkeys, added or removed (passkeys.ts). Direct
  // recipients only: it goes to the passkey's owner.
  v.literal("passkey"),
  // A weekly card, by its week key (weeklyCards.ts). Direct recipients only.
  v.literal("weekly_card"),
  // A metric watch, by its short id (metricAlerts.ts). Direct recipients only.
  v.literal("metric_watch"),
  // A deploy, by its short id (deploys.noticeDroppedWork). Direct recipients only.
  v.literal("deploy"),
  // A priority, by its short id (priorityHandoff: one passed to you). Direct recipients only.
  v.literal("priority"),
  // A code change, by its short id (changes.md CH13): its stop, its landing, its deploy. Direct recipients only.
  v.literal("change")
);

export const NOTIFICATION_TYPE = v.union(
  v.literal("mention"),
  v.literal("comment_reply"),
  v.literal("conversation_comment"),
  v.literal("team_invite"),
  v.literal("session_idle"),
  v.literal("permission_request"),
  v.literal("session_error"),
  v.literal("session_assigned"),
  v.literal("team_session_start"),
  v.literal("task_completed"),
  v.literal("task_failed"),
  v.literal("task_assigned"),
  v.literal("task_status_changed"),
  v.literal("task_commented"),
  v.literal("doc_updated"),
  v.literal("doc_commented"),
  v.literal("plan_status_changed"),
  v.literal("plan_task_completed"),
  v.literal("artifact_commented"),
  v.literal("chat_mention"),
  v.literal("chat_reply"),
  v.literal("chat_here"),
  v.literal("chat_dm"),
  v.literal("chat_added"),
  // An ordinary channel line, emitted only to members whose per-channel notify
  // level is "all" (chat.ts gates it). For everyone else plain chatter stays
  // unread state with no row and no push.
  v.literal("chat_post"),
  // The daemon on one machine spent more than its budget frozen in the last hour.
  v.literal("daemon_overloaded"),
  // A laptop has been under sustained CPU or memory pressure (machineResources).
  v.literal("machine_overloaded"),
  // A team machine's admin daemon has been down an hour; joins and removals wait for it.
  v.literal("daemon_down"),
  // A file version was replaced in the person's shared data folders, or their hold was switched (dataSyncNotice).
  v.literal("shared_folders"),
  // A role tells a person who reports to it that a high priority goal has
  // stalled (org-roles-run-work.md R6): one line, once a day at most.
  v.literal("goal_stall"),
  // The hourly fold-up of "sessions are waiting for you" (notifications.ts).
  v.literal("sessions_need_input"),
  // New messages in a session the recipient subscribed to every message of.
  v.literal("session_activity"),
  // A teammate shared a machine with a team the recipient is on.
  v.literal("device_shared"),
  // The line (the-line-end-to-end.md LE16): a change card waits on the
  // recipient, a cause's change shipped, a watched cause reopened.
  v.literal("card_waiting"),
  v.literal("change_shipped"),
  v.literal("cause_reopened"),
  // A deploy took off what the recipient's uncommitted push put on its target.
  v.literal("deploy_dropped_work"),
  // A deploy that went out by itself (policy auto) failed: its commit is held until someone deploys again.
  v.literal("auto_deploy_failed"),
  // A deploy target stays behind main past its deadline, addressed to the person who publishes it.
  v.literal("deploy_behind"),
  // Production is still paused and the recipient lifts it.
  v.literal("production_paused"),
  // A task assigned to the recipient is unblocked and no session owns it.
  v.literal("task_unblocked"),
  // Someone outside a decision's people answered it for them.
  v.literal("decision_answered_for_you"),
  // A teammate passed the recipient one of their priorities (priorityHandoff.ts).
  v.literal("priority_passed"),
  // A decision passed or escalated to the recipient, with the sender's note.
  v.literal("decision_passed"),
  v.literal("decision_escalated"),
  v.literal("decision_assigned"),
  // A card waiting on the recipient: every card one session asked in one turn (lib/decisionPush.ts).
  v.literal("decision_waiting"),
  // A session of the recipient's pinned itself blocked on them (lib/blockedPush.ts).
  v.literal("session_blocked"),
  // A comment in a decision's thread the recipient owns or takes part in.
  v.literal("decision_comment"),
  // A card in the person's queue must now be answered sooner (lib/cardUntil.ts).
  v.literal("decision_time_moved"),
  // Finding a team by work email: a request to its admins, then the approval.
  v.literal("team_join_request"),
  v.literal("team_join_approved"),
  // A passkey was added to or removed from the recipient's account. Mapped to
  // no preference, so no switch mutes it: it is how a passkey an agent set up
  // with the person's sign-in reaches their phone.
  v.literal("passkey_changed"),
  // The recipient's weekly card for the week just ended is built (weeklyCards.ts).
  // Quiet: a bell row to find on Monday, never a push.
  v.literal("weekly_card"),
  // A metric watch that names the recipient crossed its line, is still past
  // it, or recovered (metricAlerts.ts).
  v.literal("metric_alert"),
  // A role's standing session moved off a quiet host, or could not (roleFailover.ts).
  v.literal("role_moved"),
  // An agent's `cast alert` to the person who owns its session (notificationRouter.agentNoticeCore).
  v.literal("agent_notice")
);
