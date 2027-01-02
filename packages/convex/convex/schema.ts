import { changeApprovalRecordValidator } from "./lib/changeApprovalRecordValidator";
import { callNotesValidator } from "./lib/callNotesShape";
import { permissionRemovalValidator } from "./lib/permissionRemoval";
import { ruleRequestValidator } from "./lib/permissionRuleRequest";
import { distributionValidator, updateStateValidator } from "./lib/deviceUpdate";
import { resourceOffloadIntent } from "./resourceOffloadSchema";
import { syncOutboxTables } from "./syncOutboxSchema";
import { pushReceiptTables } from "./pushReceiptsSchema";
import { projectRepoLinkTables } from "./projectRepoLinksSchema";
import { conversationPageTables } from "./conversationPagesSchema";
import { temporarySessionTables } from "./temporarySessionsSchema";
import { pullRequestAuthorFields } from "./lib/pullRequestAuthorFields";
import { defineSchema, defineTable } from "convex/server";
import { authTables } from "@convex-dev/auth/server";
import { v } from "convex/values";
import { AGENT_STATUSES, DAEMON_COMMANDS, TEAM_FEATURE_KEYS, type TeamFeatureKey } from "@codecast/shared/contracts";
import { secretExtraFields } from "./lib/secretFields";
import { toolSessionMark } from "./lib/toolSessions";
import { userModelPreferenceFields } from "./lib/userModelPreferences";
import { userPrivacyFields } from "./lib/userPrivacyFields";
import { autoContinueFields, personTurnFields } from "./lib/personTurnFields";
import { poolGrowthFields, cloudHostReportValidator, cloudPlacementProgressValidator, hostReadinessValidator, localMirrorValidator } from "./lib/cloudHostValidators";
import { openTaskValidator } from "./lib/openTasksValidator";
import { changeGuideStepValidator, changeGuideValidator } from "./lib/changeGuideValidator";
import { followViewValidator } from "./lib/followView";
import { TASK_EFFORTS, TASK_PRIORITIES, TASK_STATUS_CATEGORIES, TASK_STATUS_COLORS } from "@codecast/shared/tasks";
import { taskWaitValidator } from "./lib/taskWaitValidator";
import { messagingPolicyValidator } from "./lib/messagingPolicyValidator";
import { DOC_TYPES } from "@codecast/shared/docs";
import { LINE_CATEGORIES } from "@codecast/shared/contracts/goalsBrief";
import { proseAnchorValidator } from "./lib/proseAnchorValidator";
import { chatRoundValidator } from "./lib/chatRoundValidator";
import { codeAnchorValidator } from "./lib/codeAnchorValidator";
import { lineSlotsValidator } from "./lib/lineSlotsValidator";
import { workflowEdgeValidator, workflowNodeValidator, workflowSnapshotValidator } from "./lib/workflowGraphValidators";
import { cardReadFields } from "./lib/cardReaders"; import { shotsValidator } from "./lib/shotsValidator";
import { ccAccountsValidator, ccAutoSwitchStateValidator, ccLoginFlowValidator, ccMintFlowValidator } from "./ccAccountsShared";
import { mcpLoginFlowValidator } from "./lib/mcpLoginFlow";
import { agentProfileLooksValidator, claudeProfileInventoryValidator, claudeProfileLooksValidator, cloudAgentBlocksValidator, cloudSessionSyncFields, deviceSettingsValidator, modelInventoryValidator, profileInventoryValidator } from "./deviceSettingsShared";
import { metricValidator } from "./lib/metricSeries";
import { callSpeakerValidator } from "./lib/callSpeakers";
import { capabilityTables, teamKitTables } from "./capabilitiesSchema";
import { externalAuthorValidator } from "./lib/externalAuthor";
import { prCheckValidator, prCommitValidator, prFileValidator } from "./lib/prPartValidators";
import { chatAttachmentValidator } from "./lib/chatAttachment";
import { storyScreenValidator } from "./lib/storyScreens";
import { publishedLineProfileValidator } from "./lib/lineProfileValidator";
import { signalPlacedValidator } from "./lib/signalPlacedValidator";
import { predictedValidator, realisedValidator } from "./lib/predictionValidators";
import { callTables, recordingFileFields } from "./callsSchema";
import { googleOAuthTables } from "./googleOAuthSchema";
import { mcpTables } from "./mcpSchema";
import { mcpServerTables } from "./mcpServersSchema";
import { uploadTables } from "./uploadsSchema";
import { pageAppValidator } from "./lib/pageAppValidator";
import { roleIconValidator } from "./lib/roleIconValidator";
import { deliveryTargetValidator } from "./lib/registerOnly";
import { assistantTables } from "./assistantSchema";
import { castMachineTables } from "./castMachinesSchema";
import { daemonCommandClaimTables } from "./daemonCommandClaimsSchema";
import { stopRecordValidator } from "./stopRecordSchema";
import { dataSyncTables } from "./dataSyncSchema";
import { oauthConnectorTables } from "./oauthConnectorsSchema";
import { issueSyncTables, taskExternalValidator, taskCommentExternalValidator } from "./issueSyncSchema";
import { planVersionTables } from "./planVersionsSchema";
import { agentTables } from "./agentSchema";
import { expectationTables } from "./expectationsSchema";
import { machineResourceTables } from "./machineResourcesSchema";
import { deviceStartQueueFields, startQueueFields, subagentFleetFields, subagentSlotsTable } from "./startQueuesSchema";
import { deviceHeartbeatFields } from "./lib/deviceHeartbeatFields";
import { loginReportFields } from "./lib/loginReportFields";
import { teamHostTables } from "./teamHostsSchema";
import { voiceFeatureFields } from "./lib/voiceFeatureSchema";
import { repoReadTables } from "./repoReadSchema";
import { accountPoolTables } from "./accountPoolSchema";
import { managedDeviceTables, teamPolicyValidator } from "./managedDevicesSchema";
import { externalEventDataValidator, ingestTables } from "./ingestSchema";
import { envTables, goalEnvValidator } from "./envSchema";
import { momentsTables } from "./momentsSchema";
import { liveArtifactTables } from "./liveArtifactsSchema";
import { pageStateTables } from "./pageStateSchema";
import { dataQueryTables } from "./dataQueriesSchema";
import { deployTables } from "./deploySchema";
import { lineTrialTables } from "./lineTrialSchema";
import { orgRoleTokenTables } from "./orgRoleTokensSchema";
import { liveFlowTables } from "./liveFlowsSchema";
import { flowMapTables } from "./flowMapSchema";
import { sessionFlowTables } from "./sessionFlowsSchema";
import { priorityFocusValidator, priorityTables } from "./prioritiesSchema";
import { folderMoveFields, folderTables } from "./foldersSchema";
import { landedChangeTables } from "./landedChangesSchema";
import { codeChangeTables } from "./codeChangesSchema";
import { slackTables } from "./slackSchema";
import { channelTables } from "./channelsSchema";
import { callRoomTables } from "./callRoomSchema";
import { passkeyTables } from "./passkeysSchema";
import { vaultAccessTables } from "./vaultAccessSchema";
import { secretValueTables } from "./secretValuesSchema";
import { accessLogTables } from "./accessLogSchema";
import { workspaceKeyTables } from "./workspaceKeySchema";
import { sessionRecapTables } from "./sessionRecapsSchema";
import { sessionNarrativeTables } from "./sessionNarrativesSchema";
import { teamReadKeyTables } from "./teamReadKeysSchema";
import { messageGistTables } from "./messageGistsSchema";
import { dataDeletionTables } from "./dataDeletionsSchema";
import { pageClearTables } from "./pageClearsSchema";
import { agentTaskTables } from "./agentTasksSchema";
import { decisionValidator, intentSourceValidator, milestoneValidator, questionValidator, scoreValidator } from "./lib/initiativeValidators";
import { orgTables } from "./orgSchema";
import { ENTITY_TYPE } from "./lib/notificationTypes";

// Derived from the single source of truth in @codecast/shared/contracts so the
// schema, validators, the CLI daemon, and the browser store can never drift.
// Each accepts exactly the same set as the old hand-written unions.
const agentStatusFieldValidator = v.union(
  ...AGENT_STATUSES.map((s) => v.literal(s)),
);
const daemonCommandValidator = v.union(
  ...DAEMON_COMMANDS.map((c) => v.literal(c)),
);

const taskStatusCategoryValidator = v.union(
  ...TASK_STATUS_CATEGORIES.map((s) => v.literal(s)),
);
// A team's editable task statuses (Linear-style): named statuses within the
// six fixed categories, in display order. Absent = the shared defaults, one
// per category. See @codecast/shared/tasks/statuses.ts for the contract.
const teamTaskStatusesValidator = v.array(v.object({
  id: v.string(),
  name: v.string(),
  category: taskStatusCategoryValidator,
  color: v.optional(v.union(...TASK_STATUS_COLORS.map((c) => v.literal(c)))),
}));
// Per-team opt-in features (chat, calls). Only flags that were ever set are
// stored; an absent flag reads as OFF (teamFeatureEnabled in shared
// contracts). Every key optional so a new feature needs no migration.
// A member's level of team visibility and one segment of its time split
// (teamVisibility.ts). Shared by team_memberships and the deleted-team roster.
const teamVisibilityLevelValue = v.union(
  v.literal("hidden"),
  v.literal("activity"),
  v.literal("summary"),
  v.literal("full")
);
const teamVisibilityLevel = v.optional(teamVisibilityLevelValue);
const visibilitySegment = v.object({
  before: v.number(),
  visibility: teamVisibilityLevelValue,
});

// One optional flag per catalog key, so a new team feature can be stored the
// moment it is catalogued (a hand list here once lacked "line").
const optionalFlag = () => v.optional(v.boolean());
const teamFeaturesValidator = v.object(
  Object.fromEntries(TEAM_FEATURE_KEYS.map((k) => [k, optionalFlag()])) as Record<TeamFeatureKey, ReturnType<typeof optionalFlag>>,
);

// A ship of one surface (cli, desktop, backend...) as Changes records it on a
// story ("shipped in cli 1.1.163") and on a day's edition.
const changeReleaseValidator = v.object({
  surface: v.string(),
  version: v.optional(v.string()),
  sha: v.string(),
  at: v.number(),
  // A pushed tag or bump (`release`), or a `cast ship mark` (`deploy`), and the deploy object it recorded (dp-N).
  kind: v.optional(v.union(v.literal("release"), v.literal("deploy"))),
  deploy: v.optional(v.string()),
});

// The entity kinds that can participate in entity-conversation links.
const linkableEntityTypeValidator = v.union(
  v.literal("task"),
  v.literal("plan"),
);

const settleAskValidator = v.object({ need: v.optional(v.union(v.literal("decision"), v.literal("answer"), v.literal("access"), v.literal("step"))), stalled: v.optional(v.boolean()), text: v.string() });

export default defineSchema({
  // Capability library tables (fleet mirror + catalog cache). Defined in their
  // own module so the capability functions and their tests share one source;
  // spread here because a deploy only ships what this file names.
  ...capabilityTables,
  ...folderTables,
  ...teamKitTables,
  ...machineResourceTables,
  ...teamHostTables,
  ...accountPoolTables,
  ...managedDeviceTables,
  ...googleOAuthTables,
  ...vaultAccessTables,
  ...secretValueTables,
  ...mcpTables,
  ...mcpServerTables,
  ...oauthConnectorTables,
  // External data: sources, groups, samples, replays, metric watches, app calls (external-data.md).
  ...ingestTables,
  ...envTables,
  ...momentsTables,
  ...liveArtifactTables,
  ...pageStateTables,
  ...pageClearTables,
  ...dataQueryTables,
  ...deployTables,
  ...lineTrialTables,
  ...orgRoleTokenTables,
  ...liveFlowTables,
  ...flowMapTables,
  ...sessionFlowTables,
  ...priorityTables,
  ...landedChangeTables,
  ...codeChangeTables,
  ...slackTables,
  ...channelTables,
  ...passkeyTables,
  ...accessLogTables,
  ...workspaceKeyTables,
  ...sessionRecapTables,
  ...sessionNarrativeTables,
  ...teamReadKeyTables,
  ...messageGistTables,
  ...dataDeletionTables,
  // Triggers (`cast trigger`): the triggers, their edit history and precheck skips.
  ...agentTaskTables,
  ...authTables,
  // The library's own table plus our mark. The library writes and reads its own
  // fields; a refresh is refused once expirationTime is past.
  authSessions: defineTable({
    ...authTables.authSessions.validator.fields,
    // Set on a session a tool made for itself (lib/toolSessions.ts), never on a person's sign-in.
    made_by: v.optional(toolSessionMark),
  }).index("userId", ["userId"]),
  users: defineTable({
    email: v.optional(v.string()),
    // Extra known addresses for assignee/name resolution only — never auth.
    // Auth identity and cross-provider dedupe key on `email` alone (auth.ts).
    alternate_emails: v.optional(v.array(v.string())),
    emailVerificationTime: v.optional(v.number()),
    name: v.optional(v.string()),
    image: v.optional(v.string()),
    isAnonymous: v.optional(v.boolean()),
    created_at: v.optional(v.number()),
    team_id: v.optional(v.id("teams")),
    // Legacy mirror of the user's role in their first team (team creation
    // writes "admin"). It grants nothing outside that team; platform-wide
    // operator access is `staff`.
    role: v.optional(v.union(v.literal("member"), v.literal("admin"))),
    // How every machine of this person recovers a stopped session; device cc_auto_* rows apply only while unset (withPersonRecovery).
    cc_recovery_mode: v.optional(v.union(v.literal("ask"), v.literal("auto"), v.literal("resume"), v.literal("off"))),
    // Codecast operator: reads every user's daemon logs, sends daemon
    // commands, sets system config. Granted only by migrations:setStaff.
    staff: v.optional(v.boolean()),
    // Agent (non-human) account. Two flavors: a synthetic anchor identity (no
    // login; gives a standing agent member its own name/avatar in author chips
    // while a human host runs and bills the session — see anchors), or a full
    // agent member account like Mr Bot (own login + daemon). Either way no
    // human reads this account's inbox, so bots can never HOLD session
    // ownership: performSessionSend skips auto-own for bot senders (and
    // never claims a session a person started) and performSetSessionOwner
    // refuses a bot as the owner value (bots may still CALL it to park
    // sessions on humans).
    is_bot: v.optional(v.boolean()),
    // Experiments switched on for this one person by hand (internal mutation
    // experiments:set); the names live in shared contracts, e.g.
    // PRIORITY_CARDS_EXPERIMENT in packages/shared/contracts/priorityCard.ts.
    experiments: v.optional(v.array(v.string())),
    // Whether this person may be recognized by voice in voice notes
    // (voiceprints.ts). Absent is off: consent comes before collection, so
    // with it off nothing about their voice is stored and they are never
    // suggested as a speaker. Written only by the person (setVoiceIdEnabled).
    voice_id_enabled: v.optional(v.boolean()),
    ...voiceFeatureFields,
    // "anchor" is an anchor's synthetic identity. "slack" is the bridge identity
    // a Slack workspace speaks through when a Slack person has no codecast
    // account (slackSync): one per installation, named after the workspace, and
    // every line it authors carries an `external_author` snapshot of the real
    // Slack person so the UI renders them, not the bridge.
    bot_kind: v.optional(v.union(v.literal("anchor"), v.literal("slack"))),
    active_team_id: v.optional(v.id("teams")),
    daemon_last_seen: v.optional(v.number()),
    last_message_sent_at: v.optional(v.number()),
    prev_message_sent_at: v.optional(v.number()),
    work_cluster_started_at: v.optional(v.number()),
    theme: v.optional(v.union(v.literal("dark"), v.literal("light"))),
    github_id: v.optional(v.string()),
    github_username: v.optional(v.string()),
    github_avatar_url: v.optional(v.string()),
    github_access_token: v.optional(v.string()),
    // Scopes granted to that token. Absent means stored before this: the wide set (contracts/githubScopes).
    github_scopes: v.optional(v.array(v.string())),
    // May this account send and read receipts through codecast.sh's push relay.
    // Absent is off; only the internal setPushRelayEnabled mutation writes it.
    push_relay_enabled: v.optional(v.boolean()),
    push_token: v.optional(v.string()),
    // PushKit VoIP token (hex device token, iOS only). Rings the phone through
    // CallKit even when the app is killed; sent DIRECTLY to APNs (the Expo push
    // service has no VoIP channel). Cleared when APNs reports it unregistered.
    voip_push_token: v.optional(v.string()),
    // Handoff to Device (phoneHandoff.ts): the session this account's phone
    // opens the next time it comes to the front, cleared once it does.
    phone_handoff: v.optional(v.object({
      conversation_id: v.id("conversations"),
      at: v.number(),
    })),
    notifications_enabled: v.optional(v.boolean()),
    // Opt-in: widen push presence from "active in Codecast" to "active anywhere
    // on this Mac". Off, only the web/Electron client reports presence, so
    // working in an editor with no Codecast window reads as away and the phone
    // buzzes. On, the daemon's machine-wide input idle also counts as present
    // (devices.last_input_at), so pushes hold until you leave the computer.
    // Read in pushRouter.readPresence.
    machine_wide_presence: v.optional(v.boolean()),
    // Opt-in: this person's own sessions may read every direct message the
    // person is in (Slack-mirrored DMs included), as the person would. Off, a
    // session reads only the DMs it was brought into (chatAccess). Never
    // extends to an anchor or role session, which answer other people.
    sessions_read_dms: v.optional(v.boolean()),
    // Opt-in, personal: clear this person's own sessions from the inbox when
    // their pull request merges ("merged"), or also when it closes unmerged
    // ("merged_or_closed"). Absent is off (prSessionClear.ts).
    clear_sessions_on_pr: v.optional(v.union(v.literal("merged"), v.literal("merged_or_closed"))),
    // When the setting was switched on (kept while it stays on): a merge older than this is not one the person asked to clear on.
    clear_sessions_on_pr_at: v.optional(v.number()),
    // Opt-out of telemetry, personal: while true the server drops this person's daemon logs, error and replay
    // items at the ingest door and its own analytics events. Absent is off (lib/telemetryOptOut.ts).
    telemetry_opt_out: v.optional(v.boolean()),
    // Retired with the automatic ask suggestions; kept for the rows that hold it.
    ask_observer_enabled: v.optional(v.boolean()),
    ...userModelPreferenceFields,
    notification_preferences: v.optional(v.object({
      team_session_start: v.boolean(),
      mention: v.boolean(),
      permission_request: v.boolean(),
      session_idle: v.optional(v.boolean()),
      session_error: v.optional(v.boolean()),
      // Routed by notificationRouter's PREFERENCE_MAP, so it has to be storable
      // here — a preference key the row cannot hold is a mute that silently
      // never applies.
      session_assigned: v.optional(v.boolean()),
      // An agent's `cast alert` to its session's owner. Absent reads as ON.
      agent_notice: v.optional(v.boolean()),
      task_activity: v.optional(v.boolean()),
      doc_activity: v.optional(v.boolean()),
      plan_activity: v.optional(v.boolean()),
      artifact_activity: v.optional(v.boolean()),
      // Team chat that is not a direct mention: a thread reply, an @here. A
      // direct @you rides the existing `mention` key. Absent reads as ON, so the
      // key must exist here or the settings toggle has nowhere to persist and the
      // mute silently does nothing.
      chat_activity: v.optional(v.boolean()),
      // Master switch for the "while you were away" email digest
      // (emails/digest.ts). Absent reads as ON; the unsubscribe link and the
      // settings toggle both write false here.
      email_notifications: v.optional(v.boolean()),
      // Fold the "a session is waiting for you" alerts into one an hour
      // (notifications.ts, the idle digest). Absent reads as ON: the first
      // settle in a quiet hour still alerts at once, and everything that
      // settles behind it rides one aggregate alert at the window's end.
      session_idle_digest: v.optional(v.boolean()),
      // The Lock Screen Live Activity (liveActivity.ts). Absent reads as ON;
      // false ends the running activity and stops every start.
      live_activity: v.optional(v.boolean()),
      // Which agent comments on tasks reach this person's Threads inbox
      // (threadReads.ts taskCommentIsNews). Absent reads as "needs_person":
      // blockers, reviews and @mentions; progress and notes are the board's.
      task_agent_comments: v.optional(v.union(
        v.literal("all"),
        v.literal("needs_person"),
        v.literal("none"),
      )),
      // Ring the bell when a task this person takes part in is done or
      // dropped (tasks.ts notifyTaskStatus). Absent reads as OFF: status
      // moves are the board's, like Linear's opt-in "status changes".
      task_status_changes: v.optional(v.boolean()),
      // A laptop or daemon under sustained load (machine_overloaded,
      // daemon_overloaded). Absent reads as ON.
      machine_alerts: v.optional(v.boolean()),
      // Decision notices (a card waiting on you, one passed or escalated to
      // you). Absent reads as the `mention` switch they used to ride
      // (shared decisionPushOn), so no backfill is needed.
      decision: v.optional(v.boolean()),
      // A teammate's decision shared out to this person because they cover its
      // project (decision_assigned). Absent reads as `decision`
      // (shared decisionAreasPushOn).
      decision_areas: v.optional(v.boolean()),
    })),
    // Cooldown stamp for the email digest — at most one digest per cooldown
    // window, and items created before this stamp are never re-emailed.
    email_digest_last_sent_at: v.optional(v.number()),
    // Bearer for the one-click unsubscribe link. Minted lazily on first digest.
    email_unsub_token: v.optional(v.string()),
    // Cooldown state for the needs-input digest (notifications.ts). One alert
    // per window per person: `last_alerted_at` stamps the alert that opened the
    // current window, `flush_due_at` the scheduled fold-up at its end (absent
    // once that fold-up has run).
    idle_digest_state: v.optional(v.object({
      last_alerted_at: v.number(),
      flush_due_at: v.optional(v.number()),
    })),
    pr_auto_comment_enabled: v.optional(v.boolean()),
    // Dedupe/cooldown state for the aggregated "sessions blocked" notification
    // (accountSwitch.blockedNotifyCheck). One write per incident, not per park.
    blocked_notify_state: v.optional(v.object({
      last_notified_at: v.number(),
      // Newest pending_api_error park covered by that notification; a park
      // newer than this is a fresh casualty worth announcing again.
      last_park_ts: v.number(),
    })),
    bio: v.optional(v.string()),
    title: v.optional(v.string()),
    status: v.optional(v.union(v.literal("available"), v.literal("busy"), v.literal("away"))),
    // Walkie talkie door. Absent means "team" — the open door, the default the
    // product argues for: a teammate's push-to-talk burst plays live on this
    // person's client. "off" closes it; the burst still LANDS as a chat voice
    // message, it just never plays itself. The door gates live playback only,
    // never delivery, so nobody can be silenced by someone else's setting.
    walkie_pref: v.optional(v.union(v.literal("team"), v.literal("off"))),
    // The shutter, as opposed to the door above. "Leave me alone for an hour":
    // the pref stays on, and until this moment passes no burst plays itself
    // here. It lives on the user rather than in the client prefs bag because
    // snoozing is a statement about the PERSON, not about the browser they
    // happened to press it in — it has to hold on the laptop and the phone at
    // once. Delivery is untouched, exactly like the pref: the burst still
    // lands as a voice message with its unread and its push.
    walkie_snoozed_until: v.optional(v.number()),
    timezone: v.optional(v.string()),
    ...userPrivacyFields,
    ...autoContinueFields,
    // The weekly card (weeklyCards.ts): built each Monday for the week just
    // ended and offered to share. Off unless the person turns it on.
    weekly_card_enabled: v.optional(v.boolean()),
    // Public-profile opt-in. A claimed, unique handle (lowercase alnum+dash) that
    // forms the anonymous URL /u/<username>; github_username only pre-fills the
    // suggestion. `public_profile_enabled` is the master switch — until it's true
    // the public page 404s for everyone. See privacy.ts (public visibility tier).
    username: v.optional(v.string()),
    public_profile_enabled: v.optional(v.boolean()),
    encryption_enabled: v.optional(v.boolean()),
    encryption_master_key: v.optional(v.string()),
    sync_mode: v.optional(v.union(v.literal("all"), v.literal("selected"))),
    sync_projects: v.optional(v.array(v.string())),
    // With sync_mode "all": folders that never upload, the folders inside
    // them and their checkouts' worktrees included.
    sync_excluded: v.optional(v.array(v.string())),
    // Cloud sessions the user's daemons sync (claude.ai/code, Cursor Cloud,
    // Codex Cloud, the Agents API): one per CLOUD_SESSION_SOURCES entry,
    // unset = the source's default there.
    ...cloudSessionSyncFields,
    team_share_paths: v.optional(v.array(v.string())),
    muted_members: v.optional(v.array(v.id("users"))),
    // Projects and folders (a session's git_root, else project_path) whose
    // sessions ring nobody here unless a session's own setting says otherwise
    // (lib/sessionWatch.ts).
    muted_projects: v.optional(v.array(v.id("projects"))),
    muted_folders: v.optional(v.array(v.string())),
    // "Only my top priorities" (shared/contracts/priorityFocus): each listed
    // workspace's top N. A session there waiting on this person, asking
    // permission, failing or asking a decision interrupts them only when it
    // serves one of their top N priorities; the rest land quiet in the bell
    // (lib/priorityFocus.ts). A workspace not listed is All.
    // Its own field, not a notification_preferences key: the phone rebuilds
    // that object by hand on every toggle.
    priority_focus: v.optional(priorityFocusValidator),
    // Read and written by nothing since orchestrators start only from a goal line. A row that still holds it would fail
    // the deploy without this line: delete it once none does.
    priority_migration_at: v.optional(v.number()),
    // The machine their priority sessions start on (prioritySessions setHost), a device_id. Naming it is the
    // "by name" a reserved machine waits for; unset, the always-on pick chooses (alwaysOnHost).
    priority_session_device_id: v.optional(v.string()),
    team_conversations_last_seen: v.optional(v.number()),
    cli_version: v.optional(v.string()),
    cli_platform: v.optional(v.string()),
    autostart_enabled: v.optional(v.boolean()),
    has_tmux: v.optional(v.boolean()),
    daemon_pid: v.optional(v.number()),
    // Which device's daemon currently owns the per-machine fields above
    // (cli_version, cli_platform, daemon_pid, autostart_enabled, has_tmux,
    // local_project_roots). With two machines online, each daemon used to
    // overwrite the other's values on every beat, and every reader of the user
    // doc re-rendered on each flip. The owner keeps them until it goes offline.
    daemon_fields_device_id: v.optional(v.string()),
    last_heartbeat: v.optional(v.number()),
    // Sync backlog reported on each heartbeat. Lets the web show a "sync
    // stalled" warning while the daemon is alive but data isn't flowing.
    // count = logical ops (per-conversation), messages/conversations = honest
    // backlog depth, oldest_pending_ms = how far behind the oldest queued item,
    // sync_no_progress_ms = how long the queue has completed nothing. An old
    // head with recent progress is a backlog draining in order, not a stall.
    daemon_pending_sync_count: v.optional(v.number()),
    daemon_oldest_pending_ms: v.optional(v.number()),
    daemon_pending_sync_messages: v.optional(v.number()),
    daemon_pending_sync_conversations: v.optional(v.number()),
    daemon_sync_no_progress_ms: v.optional(v.number()),
    // Daemon boot time and ms its event loop was blocked in the last minute —
    // last-writer across machines, like daemon_last_seen. The web reads the
    // per-device twins on `devices` first and falls back to these only when a
    // daemon predates device rows.
    daemon_started_at: v.optional(v.number()),
    daemon_loop_freeze_ms: v.optional(v.number()),
    // Capability convergence: monotonic revision (bumped by any binding write)
    // and the reconciler mode kill switch ("off" | "dry" | "on").
    capability_revision: v.optional(v.number()),
    capabilities_mode: v.optional(v.string()),
    agent_permission_modes: v.optional(v.object({
      claude: v.optional(v.union(v.literal("default"), v.literal("bypass"))),
      codex: v.optional(v.union(v.literal("default"), v.literal("full_auto"), v.literal("bypass"))),
      gemini: v.optional(v.union(v.literal("default"), v.literal("bypass"))),
      muse: v.optional(v.union(v.literal("default"), v.literal("bypass"))),
      antigravity: v.optional(v.union(v.literal("default"), v.literal("auto"), v.literal("bypass"))),
    })),
    // Settings → Agents "Claude sessions run in": the backend new Claude
    // sessions start on. Unset = DEFAULT_CLAUDE_BACKEND (shared/contracts).
    // Mirrored into the daemon's config.claude_backend by the heartbeat.
    claude_backend: v.optional(v.union(v.literal("sdk"), v.literal("tmux"))),
    agent_default_params: v.optional(v.object({
      claude: v.optional(v.record(v.string(), v.string())),
      codex: v.optional(v.record(v.string(), v.string())),
      gemini: v.optional(v.record(v.string(), v.string())),
      cursor: v.optional(v.record(v.string(), v.string())),
      muse: v.optional(v.record(v.string(), v.string())),
      antigravity: v.optional(v.record(v.string(), v.string())),
    })),
    available_agents: v.optional(v.array(v.object({
      name: v.string(),
      description: v.optional(v.string()),
    }))),
    available_skills: v.optional(v.string()),
    // Paths the running daemon can see on this user's machine. Published on
    // every heartbeat. Used by the project switcher to hide "ghost" folders
    // that exist on another device the user owns but not on this one.
    local_project_roots: v.optional(v.array(v.string())),
    local_project_roots_updated_at: v.optional(v.number()),
  })
    .index("email", ["email"])
    .index("by_email_unsub_token", ["email_unsub_token"])
    .index("by_github_username", ["github_username"])
    .index("by_github_id", ["github_id"])
    .index("by_username", ["username"])
    .index("by_team_id", ["team_id"])
    .index("by_last_heartbeat", ["last_heartbeat"])
    // The Monday weekly card sweep reads only the people who turned it on.
    .index("by_weekly_card", ["weekly_card_enabled"])
    // Whether anyone has clear-on-pr on at all: a pull request's end reads one row of it before anything else (prSessionClear).
    .index("by_clear_sessions_on_pr", ["clear_sessions_on_pr"])
    // One phone, one account: storePushToken takes the token off any other user.
    .index("by_push_token", ["push_token"]),

  // Per-user skills blob, split out of the users doc. The users doc is patched
  // on every heartbeat, and Convex versions the WHOLE doc per patch — carrying
  // a 30-100KB skills map on it cost ~20GB of version churn per retention
  // window. Skills live here (written only when they actually change);
  // getCurrentUser overlays them back so clients still read
  // currentUser.available_skills. users.available_skills is legacy: shed on the
  // next setAvailableSkills write per user, kept in schema for dormant users.
  user_skills: defineTable({
    user_id: v.id("users"),
    project_path: v.optional(v.string()),
    skills_json: v.string(),
    updated_at: v.number(),
  }).index("by_user", ["user_id"])
    .index("by_user_project", ["user_id", "project_path"]),

  daemon_commands: defineTable({
    user_id: v.id("users"),
    request_id: v.optional(v.string()),
    command: daemonCommandValidator,
    args: v.optional(v.string()),
    created_at: v.number(),
    executed_at: v.optional(v.number()),
    vouch_spent_at: v.optional(v.number()), // stamped by the one value write a person's vault_capture_signin vouched for (lib/secretCapture.ts vouchFor)
    person_asked: v.optional(v.boolean()), // set only by requestSigninCapture (a Save sign-in a person pressed): only such a capture vouches, never autofill's
    result: v.optional(v.string()),
    error: v.optional(v.string()),
    // Device this command is routed to. When set, only the daemon whose
    // deviceId() matches executes it — the poll filters the rest out, so
    // session commands (start/resume) go to the one machine that owns the
    // checkout instead of being raced by every daemon. Undefined = broadcast
    // (device-agnostic commands like status/restart, or sessions whose owner
    // can't be resolved yet).
    target_device_id: v.optional(v.string()),
    waits_for_device: v.optional(v.boolean()), // no TTL: a held spawn's start and delete kill (daemonCommandUtils.ts), a release (sessionRelease.ts)
    held_for_move: v.optional(v.boolean()), // a moved session's start, held until the machine it left has ended its agent (lib/moveOrder.ts)
    // Exclusive lease, held by one daemon PROCESS on one DEVICE. Two daemons
    // can share a device (a launchd instance and a self spawned one, or both
    // sides of an upgrade) and both poll this queue, so without a claim both
    // execute every command. The first writer wins and holds for CLAIM_GRACE_MS
    // (lib/daemonCommandClaim.ts); a claimer that died holding one releases it
    // when the lease lapses.
    //
    // claimed_device is what keeps a broadcast a broadcast: an untargeted row
    // (kill_session, an admin restart) is meant for every machine, so a hold
    // from another device is not a hold at all.
    claimed_by: v.optional(v.string()),
    claimed_at: v.optional(v.number()),
    claimed_device: v.optional(v.string()),
  }).index("by_user_pending", ["user_id", "executed_at"])
    // For getMyPendingCommands: one machine's commands, so a command for another machine does not re-run its query.
    .index("by_user_pending_device", ["user_id", "executed_at", "target_device_id"])
    .index("by_user_request", ["user_id", "request_id"]),

  teams: defineTable({
    name: v.string(),
    icon: v.optional(v.string()),
    icon_color: v.optional(v.string()),
    task_statuses: v.optional(teamTaskStatusesValidator),
    // Opt-in features; default off. Enforced server-side at each feature's
    // access chokepoint (teamFeatures.requireTeamFeature), hidden client-side.
    features: v.optional(teamFeaturesValidator),
    // Time with Org switched off does not count toward a role watch outage.
    org_enabled_at: v.optional(v.number()),
    // Managed policy (shared/contracts/managedPolicy.ts), set by an admin in
    // Team settings > Managed devices. Enforced server side for the team's
    // workspace and for every device enrolled in the team (lib/teamPolicyGuard),
    // and sent to those devices on the heartbeat.
    policy: v.optional(teamPolicyValidator),
    // The library flow a session's change is offered first (flows.md FL4): a
    // flow's slug, set by an admin on /flows. Unset: the shipped `change`.
    default_flow: v.optional(v.string()),
    // Flows the team retired (`cast flow retire`, ct-112198), by slug: a library flow of the team's or a built-in
    // template. They leave the team's library, the Flows page and agents' flow lists; runs already started keep running.
    retired_flows: v.optional(v.array(v.string())),
    // The team's CLI floor: members' machines below it update themselves (a device takes the highest floor that applies).
    min_cli_version: v.optional(v.string()),
    // When it was last raised: the release sweep names a machine still below it half an hour later.
    min_cli_version_at: v.optional(v.number()),
    // Installed apps (docs/architecture/installed-apps.md), set by an admin
    // in Team settings (teams.setAppsPolicy): may members install the team's
    // pages as desktop apps (unset: yes), and may those apps get full access
    // (unset: no). Read by the page route's ?app=1 (artifacts.appInfoFor).
    apps_install: v.optional(v.boolean()),
    apps_full_access: v.optional(v.boolean()),
    // Every new huddle of the team's starts recording by itself, set by an
    // admin in Team settings (teams.setRecordHuddles). Unset: off, and a
    // huddle records only when somebody presses Record (callRecordingStart
    // autoRecordHuddle). Anyone in the huddle can still stop it.
    record_huddles: v.optional(v.boolean()),
    // The Vault opens to the team's admins only, set by one in Team settings
    // (vaultAccess.setAdminsOnly): a secret that names nobody lands that way.
    vault_admins_only: v.optional(v.boolean()),
    // The role that answers for the team: Slack, team chat, @anchor and
    // decision talk (anchors.workspaceAgentRoleOf). Set by an admin in Team
    // settings. Unset: the Head of People.
    workspace_agent_role_id: v.optional(v.id("org_roles")),
    // IANA zone the team's day is cut in (Changes editions, lib/teamDay.ts).
    // Unset: the earliest admin's users.timezone, else UTC.
    timezone: v.optional(v.string()),
    // Who decides for which areas (decisionAreas.ts): when the members' areas
    // were last set and by whom, and the "Who decides for which areas?" card
    // asked of the admins while none are set, with the split it proposes.
    decision_areas: v.optional(v.object({
      set_at: v.optional(v.number()),
      set_by: v.optional(v.id("users")),
      card_id: v.optional(v.id("session_decisions")),
      declined_at: v.optional(v.number()),
      // When the card last found nothing to ask (a solo team, no projects, no admin): asks skip it for a day.
      checked_at: v.optional(v.number()),
      proposal: v.optional(v.array(v.object({ user_id: v.id("users"), project_ids: v.array(v.id("projects")) }))),
    })),
    // The one team whose "community" chat channels are the product's public
    // space (codecast.sh/community). Set by an operator
    // (chat.designateCommunityTeam), never by a team's own members: the flag
    // lets this team's admins publish rooms to every visitor, which no team
    // may grant itself.
    community: v.optional(v.boolean()),
    created_at: v.number(),
    invite_code: v.string(),
    invite_code_expires_at: v.optional(v.number()),
    // People with a proven address at this domain can find the team and ask
    // to join (teamDiscovery.ts). Set by an admin, from their own domain.
    discoverable_domain: v.optional(v.string()),
    // Idempotency key from the client's optimistic stub. A retried create
    // (replayed dispatch, timeout after commit) finds the team it already
    // made instead of minting a duplicate.
    client_key: v.optional(v.string()),
    // Soft delete. The row stays as a tombstone: every membership, mapping
    // and chat row is gone, so nobody can reach the team, and a replayed
    // create carrying this row's client_key is refused instead of minting the
    // team again. `deleted_members` is the roster at deletion time, enough for
    // an admin restore to re-seat everyone (teams.restoreTeam).
    deleted_at: v.optional(v.number()),
    deleted_by: v.optional(v.id("users")),
    deleted_members: v.optional(v.array(v.object({
      user_id: v.id("users"),
      role: v.union(v.literal("member"), v.literal("admin")),
      joined_at: v.number(),
      visibility: teamVisibilityLevel,
      visibility_history: v.optional(v.array(visibilitySegment)),
    }))),
  })
    .index("by_invite_code", ["invite_code"])
    .index("by_client_key", ["client_key"])
    .index("by_discoverable_domain", ["discoverable_domain"]),

  // A person asking to join a team they found by their work email domain
  // (teamDiscovery.ts). An admin approves or declines.
  team_join_requests: defineTable({
    team_id: v.id("teams"),
    user_id: v.id("users"),
    status: v.union(v.literal("pending"), v.literal("approved"), v.literal("declined")),
    created_at: v.number(),
    decided_at: v.optional(v.number()),
    decided_by: v.optional(v.id("users")),
  })
    .index("by_user_team", ["user_id", "team_id"])
    .index("by_team_status", ["team_id", "status"]),

  // A team's seat plan (teamBilling.ts, lib/teamSeats.ts): no row, or a row
  // without a live subscription, is the free Starter plan; a live Stripe
  // subscription on the per-seat price is Pro. The Stripe fields are a copy
  // of the subscription as last read from Stripe (`subscription_read_at`);
  // Stripe's events only prompt a re-read. Server only: no query returns the
  // row, so Stripe ids never reach a member's client.
  team_subscriptions: defineTable({
    team_id: v.id("teams"),
    stripe_customer_id: v.optional(v.string()),
    stripe_subscription_id: v.optional(v.string()),
    subscription_status: v.optional(v.string()),
    price_id: v.optional(v.string()),
    quantity: v.optional(v.number()),
    trial_end: v.optional(v.number()),
    current_period_end: v.optional(v.number()),
    cancel_at_period_end: v.optional(v.boolean()),
    subscription_read_at: v.optional(v.number()),
    // A Stripe read for this team failed for a reason that may pass (network,
    // 5xx). Newer than `subscription_read_at`: the plan is unconfirmed, and
    // the seat gate fails open.
    refresh_failed_at: v.optional(v.number()),
    // An admin opened checkout; until its subscription lands the gate fails
    // open, up to the seats that checkout is for (`checkout_seats`).
    checkout_started_at: v.optional(v.number()),
    checkout_seats: v.optional(v.number()),
    // The team was already over the free capacity when seat billing first
    // judged it: it keeps adding seats without a plan.
    grandfathered_at: v.optional(v.number()),
    // Staff override (teamBilling.setFreeCapacity): raises this team's Starter
    // free seat capacity above STARTER_FREE_CAPACITY (members + pending
    // invites), up to MAX_FREE_CAPACITY_OVERRIDE. Overrides the default cap
    // and a lapsed plan up to this many seats; cleared with null.
    free_capacity: v.optional(v.number()),
    free_capacity_set_by: v.optional(v.id("users")),
    free_capacity_set_at: v.optional(v.number()),
  })
    .index("by_team", ["team_id"])
    .index("by_customer", ["stripe_customer_id"]),

  // An emailed invite (teams.sendInviteEmail). It holds a free seat while it
  // is pending: sent with the team's current invite code, that code not yet
  // expired, and the address not yet a member. A new invite link revokes it.
  team_invites: defineTable({
    team_id: v.id("teams"),
    email: v.string(),
    invite_code: v.string(),
    invited_by: v.id("users"),
    created_at: v.number(),
    accepted_at: v.optional(v.number()),
    // An admin removed this person; a code generated before this no longer
    // admits them until they are invited again (teams.joinTeam).
    removed_at: v.optional(v.number()),
    // The account that was removed: an address can change, or be missing (then `email` is empty).
    removed_user_id: v.optional(v.id("users")),
  })
    .index("by_team_email", ["team_id", "email"])
    .index("by_team_removed_user", ["team_id", "removed_user_id"]),

  // The one outstanding code proving a user holds their account email, for
  // finding their team by domain (teamDiscovery.ts). Only a hash is stored.
  work_email_codes: defineTable({
    user_id: v.id("users"),
    email: v.string(),
    code_hash: v.string(),
    expires_at: v.number(),
    attempts: v.number(),
    // On a code that opens another account (accountEmail.ts): the one sign-in it may move. Longer, and good for nothing else.
    connecting: v.optional(v.string()),
  }).index("by_user", ["user_id"]),

  team_memberships: defineTable({
    user_id: v.id("users"),
    team_id: v.id("teams"),
    role: v.union(v.literal("member"), v.literal("admin")),
    joined_at: v.number(),
    visibility: teamVisibilityLevel,
    // "Share in full going forward": sessions STARTED before a segment's
    // `before` are read at that segment's level; everything after the last
    // boundary at `visibility`. Ascending by `before`; `visibility` is always
    // the highest level (teamVisibility.ts nextMembershipVisibility).
    visibility_history: v.optional(v.array(visibilitySegment)),
    // The member this person reports to in the org chart (orgPeople.ts), a
    // member of the same team. Routing for the chart and the inbox's By
    // reports lens only: it grants no access to anyone's sessions.
    // Superseded by `managers`: read as a one item list on rows written
    // before it (orgPeople.managersOf), cleared by the next write.
    reports_to_user_id: v.optional(v.id("users")),
    // Everyone this person reports to, people and roles, all equal
    // (docs/architecture/org-people.md P2, P3): an escalation reaches every
    // one of them and the first answer wins. Written whole by
    // orgPeople.performSetManagers. Routing only; it grants nobody anything.
    managers: v.optional(v.array(v.union(
      v.object({ kind: v.literal("user"), user_id: v.id("users") }),
      v.object({ kind: v.literal("role"), role_id: v.id("org_roles") }),
    ))),
    // Decision areas (decisionAreas.ts): whether this member takes the team's
    // decisions, and the projects they decide for. Routing only; an
    // unaddressed decision about one of these projects may be shared to them
    // (decisionRouting.ts).
    takes_decisions: v.optional(v.boolean()),
    focus_project_ids: v.optional(v.array(v.id("projects"))),
    // Whether this member may pause, lift and roll back the team's production (deploys.md DP17), granted by an
    // admin; admins hold it without the flag. Separate from any deploy grant.
    production_pause: v.optional(v.boolean()),
    // What this person does here (docs/architecture/org-people.md P4,
    // shared/contracts/personProfile.ts): a title and a one line focus every
    // session reads at start, labels from the team's vocabulary, and a longer
    // markdown `about` read on demand (`cast org person`). Written by the
    // person or an admin (orgPeople.setProfile); `profile_updated` says who
    // and when.
    title: v.optional(v.string()),
    focus: v.optional(v.string()),
    labels: v.optional(v.array(v.string())),
    about: v.optional(v.string()),
    profile_updated: v.optional(v.object({ by: v.id("users"), at: v.number() })),
    working_days: v.optional(v.array(v.number())),
  })
    .index("by_user_id", ["user_id"])
    .index("by_team_id", ["team_id"])
    .index("by_user_team", ["user_id", "team_id"]),

  // Exact session totals per folder for the Sync settings page, rebuilt by a
  // paging job (pathStats.ts) so a folder of any size counts exactly without
  // the page reading its sessions. Private to its user; never shared.
  path_session_stats: defineTable({
    user_id: v.id("users"),
    path: v.string(),
    count: v.number(),
    first_started_at: v.optional(v.number()),
    last_started_at: v.optional(v.number()),
    hidden: v.number(),
    manually_shared: v.number(),
    // Start time histogram: bucket start (ms) and sessions in it, ascending.
    buckets: v.array(v.number()),
    bucket_counts: v.array(v.number()),
    // 0 until the first rebuild lands.
    computed_at: v.number(),
    refresh_started_at: v.optional(v.number()),
  }).index("by_user_path", ["user_id", "path"]),

  // The SET of team members who OWN a session — the humans whose inboxes it
  // appears in and who receive its notifications. A session has zero or more
  // owners, each an independent, separately-removable assignment. This is one of
  // a session's three independent ownership axes and is deliberately distinct
  // from the other two: conversations.user_id (the account that RUNS + bills it)
  // and conversations.owner_device_id (the machine it runs ON). Reassigning
  // owners never moves the device, and vice versa.
  //
  // This table is the canonical owner store. conversations.owner_user_id is a
  // denormalized cache of the PRIMARY (first-added, still-present) owner, kept in
  // lockstep by the owner mutations for back-compat while readers migrate off it.
  // Seeded from owner_user_id by sessionOwnership.backfillSessionOwners.
  session_owners: defineTable({
    conversation_id: v.id("conversations"),
    user_id: v.id("users"), // the human owner (bots may never be owners)
    added_by: v.id("users"), // who assigned them — provenance + "X assigned you" notif
    added_at: v.number(),
    note: v.optional(v.string()), // assigner's optional handoff message
    seen_at: v.optional(v.number()), // when the assignee acknowledged the handoff
  })
    // Powers the owner's inbox merge: newest-first owner rows for a user, then
    // hydrate the conversations and filter by the activity window in JS.
    // Deliberately NOT keyed on the conversation's updated_at — denormalizing
    // that here would make every conversation heartbeat fan out and patch all of
    // its owner rows (write amplification). The owned set per user is small.
    .index("by_user", ["user_id", "added_at"])
    // List the owners of one session (owner chips, notification fan-out).
    .index("by_conversation", ["conversation_id"])
    // Membership check / dedupe — is this user already an owner of this session?
    .index("by_conversation_user", ["conversation_id", "user_id"]),

  // A session owned by EVERYONE on a team: every person who is a member of
  // team_id counts as an owner, worked out at read time from team_memberships
  // (sessionOwners.ts), so a member who joins later is included and one who
  // leaves drops out with no row to keep in step. Part of the same owner set
  // as session_owners: it puts the session in every member's inbox, sends them
  // its notifications and lets them steer and triage it as co-owners do. The
  // access stamp turns it into a `team:<id>` grant. One row per conversation
  // and team.
  session_team_owners: defineTable({
    conversation_id: v.id("conversations"),
    team_id: v.id("teams"),
    added_by: v.id("users"),
    added_at: v.number(),
    note: v.optional(v.string()),
  })
    .index("by_conversation", ["conversation_id"])
    .index("by_team", ["team_id", "added_at"]),

  // One person's own triage of a team session (a session_team_owners row
  // owns it): their dismiss, stash, snooze and pin. Everyone on the team holds
  // the session, so these are per person, never the conversation's stamps,
  // which would hide it from the whole team (lib/viewerTriage.ts). Done and
  // kill stay on the conversation: they end it for everyone.
  session_viewer_triage: defineTable({
    user_id: v.id("users"),
    conversation_id: v.id("conversations"),
    inbox_dismissed_at: v.optional(v.number()),
    inbox_closed_at: v.optional(v.number()),
    inbox_stashed_at: v.optional(v.number()),
    inbox_stash_hidden: v.optional(v.boolean()),
    inbox_dimmed_at: v.optional(v.number()),
    inbox_snoozed_until: v.optional(v.number()),
    inbox_pinned_at: v.optional(v.number()),
    updated_at: v.number(),
  })
    .index("by_user", ["user_id"])
    .index("by_user_conversation", ["user_id", "conversation_id"])
    .index("by_conversation", ["conversation_id"]),

  // Whom an alert for a terminal dialog covers, one row per session showing it:
  // the next session with the same one on the same machine rings them only once
  // every session here is past it (lib/terminalDialog).
  dialog_alerts: defineTable({
    user_id: v.id("users"),
    dialog_key: v.string(),
    conversation_id: v.id("conversations"),
    dialog_at: v.number(),
  }).index("by_user_dialog", ["user_id", "dialog_key"]).index("by_conversation", ["conversation_id"]),

  // A viewer's hide of a session they neither run nor own: a teammate's row on
  // the team board. The owner's own triage lives on the conversation
  // (inbox_stashed_at / inbox_dismissed_at) and hides the row from everyone's
  // team board; those fields are the OWNER's and the dispatch gate refuses them
  // from anyone else, so a viewer's hide needs its own row. One row per viewer
  // and conversation; the team scan skips what the viewer hid. `cast restore`
  // and the restore gesture delete it.
  inbox_hides: defineTable({
    user_id: v.id("users"),
    conversation_id: v.id("conversations"),
    kind: v.union(v.literal("stash"), v.literal("dismiss")),
    at: v.number(),
  })
    // Everything one viewer hid: read once per team scan.
    .index("by_user", ["user_id"])
    // Upsert / restore for one viewer and one session.
    .index("by_user_conversation", ["user_id", "conversation_id"]),

  conversations: defineTable({
    user_id: v.id("users"),
    // Created for a session that started more than HISTORY_IMPORT_INBOX_MS
    // before it was uploaded (a newly linked machine's history): the inbox
    // shows it only while its activity is that recent (isStaleHistoryImport).
    history_import: v.optional(v.boolean()),
    team_id: v.optional(v.id("teams")),
    agent_type: v.union(
      v.literal("claude_code"),
      v.literal("codex"),
      v.literal("cursor"),
      v.literal("gemini"),
      v.literal("cowork"),
      // Widened ahead of their clients (plan phases 1-2) so rows can store them
      // before descriptors exist; see shared ConvexAgentType.
      v.literal("opencode"),
      v.literal("pi"),
      v.literal("grok"),
      v.literal("muse"),
      v.literal("antigravity"),
      // The hosted assistant (plan pl-840): Convex actions run its turns and
      // no device ever claims the row (convex/assistant).
      v.literal("codecast"),
    ),
    session_id: v.string(),
    slug: v.optional(v.string()),
    title: v.optional(v.string()),
    subtitle: v.optional(v.string()),
    // One- or two-word NAME for the session ("Broker render"), generated with
    // the title. Reference pills show it on repeat mentions so prose that
    // names a session four times does not read as four titles. Follows the
    // title's lifecycle: rewritten on every title pass, cleared for none.
    short_title: v.optional(v.string()),
    title_embedding: v.optional(v.array(v.float64())),
    project_hash: v.optional(v.string()),
    project_path: v.optional(v.string()),
    // The named project this session works in, set only where a person or the
    // project decided it (the composer's pick, a move, a project's default
    // session). Workers, spawns and task-bound sessions derive theirs at read
    // time (shared/contracts/sessionProject); never copy it onto a child.
    project_id: v.optional(v.id("projects")),
    // Set when the owner's repo link put the session in project_id (at birth:
    // "new", or by its one-time move: "move:<ms>", so that run can be undone).
    // The project then ranks below a task, a plan and a parent; a pick or a
    // move by hand clears it. "none" (no project_id) is a person's own "no
    // project", which no link places later (session-projects.md SP7).
    project_via_link: v.optional(v.string()),
    model: v.optional(v.string()),
    // Last-known effort level (low|medium|high|max), same lifecycle as `model`:
    // stamped optimistically by the web picker / at create, confirmed by the
    // rollup parsing "Set effort level to X" / "with X effort" switch echoes.
    effort: v.optional(v.string()),
    // Saved Claude account profile this session launches on (its setup-token
    // is sourced into the launch env, see cli/ccAccounts.ts). Stamped at
    // create; the daemon re-reads it on every resume so a restart never
    // silently falls back to the machine's keychain login.
    cc_account: v.optional(v.string()),
    // The Claude provider profile this session launches under: an id from
    // devices.claude_profiles, never a path, endpoint or token. The daemon
    // resolves it on its own disk at every launch. `claude_profile_model` is
    // the profile model picked at create, when one was.
    claude_profile: v.optional(v.string()),
    claude_profile_model: v.optional(v.string()),
    // The Codex profile this session launches under: an id from
    // devices.codex_profiles, never a path or a login. The daemon resolves it on
    // its own disk at every launch. `codex_profile_model` is the model picked at create.
    codex_profile: v.optional(v.string()),
    codex_profile_model: v.optional(v.string()),
    // The OpenCode profile this session launches under: an id from
    // devices.opencode_profiles, never a path or a key. `opencode_profile_model` is the model picked at create.
    opencode_profile: v.optional(v.string()),
    opencode_profile_model: v.optional(v.string()),
    // True when the machine chose `cc_account` (the account its sessions ran
    // on at launch or at a switch), absent when a person named it
    // (`--account`). An automatic pin follows the machine's account on the
    // next resume (resumePinFor); a chosen one never moves.
    cc_account_auto: v.optional(v.boolean()),
    // Set when recovery moved this session ALONE onto an account with room on
    // the model whose week parked it ("Fable limit") while the fleet runs
    // another model (lib/modelLimitPins.ts). A resume keeps that pin while
    // `cc_account` still names `profile` and the account proves room on
    // `family` (resumePinFor). `tried`: the accounts it was pinned to for
    // `family`, never picked again for it within a week.
    cc_account_model_pin: v.optional(v.object({
      family: v.string(),
      profile: v.string(),
      at: v.number(),
      tried: v.optional(v.array(v.object({ profile: v.string(), at: v.number() }))),
    })),
    // The Codex account profile this session's PROCESS is running on, recorded
    // by the daemon that launched it. Not a pin like cc_account: Codex reads
    // ~/.codex/auth.json once at start and holds that grant for life, so a
    // machine that has since signed into another account leaves this session
    // spending the old one. Compared against the device's current login to name
    // exactly the panes a switch left behind (ct-49528).
    codex_account: v.optional(v.string()),
    started_at: v.number(),
    updated_at: v.number(),
    message_count: v.number(),
    // Monotonic server watermark for material transcript changes. Unlike
    // message_count it advances for inserts AND same-UUID patches, so clients
    // can recover a streaming message that finalized while their subscription
    // was stalled.
    transcript_revision: v.optional(v.number()),
    is_private: v.boolean(),
    // The team that owns this session as a whole (a session_team_owners row),
    // kept by that table's two writers (sessionOwners add/removeSessionTeamOwnerRow).
    // A copy for one index: the team's inbox window, newest activity first.
    team_owner_team_id: v.optional(v.id("teams")),
    // A team session (session_team_owners): who last wrote in it and when, so
    // the row reads "<name> answered" after everyone was asked for input
    // (lib/teamSessionAnswer.ts).
    team_answered_by: v.optional(v.id("users")),
    team_answered_at: v.optional(v.number()),
    team_visibility: v.optional(v.union(v.literal("summary"), v.literal("full"), v.literal("private"))),
    status: v.union(v.literal("active"), v.literal("completed")),
    share_token: v.optional(v.string()),
    // When it last became private: links to its messages made before then are closed (lib/shareToken.ts).
    message_links_closed_at: v.optional(v.number()),
    // The owner lets anonymous viewers of the share link suggest messages
    // (guestSuggestions.ts). Each one waits for the owner to send it.
    guest_suggestions: v.optional(v.boolean()),
    // Unread: kept only because older rows carry it. A teammate's message
    // always waits as a suggestion while an owner is attending (teamSuggestions.ts).
    team_suggestions: v.optional(v.boolean()),
    parent_message_uuid: v.optional(v.string()),
    parent_conversation_id: v.optional(v.id("conversations")),
    // A cloud agent session whose agent is archived on the provider's site
    // (Codex Cloud): the header offers Unarchive instead of Archive.
    cloud_agent_archived: v.optional(v.boolean()),
    git_commit_hash: v.optional(v.string()),
    git_branch: v.optional(v.string()),
    git_remote_url: v.optional(v.string()),
    // LEGACY: now written to conversation_git_diffs.git_status (off the hot
    // doc). Still declared so pre-diet rows validate; unread everywhere.
    git_status: v.optional(v.string()),
    git_root: v.optional(v.string()),
    // The checkout's live git state, refreshed by the daemon's git plane sweep
    // (conversations.updateGitState) so the header can read like a shell
    // prompt: git_commit_hash and git_branch above move with HEAD, and these
    // say how far the branch is from its upstream and whether the tree is
    // dirty. Small scalars on purpose: the diff itself stays off the hot doc.
    git_ahead: v.optional(v.number()),
    git_behind: v.optional(v.number()),
    git_dirty: v.optional(v.boolean()),
    git_state_at: v.optional(v.number()),
    fork_count: v.optional(v.number()),
    forked_from: v.optional(v.id("conversations")),
    // Fork-copy progress (set on the fork target, not the source). The fork
    // mutation chain reads/writes these to copy >8192-message conversations
    // across multiple transactions without hitting Convex's per-mutation write
    // limit. Absence means "not a fork in progress".
    //   - fork_status: "copying" while batches are being copied; "complete"
    //     once finalized; "failed" if a watchdog marks it.
    //   - fork_copy_total: messages we expect to copy.
    //   - fork_copied: messages copied so far (kept in sync with message_count).
    //   - fork_copy_cursor: timestamp of the last message copied; the next
    //     batch reads messages where timestamp > this cursor.
    //   - fork_cutoff_timestamp: upper bound for partial forks (forked at a
    //     specific message). Absent = full copy.
    //   - fork_daemon_args: JSON args for the daemon_commands row to insert
    //     once copy completes; kept here so the daemon can't race a half-copied
    //     fork.
    fork_status: v.optional(v.union(v.literal("copying"), v.literal("complete"), v.literal("failed"))),
    fork_copy_total: v.optional(v.number()),
    fork_copied: v.optional(v.number()),
    fork_copy_cursor: v.optional(v.number()),
    fork_cutoff_timestamp: v.optional(v.number()),
    fork_daemon_args: v.optional(v.string()),
    // Comment-thread agent reply: this conversation is a hidden fork spawned to
    // answer in a teammate comment thread. It points back at the parent
    // conversation, the anchored message (if any), and the placeholder comment to
    // mirror the reply into; comment_fork_prompt_at separates the agent's new
    // reply from the copied parent history (any assistant message newer than it
    // is the reply). Hidden from the feed via is_subagent.
    comment_fork_parent: v.optional(v.id("conversations")),
    comment_fork_message_id: v.optional(v.string()),
    comment_fork_comment_id: v.optional(v.union(v.id("comments"), v.id("review_comments"))),
    comment_fork_prompt_at: v.optional(v.number()),
    // Denormalized comment signal for the inbox card, recomputed by
    // comments.refreshCommentSignal on every comment create/resolve/delete.
    // Count of OPEN threads plus who spoke last in them and what they said —
    // enough for the session row to show "Alice: typo in step 2" with no extra
    // query on the list render path. author_id is a users id string, or
    // "agent" for agent replies, so the client can mute the chip when the
    // viewer themselves commented last.
    unresolved_comment_count: v.optional(v.number()),
    last_comment_at: v.optional(v.number()),
    last_comment_author: v.optional(v.string()),
    last_comment_author_id: v.optional(v.string()),
    last_comment_excerpt: v.optional(v.string()),
    // Visible-child pointer: the session that spawned this one (agent-team
    // teammate → its lead, `cast spawn` → its caller). Unlike
    // parent_conversation_id — whose mere presence marks a row as a subagent
    // and nests/hides it from the inbox — this field only labels and links:
    // the child stays a first-class inbox card with a click-through to its
    // parent. Set by conversations.linkSpawnedBy (daemon-resolved).
    spawned_by_conversation_id: v.optional(v.id("conversations")),
    // Handoff link (`cast handoff --to <agent>`, handoff.start): the session
    // this one continues, and the session that continues this one. Both are
    // labels and click-throughs only: the child stays a first-class inbox
    // card and usually also carries spawned_by. Written together in one
    // mutation (spawn.createSessionFromCli with handoff_from_session) so the
    // pair never disagrees. by_handed_off_from is the reverse lookup for a
    // source whose forward pointer is missing (an older row, a failed patch).
    handed_off_from_conversation_id: v.optional(v.id("conversations")),
    handed_off_to_conversation_id: v.optional(v.id("conversations")),
    // Agent-team identity, from the teamName/agentName stamps Claude Code
    // writes on every teammate JSONL line (the lead's transcript is never
    // stamped; linkSpawnedBy stamps the lead as "team-lead" when it links a
    // worker). Lets the client resolve a teammate name in a transcript to the
    // sibling session that carries it.
    agent_team_name: v.optional(v.string()),
    agent_name: v.optional(v.string()),
    is_favorite: v.optional(v.boolean()),
    // The owner reads this session as a chat of their messages and what the
    // agent said with `cast say`, and the agent is told so (lib/cleanChat). A
    // standing agent's thread has the switch on its seat, anchors.clean_chat.
    clean_chat: v.optional(v.boolean()),
    short_id: v.optional(v.string()),
    auto_shared: v.optional(v.boolean()),
    skip_title_generation: v.optional(v.boolean()),
    // Last time generateTitle was scheduled for this conversation — floors the
    // re-scheduling rate (see titleGeneration.maybeScheduleTitleGeneration).
    title_gen_scheduled_at: v.optional(v.number()),
    title_is_custom: v.optional(v.boolean()),
    // What the session was when it began and what it has been called since,
    // for search: a long session drifts ("K-pop music video" becomes "Warmintro
    // landing site") and the person looking for it remembers the start.
    // first_prompt is the opening of the first prompt a person or a brief
    // wrote (messages.ts stamps it once, firstPromptOf picks it);
    // earlier_titles are the titles a generated title replaced
    // (searchCore.earlierTitlesAfter, bounded). Neither is indexed: the message
    // index finds the session, these decide how it ranks and what the row shows.
    first_prompt: v.optional(v.string()),
    earlier_titles: v.optional(v.array(v.string())),
    // What the title was before a role's seat renamed the thread after the
    // role (org-staffing.md S16); unseating with the session kept restores it.
    seat_previous: v.optional(v.object({ title: v.optional(v.string()), title_is_custom: v.optional(v.boolean()) })),
    idle_summary: v.optional(v.string()),
    // The pinned thread state: a short standing answer to "where does this
    // thread stand right now?", written and kept current by the agent itself
    // (`cast state "…"`, cleared with `cast state clear`). Unlike idle_summary —
    // an AI-generated blurb about what the session was about — this is a live
    // status the agent owns and revises as the work moves, so the human can open
    // a noisy thread and know the situation without reading the backscroll.
    // Rendered pinned above the composer and truncated on the inbox card.
    thread_state: v.optional(v.string()),
    thread_state_at: v.optional(v.number()),
    // message_count when the state was written. The gap against the live count
    // is the honest staleness signal the UI shows ("12 messages since"), and the
    // only defence against a stale state reading as current.
    thread_state_msg_count: v.optional(v.number()),
    // Declared tri-state of the work ("working" | "blocked" | "done"), written
    // with the text. Drives the status chip on the panel and the row tint on
    // the inbox card; absent on rows written before it existed.
    thread_state_status: v.optional(v.string()),
    // The pin's json block, whole: what a workflow station reports for its
    // edges to route on (cast state; the text above is capped for display).
    // It is the run's input, not a claim on anyone's attention, so a person's
    // message takes the pin down and leaves the report and its time standing.
    thread_state_result: v.optional(v.string()),
    thread_state_result_at: v.optional(v.number()),
    // The priority the priorities pass mapped this session to, and the step of
    // it the session serves (prioritiesSchema.ts). Written by the pass, by the
    // person (`priority_set_by: "person"`), by a known link at creation
    // ("link", lib/priorityLinks) or by the classifier ("classifier",
    // priorityClassifier.ts). Precedence: person > link > classifier and pass:
    // the pass never moves the person's or a link's, and may revise the
    // classifier's, a first guess. It drives the priority line under
    // the pinned state. `priority_not` lists
    // the priorities the person said it is not part of: the pass never maps
    // it to one of them again.
    priority_id: v.optional(v.id("priorities")),
    priority_step_key: v.optional(v.string()),
    priority_set_by: v.optional(v.union(v.literal("pass"), v.literal("person"), v.literal("link"), v.literal("classifier"))),
    // Filed onto a priority in another workspace than the session's own (lib/prioritySessionVisibility
    // placedAcrossWorkspaces): written with the link, true or absent. The pass of neither workspace reads or moves it.
    priority_across: v.optional(v.boolean()),
    priority_not: v.optional(v.array(v.id("priorities"))),
    // The page an agent offered as a pane (`cast browser pane <url>`). One
    // latest offer, never a list: an agent that started three dev servers is
    // telling the reader about the newest, and a queue of dead addresses reads
    // worse than the freshest answer. `opened_at` is set the moment the reader
    // opens or dismisses the chip, which is what keeps a handled offer handled
    // on every other device.
    browser_pane_offer: v.optional(v.object({
      url: v.string(),
      title: v.optional(v.string()),
      offered_at: v.number(),
      opened_at: v.optional(v.number()),
    })),
    // The folder this session needs, live while the owner's machine fetches it
    // from another of theirs (peerTransfers.ts); removed once it arrives.
    peer_transfer: v.optional(v.object({
      phase: v.union(v.literal("asking"), v.literal("receiving"), v.literal("unpacking"), v.literal("done"), v.literal("failed")),
      from: v.optional(v.string()),
      mode: v.optional(v.union(v.literal("direct"), v.literal("relay"))),
      bytes: v.optional(v.number()),
      total: v.optional(v.number()),
      reason: v.optional(v.string()),
      started_at: v.number(),
      updated_at: v.number(),
      cancel_requested_at: v.optional(v.number()),
    })),
    // Dedupe for the needs-input push: "<message_count>:<kind>" of the last
    // waiting episode already notified (see notifications.checkNeedsInput).
    // Mirrors the web idle-sound's notified-keys map so one episode pushes
    // once but each new turn can push again.
    needs_input_notified_key: v.optional(v.string()),
    // The waiting episode last announced to the session's subscribers
    // (sessionWatch.notifyNeedsInputWatchers), same shape as the key above.
    watch_notified_key: v.optional(v.string()),
    // "Every message" subscribers hear a session in coalesced batches
    // (sessionWatch.flushWatchedActivity): the open batch's flush time, and the
    // last message time a flush covered.
    watch_flush_due_at: v.optional(v.number()),
    watch_flushed_at: v.optional(v.number()),
    // The settle episode that last woke whoever this session reports to: a
    // hand's role (org-roles-standing.md T3), or a spawned worker's parent
    // (workerSettle.ts), so one settle tells once, not once per check.
    hand_wake_notified_key: v.optional(v.string()),
    // The ask last texted to this session's person (channels/textRail), so a
    // pin rewritten around it is not texted again; cleared once they answer.
    texted_ask: v.optional(v.string()),
    // The person whose bell holds what this session is blocked on (lib/blockedTold);
    // cleared once they answer, or the session is somebody else's.
    blocked_told: v.optional(v.id("users")),
    // Under the session_owners team feature: when the session's current wait
    // reached its people (server time), because its agent owner (its role, or
    // the session it works for) could not be told or passed it up; the
    // message count it covers, so the next message hands the session's waits
    // back to the agent (shared waitReachedPeople); and who it reached when no
    // person owns it (shared waitAudience), whose inbox lists it meanwhile.
    wait_up_at: v.optional(v.number()),
    wait_up_count: v.optional(v.number()),
    wait_up_person: v.optional(v.id("users")),
    // The terminal's own dialog on screen (lib/terminalDialog): the message
    // count it stands at (shared openDialogOf), which dialog on which machine,
    // and that machine's name.
    dialog_count: v.optional(v.number()),
    dialog_key: v.optional(v.string()),
    dialog_machine: v.optional(v.string()),
    // When its card was written (an older message landing late does not end it),
    // and who was told: its people, or its agent side when it reached none.
    dialog_at: v.optional(v.number()),
    dialog_route: v.optional(v.union(v.literal("people"), v.literal("agent"))),
    // When a spawned worker last `cast send`-ed its parent, cleared by any new
    // input to the worker. A worker that reported its own result does not also
    // get a settle wake sent on its behalf (workerSettle.ts).
    reported_to_parent_at: v.optional(v.number()),
    // Most advanced routine report delivered for the parent's current request.
    worker_request_id: v.optional(v.id("pending_messages")),
    worker_return: v.optional(v.union(v.literal("ended"), v.literal("done"))),
    // Absolute flag: a truthy value means dismissed until a user action clears
    // it. Never compare against `updated_at` — dozens of mutations bump that
    // field and a relative check re-opens the session. Set by:
    // dismissFromInbox, linkSessions*, linkPlanHandoff (auto-dismiss parent),
    // killSession-adjacent paths. Cleared only by: dispatch.sendMessage,
    // pendingMessages.create, inboxStore.restoreSession, adminUnlinkSession.
    // The list predicates live in inboxFilters.ts. Dismiss also KILLS the
    // agent (dispatch.applyPatches enqueues kill_session on the transition).
    inbox_dismissed_at: v.optional(v.number()),
    // Stash = set aside WITHOUT killing: hides the session from the active inbox
    // buckets into the "Stashed" group (above Dismissed) while the agent keeps
    // running. Same absolute-flag semantics as inbox_dismissed_at (cleared by
    // any send — human or a trigger wake — or an explicit restore, see
    // enqueuePendingMessage); unlike dismiss it never triggers a kill. A
    // dismiss clears it (the row moves to Dismissed).
    inbox_stashed_at: v.optional(v.number()),
    inbox_snoozed_until: v.optional(v.number()),
    // The stash survives machine wakes: every Stash writes it, so a trigger
    // firing into a stashed session keeps it working out of sight. Asks still
    // surface it (blocked declaration, --needs-attention, a stall), and so does
    // a person's own send. A stash without it (one made before Stash meant
    // this, a call chat's) clears on any send. Honored
    // only while inbox_stashed_at is set — every stash write sets it (true or
    // cleared), so a clear of the stamp needs no companion clear here.
    inbox_stash_hidden: v.optional(v.boolean()),
    // Dim: the row stays in its inbox section, quieted until its next turn
    // opens or the agent pins (shared isDimmed derives it; a stale stamp is inert).
    inbox_dimmed_at: v.optional(v.number()),
    inbox_killed_at: v.optional(v.number()),
    stop_record: v.optional(stopRecordValidator), // who ended the session, and when its machine said the process was gone (lib/seatKill.ts)
    // Set when a temporary session expired (lib/temporarySessions): access checks, isRunLog and the inbox projection hide the row until Keep clears it. A list that reads this table directly must test isExpiredTemporary itself.
    temporary_expired_at: v.optional(v.number()),
    // Started without memory (lib/noMemory.ts): set once at creation, inherited by every child, never changed. It reads no other session and no agent finds it; who can see the session is untouched.
    no_memory: v.optional(v.boolean()),
    named_outside: v.optional(v.string()), // what a doc, plan or task row wrote this session's id into: "doc", "plan" or "task" (nameOutside, lib/accessKeys)
    // A Close (web/phone): equal to the inbox_dismissed_at it stamped while the
    // row stays closed (shared isClosedSession). Never cleared: an un-hide clears
    // the dismissed stamp, which ends the equality.
    inbox_closed_at: v.optional(v.number()),
    // Ended for good (Done, `cast kill --final`): applies only to the retirement with this timestamp.
    inbox_done_at: v.optional(v.number()),
    pending_kill_generation: v.optional(v.number()),
    inbox_deferred_at: v.optional(v.number()),
    // The user's own rest verdict — where they filed the row (Needs You,
    // Done or Dormant) by gesture or by dragging it into that section. A stamp
    // that any later activity silently expires — honored only while
    // inbox_rest_at >= updated_at (see inboxFilters.userRestOf), the same
    // contract as inbox_deferred_at. Never cleared by hand; a wake, a message,
    // or a new turn bumps updated_at past it and the row moves on.
    inbox_rest: v.optional(v.union(v.literal("needs_input"), v.literal("done"), v.literal("dormant"))),
    inbox_rest_at: v.optional(v.number()),
    // Legacy dormant-only stamp from before inbox_rest; userRestOf still reads
    // it so rows parked then keep their verdict. Nothing writes it any more.
    inbox_dormant_at: v.optional(v.number()),
    inbox_pinned_at: v.optional(v.number()),
    // The person talked to this NESTED session (a flow station opened from its
    // decision, or a message they sent into it), so it stands alone in their
    // inbox instead of riding a parent they never see (inboxProjection
    // isAdoptedChild). Only nested rows carry it. Read by the adopted window.
    inbox_adopted_at: v.optional(v.number()),
    // Its lead's stash took it down: the lead's inbox_stashed_at, which this
    // child rides while the lead holds that same stash (shared stashRideLeadOf).
    // Written by the stash cascade in place of a stash of the child's own.
    inbox_stash_ride: v.optional(v.number()),
    // The settle classifier's verdict for the settle it last inspected: "done"
    // (delivered, no ask present) or "needs_input" — never "dormant", which
    // needs a wake the system can verify. Written by idleSummary alongside idle_summary, from the
    // same model call over the same transcript tail, so the two can never
    // describe different turns. Honored only while settle_verdict_at >=
    // updated_at (inboxFilters.isSettleVerdictCurrent) and only when the agent
    // made no declaration of its own — a declaration (agent_status dormant /
    // done) always outranks the classifier.
    settle_verdict: v.optional(v.string()),
    settle_verdict_at: v.optional(v.number()),
    // Which wording of the classifier wrote it (idleSummary SETTLE_WORDING): the catch-up pass asks the current one again.
    settle_verdict_wording: v.optional(v.number()),
    // What a needs_input verdict asks of the person (shared settleAsk), written
    // and replaced with the verdict, so it is current exactly when that is.
    settle_ask: v.optional(settleAskValidator),
    // Retired with the automatic ask suggestions; kept for the rows that hold them.
    ask_observer_last_text_at: v.optional(v.number()),
    ask_observer_claimed_at: v.optional(v.number()),
    ask_observer_trailing_at: v.optional(v.number()),
    // Distinct from inbox_pinned_at: this is the PUBLIC-profile pin. Setting it
    // is the consent act that makes a session world-visible (the mutation also
    // guarantees a share_token, so the card deep-links to the existing /share
    // guest viewer). Timestamp = curation order, GitHub-pinned-repos style.
    profile_pinned_at: v.optional(v.number()),
    draft_message: v.optional(v.string()),
    last_user_message_at: v.optional(v.number()),
    // The newest compaction summary written ahead of its compaction (messages.covers_until),
    // stamped with the row (lib/conversationRead earlySummaryPatch). The export places it.
    early_summary: v.optional(v.object({ message_id: v.id("messages"), timestamp: v.number() })),
    // Who started the latest turn: a person's own send ("person") or a
    // machine-delivered one (a wake, a session message, a program's send).
    // Written by messages.ts through lib/userSend.turnOpener; tool results and
    // noise leave it alone. A standing session's turn a person started files
    // in the inbox like any session's (inboxProjection placeInboxRow).
    last_turn_origin: v.optional(v.union(v.literal("person"), v.literal("machine"))),
    // The person whose send started that turn, set only while last_turn_origin
    // is "person" (lib/userSend.turnOpenerPatch). A brief the session writes
    // while working on it is theirs (actingPersonOf), not its runner's.
    last_turn_by: v.optional(v.id("users")),
    // When the latest turn opened, of any origin: the message time of the
    // newest turn opener (lib/userSend.turnOpenerPatch). A pin older than it
    // is not the agent's word on that turn, so the inbox does not park on it
    // (inboxPlacement rowPinPredatesTurn).
    last_turn_at: v.optional(v.number()),
    ...personTurnFields,
    tool_blocker: v.optional(v.object({ tool: v.string(), at: v.number() })), // setup only a person can do, open until the next turn opens (contracts openToolBlocker)
    is_subagent: v.optional(v.boolean()),
    // True when this session has no process of its own: it runs inside its
    // parent's (a Claude Code Task/Agent subagent transcript under
    // <session>/subagents/, or a codex child running inside its lead). Every
    // process gate reads it through runsInParentProcess (@codecast/shared
    // contracts/runsInParent). Written true or false on every new row; absent
    // only on legacy rows until runsInParentBackfill stamps them.
    runs_in_parent: v.optional(v.boolean()),
    // Started with nobody watching (`cast spawn --unattended`, a role's hand).
    // Read through isUnattendedConversation (@codecast/shared), which also
    // counts workers, workflow stations, trigger runs and standing sessions.
    unattended: v.optional(v.boolean()),
    // Started fire and forget (`cast spawn --ship`, the composer's Ship it):
    // born out of sight and in no list until it needs its person
    // (@codecast/shared fireAndForget.ts).
    fire_and_forget: v.optional(v.boolean()),
    // Started on the promise that nothing reaches it after its brief (`cast spawn --one-brief`, a one_brief=true
    // station): account recovery never continues it (lib/recordsHold.ts keepsToBrief). Set at launch only.
    one_brief: v.optional(v.boolean()),
    cli_flags: v.optional(v.string()),
    // LEGACY: now written to conversation_context.stable_context (off the hot
    // doc). Still declared so pre-diet rows validate; readers fall back to it
    // until the doc diet sweep moves it.
    stable_context: v.optional(v.string()),
    last_message_role: v.optional(v.union(
      v.literal("user"),
      v.literal("assistant"),
      v.literal("system"),
      v.literal("tool")
    )),
    last_message_preview: v.optional(v.string()),
    // Files this session recently edited (absolute paths, newest first, capped).
    // Denormalized at message-write time from Edit/Write/NotebookEdit tool
    // calls (see mergeRecentFiles in messages.ts). Feed/search cards render it
    // so agents and humans can see WHERE a session actually works — including
    // a worktree path that project_path alone would hide.
    recent_files: v.optional(v.array(v.string())),
    // What the session did, counted at message write (messages.ts
    // bumpSessionTallies) as the change between a row's old and new tool
    // results, so a re-synced row counts once: results that came back as
    // errors, and commits it made (a result printing git's new-commit line). Absent for a session that
    // had messages before counting began. Search hits show it.
    session_tallies: v.optional(v.object({ failed_tools: v.number(), commits: v.number() })),
    // What the agent is doing right now: a present tense line from the newest
    // assistant tool call ("editing chat.ts", "running npx tsc"), the raw
    // tool name, and the timestamp of the message that carried the call.
    // Stamped at message ingest (messages.ts deriveActivity) in the same
    // transaction as recent_files; cleared when an active status settles
    // (managedSessions.updateAgentStatus). Rides the liveness overlay
    // (INBOX_FACT_FIELDS) and is churn only for the sync log, so a tool call
    // never re-pushes the session list or contends on the sync head row.
    // Clients show it only while the row is working and the stamp is fresh
    // (shared isSessionActivityFresh).
    activity: v.optional(v.object({ text: v.string(), tool: v.string(), at: v.number() })),
    // The open agent-status check for this conversation (messages.ts
    // nextAgentStatusProbe): one scheduled check per window, with the evidence
    // of every batch in the window folded in. Server bookkeeping, never sent.
    agent_status_probe: v.optional(v.object({
      due_at: v.number(),
      at: v.number(),
      has_assistant_message: v.boolean(),
      has_tool_result_reply: v.boolean(),
    })),
    // Serving URL of the newest image in this conversation (attachment,
    // screenshot, or a trusted markdown image in prose) — the inbox row
    // thumbnail. Denormalized at message-write time (latestImagePreviewUrl);
    // never cleared, so presence also means "this session has images".
    image_preview_url: v.optional(v.string()),
    // When the conversation's whole history was swept into conversation_images
    // (backfillConversationImages). Live ingest materializes every new image, so
    // this only marks that the pre-feature history was caught up. Set = never
    // sweep this conversation again.
    images_backfilled_at: v.optional(v.number()),
    // When the conversation's whole history was swept into conversation_pages
    // (messages.backfillConversationImages, whose one pass over the history
    // also fills conversation_images). Set = never sweep it again.
    pages_backfilled_at: v.optional(v.number()),
    // When every message in this conversation carries its nav_prompt flag
    // (backfillNavPrompts). Until then getUserMessages scans the user-role
    // range; after, it reads the prompt index. Set = never sweep again.
    nav_prompts_indexed_at: v.optional(v.number()),
    // When the running backfillNavPrompts sweep started; a later open does not
    // start a second one unless this is stale. Cleared when the sweep finishes.
    nav_prompts_backfill_started_at: v.optional(v.number()),
    has_pending_messages: v.optional(v.boolean()),
    // While has_pending_messages: since when its machine has had a message to
    // deliver, and one a person wrote (lib/queueWait.ts). A queue from before
    // the fields has neither.
    pending_since: v.optional(v.number()),
    person_waiting_since: v.optional(v.number()),
    // Why a queued message is held on a terminal screen only a person can clear:
    // its delivery_disposition_reason (lib/queueWait.ts). Unset while none is.
    send_held: v.optional(v.string()),
    // Why a queued message is held for any other cause (its folder is missing, its
    // agent is not installed): the same column, on a row with no screen. Never set
    // beside send_held; read both through heldMessageOf (shared machineWait).
    pending_hold_reason: v.optional(v.string()),
    // When messages already waiting last became this machine's to deliver: the
    // session left the start queue, finished a move, or changed machine. No
    // message counts as waiting on the machine before it (lib/queueWait.ts).
    queue_opened_at: v.optional(v.number()),
    // True while the conversation's newest message is a transient Claude Code
    // API/auth-error banner (see isApiErrorBanner). Cleared when a real turn
    // supersedes it. Gates the banner-cleanup scan in addMessages so the common
    // (no-error) write path never pays for the extra read.
    pending_api_error: v.optional(v.boolean()),
    // Which banner family parked the session ("auth" | "limit" | "error" |
    // "connection" | "fatal" | "throttle" | "safety" | "context", see
    // classifyApiErrorBanner) — drives the
    // session-card pill label. Set/cleared in lockstep with pending_api_error.
    pending_api_error_kind: v.optional(v.string()),
    // When the block landed — the newest banner message's timestamp. Set and
    // cleared in lockstep with pending_api_error; the web blocked-sessions
    // banner and session rows render "Xm ago" from it.
    pending_api_error_at: v.optional(v.number()),
    // Until when codecast vouches that it continues this stop by itself, written
    // by each recovery pass (lib/recoveryWait.ts). Means nothing without the stop.
    recovery_until: v.optional(v.number()),
    // The future resets the current park's spend-limit and weekly-limit banners
    // print (lib/spendCaps.ts limitResetsPatch), written as they arrive so account
    // readers never scan the transcript. Absent on a park stamped before this field
    // existed (spendCapsOf scans its tail then). Cleared with pending_api_error.
    limit_resets: v.optional(v.array(v.number())),
    // The newest 5 hour limit banner of the current park: when the window it
    // names resets, and when it was printed. Written and cleared with limit_resets.
    // Every park carries its own, so a recovery pass weighs all of them for the
    // accounts they name (lib/limitMarks.ts) without reading a transcript.
    // repinned: the session was pinned to another account since, so its pin no
    // longer says which one refused it.
    session_limit: v.optional(v.object({ until: v.number(), at: v.number(), repinned: v.optional(v.boolean()) })),
    // When codecast last restarted this session after its context filled and
    // could not be compacted (handoff.recoverContext). A second overflow
    // inside the cooldown after a brief stays parked for a person.
    context_recovered_at: v.optional(v.number()),
    // The rung that recovery took (handoff.contextRecoveryMode): a "rebuild"
    // that overflows again inside the cooldown falls back to a "brief".
    context_recovery_mode: v.optional(v.union(v.literal("rebuild"), v.literal("brief"))),
    // A hosted assistant conversation whose last turn ended on a stop notice:
    // the notice's kind (NOTICE_KINDS in contracts/assistant). Written by
    // assistant/turns.ts tellStopped and cleared when the next turn starts,
    // so the inbox files a failed turn under "Couldn't finish" from the row
    // alone, without its transcript loaded.
    hosted_stop: v.optional(v.string()),
    session_error: v.optional(v.string()),
    held_start: v.optional(v.id("daemon_commands")), // the start_session refused for its account, while none has come up (daemonCommandUtils.ts)
    active_plan_id: v.optional(v.id("plans")),
    active_task_id: v.optional(v.id("tasks")),
    // Started to do that task, from a composer opened on it (createSession task_start): its first message carries
    // the task's brief (lib/startBrief withStartBrief). A chat about the task, linked the same way, has none.
    task_start: v.optional(v.boolean()),
    plan_ids: v.optional(v.array(v.id("plans"))),
    worktree_name: v.optional(v.string()),
    worktree_branch: v.optional(v.string()),
    // Set on a row the web created for the cloud host BEFORE a local daemon has
    // prepared the host and acquired its worktree (cloud_spawn). While pending
    // no daemon may deliver into the row: the host would resume a session with
    // no checkout, and a laptop would claim it for itself. Cleared by
    // cloud.placeConversation together with the real start.
    cloud_placement: v.optional(v.literal("pending")),
    // Fresh per park (cloudPlacement.parkOnCloudHost), carried in the
    // cloud_spawn args and cleared by placeConversation / un-park. Fences a
    // late `cast cloud start`: a placement whose token no longer matches is
    // refused, so a row re-pointed at a laptop (or re-parked) cannot be dragged
    // back by a child that was already mid-SSH. A pending row with NO token is
    // one nobody is preparing (an occupancy refusal) and is never re-issued.
    cloud_placement_token: v.optional(v.string()),
    // Nobody named the host this row is parked on: it was only the default, so
    // `cast cloud start` may place it on another one. "pool" = the person chose
    // the pool, so uncommitted changes may follow it to any machine there.
    // Absent = named, binding.
    // Written by every park, cleared by placeConversation.
    cloud_machine_default: v.optional(v.union(v.literal(true), v.literal("pool"))),
    // When the laptop's `cast cloud start` for THIS park failed (the child
    // reports it through cloud.reportPlacementFailure, which ignores a report
    // whose token no longer matches the row). A failed park is not retried on
    // its own: the heartbeat re-issue skips it, so a host that cannot be
    // prepared is not woken again by every laptop that comes online. Cleared
    // by a fresh pick (parkOnCloudHost) and by placeConversation.
    cloud_placement_failed_at: v.optional(v.number()),
    // The failure above was a project context over the cap: the files that
    // would have to stay behind for it to fit (home-relative, largest first).
    // The session banner asks whether to leave them out; the answer re-parks
    // with them as leave_out, which the laptop adds to cloud_mirror_exclude.
    // Cleared with cloud_placement_failed_at.
    cloud_context_too_large: v.optional(v.object({
      total_bytes: v.number(),
      cap_bytes: v.number(),
      files: v.array(v.object({ path: v.string(), bytes: v.number() })),
    })),
    // Where the placement stands while the laptop's child prepares the host:
    // the host, the step and its log lines (contracts/cloudPlacementProgress).
    // Kept after a failure (failed_at) so the strip names the step that broke;
    // cleared by a fresh park and by placeConversation, which keeps the record
    // of a placement that went to another host than the one asked for.
    cloud_placement_progress: v.optional(cloudPlacementProgressValidator),
    // A cloud session's working tree mirrored live into a worktree on one of
    // the owner's laptops (`cast remote sync` as a daemon job). The laptop
    // running it writes the state (cloud.reportLocalMirror) on landing and on
    // state change only; the web asks for start and stop (dispatch
    // setLocalMirror). Absent = no mirror.
    local_mirror: v.optional(localMirrorValidator),
    // Where a cloud session runs on the host: its own worktree (absent =
    // isolated) or the host's main checkout (shared). Stamped at create
    // (createQuickSession / dispatch.createSession / the CLI spawn) and by
    // cloud.placeConversation.
    cloud_workspace: v.optional(v.union(v.literal("isolated"), v.literal("shared"))),
    // The host main checkout a SHARED row has claimed (cloud.claimSharedCheckout,
    // or the parked insert of `cast spawn --shared`), kept through placement.
    // The occupancy key: one checkout holds one alive shared row
    // (@codecast/shared sharedCheckoutOccupant).
    cloud_checkout_path: v.optional(v.string()),
    // The launch choice for an isolated cloud worktree: the preparing laptop's
    // checkout (absent = checkout; its branch, HEAD and uncommitted changes)
    // or a clean origin/main. Rides the cloud_spawn as start_from. A shared
    // row is always origin_main.
    cloud_start_from: v.optional(v.union(v.literal("checkout"), v.literal("origin_main"))),
    // What the worktree actually started from, stamped at placement
    // (cloud.placeConversation, spawn.createSessionFromCli, forkFromMessage):
    // source, the full base commit, the laptop branch (absent when detached),
    // whether that tree was dirty, the laptop root, the preparing device and
    // why an automatic downgrade to origin/main happened. Placement-time
    // truth, never patched by the daemon (git_commit_hash is the live field).
    cloud_seed: v.optional(v.object({
      source: v.union(v.literal("checkout"), v.literal("origin_main")),
      base: v.string(),
      branch: v.optional(v.string()),
      dirty: v.optional(v.boolean()),
      laptop_root: v.optional(v.string()),
      device_id: v.optional(v.string()),
      reason: v.optional(v.string()),
      tree: v.optional(v.string()),
      at: v.number(),
    })),
    // A bulk migration (sessionMigrations.ts) is moving this row between
    // machines. Present = FENCED: no daemon may deliver into it (the source is
    // being quiesced and its transcript transferred; the destination does not
    // own it yet), so messages sent meanwhile wait as pending and ride the
    // resume on the destination. Set by sessionMigrations.beginSession and
    // cleared — in the same transaction as the ownership flip — by
    // finishSession / failSession, so a stale fence can only outlive a crashed
    // runner, and the batch's reaper clears those.
    migration: v.optional(v.object({
      batch_id: v.string(),
      migration_id: v.id("session_migrations"),
      to_device_id: v.string(),
      started_at: v.number(),
    })),
    worktree_path: v.optional(v.string()),
    worktree_status: v.optional(v.union(
      v.literal("active"),
      v.literal("merged"),
      v.literal("archived")
    )),
    ...subagentFleetFields,
    ...startQueueFields,
    // Bring this isolated worker's changes into its parent's checkout when it
    // finishes done (agent definition merge_back, or cast spawn --merge-back).
    merge_back_on_done: v.optional(v.boolean()),
    // What became of them (MergeBackStatus): the worker row's chip.
    merge_back: v.optional(v.object({
      state: v.union(v.literal("pending"), v.literal("merged"), v.literal("empty"), v.literal("conflict"), v.literal("kept"), v.literal("failed")),
      at: v.number(),
      files: v.optional(v.array(v.string())),
      reason: v.optional(v.string()),
    })),
    // A rewind of this session's checkout staged by "Rewind to here"
    // (cli/src/rewindTree.ts), as the daemon that holds it reported it: the
    // header's Put back chip in every window reads this. Null once put back
    // or kept.
    rewind_staged: v.optional(v.union(v.null(), v.object({ id: v.string(), files: v.number(), staged_at: v.number(), at: v.number(), device_id: v.optional(v.string()) }))),
    workflow_run_id: v.optional(v.id("workflow_runs")),
    is_workflow_sub: v.optional(v.boolean()),
    is_workflow_primary: v.optional(v.boolean()),
    // The schedule (agent_tasks row) that spawned this conversation as a run.
    // Stamped by the daemon shortly after spawn (agentTasks.linkRunConversation)
    // and backfilled on run completion/failure, so EVERY run — not just the
    // latest — stays attributable to its schedule (panel, badges, provenance).
    agent_task_id: v.optional(v.id("agent_tasks")),
    // Denormalized: is this conversation the home of an armed inject trigger,
    // and of which strength (dormancy.ts ArmedTriggerHomes)? Written by the
    // agent_tasks lifecycle (agentTasks.refreshArmedTriggerKind) so the inbox
    // projection classifies dormancy off the row alone, with no agent_tasks
    // read per execution. Absent = "none". Semantic (not churn), so it rides
    // the sync log.
    armed_trigger_kind: v.optional(v.union(v.literal("none"), v.literal("standing"), v.literal("once"))),
    // Denormalized: the wake a parked session has that the server can see —
    // "blocker" (an open task in its active task's blocked_by), "run" (a live
    // routine run it spawned on its own work and machine), "worker" (a
    // `cast spawn --subagent` worker it launched holds its fleet slot, queued
    // or running, or is pinned dormant on a wake of its own), "priority" (a
    // priority's own session that its priority holds asleep: set aside,
    // quiet, snoozed, or evaluating with a check ahead), "spawn" (an armed
    // `--spawn` trigger it created), or "wait" (only waits stand, on its active task or
    // set on another; lib/parkedWake.ts). Kept
    // true by makeParkedWakeDb beneath every wrapped mutation, so the inbox
    // projection counts it as a verified wake off the row alone. Absent =
    // "none". Semantic, so it rides the sync log.
    parked_wake_kind: v.optional(v.union(v.literal("none"), v.literal("run"), v.literal("blocker"), v.literal("worker"), v.literal("worker_rest"), v.literal("priority"), v.literal("priority_rest"), v.literal("spawn"), v.literal("wait"))),
    // The tasks this session parked on by setting a wait while holding
    // another (taskWaits.addWaitCore / joinWait, `parked: true`), newest last,
    // at most PARKED_ON_CAP. A wait there that still owes this session a wake
    // is a "wait" above; the recompute drops a task once nothing there is
    // owed, and the field with it.
    parked_on_task_ids: v.optional(v.array(v.id("tasks"))),
    // What the session's dormant pin waits on (`cast state --status dormant
    // --on <ref>`, contracts/waitingOn): a session's conversation id (a short
    // id collides across workspaces; `label` holds it for display), a task's
    // short id, a pull request's "owner/repo#N" or a person's "@handle".
    // Cleared by any later pin without --on, and by the wake it waits for
    // (lib/waitingOn.ts). Absent = no declared wait. A person's wait holds
    // the card it asked them (decision_id), whose answer is the wake, and the
    // card that went to the session's own person when it sat a day
    // unanswered (escalation_id; lib/personWait.ts).
    waiting_on: v.optional(v.object({
      kind: v.union(v.literal("person"), v.literal("session"), v.literal("task"), v.literal("pr")),
      ref: v.string(),
      label: v.optional(v.string()),
      at: v.number(),
      decision_id: v.optional(v.id("session_decisions")),
      escalation_id: v.optional(v.id("session_decisions")),
    })),
    ...folderMoveFields,
    // The pull request this session shepherds, folded for the inbox card and
    // the thread state panel. Single writer: prShepherd.refreshConversationPrStatus.
    // state mirrors pull_requests.shepherd_state.
    // A ship session (ship.ts): the target it lands, as ship_runs.target_key.
    ship_target_key: v.optional(v.string()),
    pr_status: v.optional(v.object({
      pr_id: v.id("pull_requests"),
      repository: v.string(),
      number: v.number(),
      title: v.optional(v.string()),
      state: v.string(),
      at: v.number(),
      // The pull request's team, which decides who reads it (lib/access).
      team_id: v.optional(v.id("teams")),
    })),
    // Harness /loop state, folded from the message stream at ingest (see
    // loopState.ts): the agent scheduled its own wakeup (ScheduleWakeup) or is
    // mid-wakeup-turn. Lets the inbox trigger set treat a self-pacing loop
    // like an armed trigger without reading messages. "stopped" is kept as a
    // tombstone so replayed history can't re-arm a finished loop.
    loop_state: v.optional(
      v.object({
        status: v.union(v.literal("armed"), v.literal("waking"), v.literal("stopped")),
        wakeup_at: v.number(),
        armed_at: v.number(),
        fired_at: v.optional(v.number()),
        event_at: v.number(),
        reason: v.optional(v.string()),
        prompt: v.optional(v.string()),
      })
    ),
    // LEGACY: never read (skills live in user_skills; getConversationWithMeta
    // strips this). Declared only so pre-diet rows validate; setAvailableSkills
    // no longer writes it and the doc diet sweep sheds it.
    available_skills: v.optional(v.string()),
    subagent_description: v.optional(v.string()),
    icon: v.optional(v.string()),
    icon_color: v.optional(v.string()),
    // The session's character (docs/architecture/session-characters.md S1):
    // an avatar key and a short name a person chose. Absent = the stable hash
    // default; a role's standing session ignores both and wears the role.
    character_avatar: v.optional(v.string()),
    character_name: v.optional(v.string()),
    // A plain session's drawn icon (org-staffing.md S13), in the role icon
    // language: drawn from its title when it sits in someone's header pins
    // with characters off. The stamp spaces requests, so a failed drawing is
    // asked for again later rather than on every paint.
    drawn_icon: v.optional(roleIconValidator),
    drawn_icon_requested_at: v.optional(v.number()),
    // Which device currently OWNS (runs) this session. Set by the managing
    // daemon. Absent = legacy/unowned. The single-owner invariant: a daemon
    // only manages sessions whose owner_device_id matches its own device id.
    // "Move to remote" flips this from the local device to the Mac's device.
    owner_device_id: v.optional(v.string()),
    // A move whose start waits for the machine left to end its agent, and the
    // id and folder the session had on machines it left (lib/moveOrder.ts).
    move_wait: v.optional(v.object({ release: v.id("daemon_commands"), start: v.id("daemon_commands"), from_device: v.string(), at: v.number(), handed_back: v.optional(v.boolean()) })),
    left_places: v.optional(v.array(v.object({ device_id: v.string(), user_id: v.id("users"), session_id: v.string(), agent_type: v.string(), project_path: v.optional(v.string()), git_root: v.optional(v.string()), at: v.number() }))),
    register_only: v.optional(v.boolean()),
    registered_at: v.optional(v.number()),
    delivery_target: v.optional(deliveryTargetValidator),
    ended_at: v.optional(v.number()),
    // DENORMALIZED CACHE of the PRIMARY (first-added, still-present) owner. The
    // canonical owner store is the session_owners join table — a session may have
    // SEVERAL owners and this single field cannot express that, so never branch
    // inbox/feed membership on it (use session_owners; see scanInboxConversations).
    // Kept because the row-level UI shows one owner chip and it's a cheap fast
    // path in checkConversationAccess. Maintained in lockstep by the owner
    // mutations. Absent = unowned.
    //
    // An owner is the team member RESPONSIBLE for a session — whose inbox it
    // appears in and who may reply into it — distinct from user_id (the account
    // that RUNS + bills it) and owner_device_id (the DEVICE its daemon runs on).
    // These three axes move independently: reassigning owners never moves the
    // device, and reparenting the device never changes the owners.
    owner_user_id: v.optional(v.id("users")),
    // Tombstone forwarding: the id of a DELETED conversation this row replaced
    // when a kill/restart restored its session (resolveRestartTarget). Lets
    // resolveConversation heal stale links/cards that still point at the dead
    // id. A plain string — the referenced row no longer exists.
    restored_from_conversation_id: v.optional(v.string()),
    // ── Anchor / persistent-session support ──────────────────────────────────
    // `persistent` exempts a conversation from auto-completion so a standing
    // agent member can sit dormant indefinitely and be re-woken by an event. The
    // guard lives in markSessionCompleted (covers the watchdog, SessionEnd hook,
    // daemon kill teardown) plus matching checks in the direct-patch kill paths
    // (killSession + dispatch dismiss→kill). It is flipped to "completed" only by
    // decommissionAnchor, which clears `persistent` first.
    persistent: v.optional(v.boolean()),
    // The IDENTITY a session renders as. When set (to a synthetic is_bot user),
    // the author chip / feed show the bot, while `user_id` stays the human host
    // that actually runs and bills the session. Absent = render as user_id.
    acting_user_id: v.optional(v.id("users")),
    // The ORIGINAL human author, pinned the first time a session is reparented
    // ACROSS accounts (reparentSessionToDevice). Author is immutable, but
    // account-follows-device rewrites user_id when a session moves to another
    // user's machine — so before that overwrite we stamp the pre-move user_id
    // here, and resolveInitiatorRef prefers it. Absent = author is still user_id
    // (never reparented across accounts). Distinct from acting_user_id (rendered
    // identity) and owner_user_id (inbox responsibility).
    author_user_id: v.optional(v.id("users")),
    // Back-link to the owning anchors row when this conversation IS an anchor's
    // standing session (vs an ephemeral hand it spawned).
    anchor_id: v.optional(v.id("anchors")),
    // The org role this session reports to (docs/architecture/org-roles.md
    // S1). Written only by orgRoles.reparentSession / retire; absent = the
    // session files under its primary owner in the org tree. Owners are
    // untouched by it — the role sits between the session and the person.
    org_role_id: v.optional(v.id("org_roles")),
    // Why the role holds it (org-staffing.md S35): `bound`, the rule moved it
    // for the task or plan it is bound to, so a binding may move it again;
    // `filed`, a person or role put it there, so only a person or role moves
    // it. Absent on rows from before the stamp: read as filed, and
    // `migrations:releaseFolderHeldSessions` sorts them by the org log.
    org_role_hold: v.optional(v.union(v.literal("bound"), v.literal("filed"))),
    // Under the session_owners team feature (shared contracts/sessionOwners):
    // a role started it on its own (lib/roleStart.recordHandStart: a hand, a line
    // run), so it has no implicit starter owner. Stamped on every team; read
    // only where the feature is on. `ownerMigrations:backfillRoleStarted`
    // stamps sessions from before the field.
    role_started: v.optional(v.boolean()),
    // When a person took it over from the session it works for: the parent
    // (parent_conversation_id) no longer owns it, until someone puts it back
    // (restore_parent).
    parent_released_at: v.optional(v.number()),
    // The role an owners change took off it (a take-over, or the role's ×):
    // the owners menu suggests it first. Cleared when that role owns it again.
    released_role_id: v.optional(v.id("org_roles")),
    // When a person dragged this standalone session under its parent
    // (parent_conversation_id): the inbox places it with that parent.
    // Placement only: whether it has a process of its own is runs_in_parent.
    // Cleared on detach.
    adopted_at: v.optional(v.number()),
    // Stamped on every owner write under the feature (people, role, parent
    // release), so a client holding the owners refetches them.
    owners_changed_at: v.optional(v.number()),
    // On a subagent pinned done: the time of the machine's turn it took since,
    // while that turn runs (lib/pinReopened).
    pin_reopened_at: v.optional(v.number()),
    // RETIRED (org-staffing.md S28): the escalation stamp `cast escalate` wrote.
    // Nothing reads or writes it. It stays in the schema only until
    // `migrations:clearEscalationStamps` has run in prod (rows still carry it,
    // and Convex refuses a schema the rows do not fit); drop it after.
    escalated_by_role: v.optional(v.object({ role_id: v.id("org_roles"), line: v.string(), at: v.number(), direct: v.optional(v.boolean()) })),
    // Set when this row IS a role's standing session (org-roles-standing.md
    // T1), the way anchor_id marks the workspace anchor's. Reserved for the
    // provisioning wave; nothing writes it in the org page slice.
    standing_role_id: v.optional(v.id("org_roles")),
    // paneRecovery.ts: when this unattended seat last restarted itself
    // because its terminal refused a message, and when a refusal after that
    // restart marked its session_error (cleared on the next delivery).
    pane_recovered_at: v.optional(v.number()),
    pane_refused_at: v.optional(v.number()),
    // The task this session was started to review (the-line.md L3). Stamped
    // by the spawn route when the line starts its review station; such a
    // session is never a hand of the task's role, so its approve is the
    // outside verdict the independence rule needs.
    review_of_task_id: v.optional(v.id("tasks")),
    // Claude token usage rolled up from messages.usage at insert time
    // (org-roles-standing.md T4). Absent on backends that report no usage;
    // the role page counts those sessions as "tokens not counted".
    usage_totals: v.optional(v.object({
      input: v.number(),
      output: v.number(),
      cache_read: v.number(),
      cache_write: v.number(),
      updated_at: v.number(),
      // Input + cache read + cache write of the latest counted call: the context
      // the session's next call carries, and so what waking it costs (wakeCost.ts).
      context_tokens: v.optional(v.number()),
      // The Claude message id last counted, so a turn split across two sync
      // batches counts once (messages.rollUpUsage).
      last_api_message_id: v.optional(v.string()),
      // Cost-weighted tokens billed inside ONE calibration slot, and which slot
      // that is. The usage calibration needs tokens spent in a period, and every
      // other field here is a lifetime total; a slot-stamped bucket gives the
      // period figure without a second write or a second table. Reset by
      // rollUpUsage the first time a conversation bills into a new slot.
      slot: v.optional(v.number()),
      slot_weighted: v.optional(v.number()),
    })),
    // Durable execution fencing is opt-in during the mixed-version rollout.
    // Absence means the conversation is still served by the legacy daemon rail.
    // `legacy-quiescing` closes every legacy claim/status endpoint while the
    // owning supervisor proves the exact old daemon boot has stopped. `fenced`
    // means execution_bindings + delivery_attempts are the only authority.
    execution_protocol_state: v.optional(v.union(
      v.literal("legacy-quiescing"),
      v.literal("fenced"),
    )),
    execution_protocol_version: v.optional(v.number()),
  })
    .index("by_user_id", ["user_id"])
    .index("by_user_updated", ["user_id", "updated_at"])
    // Sparse in practice (only banner-parked conversations are true) — lets the
    // stale-flag sweep find expired pending_api_error rows without a table scan.
    .index("by_pending_api_error", ["pending_api_error", "updated_at"])
    // One person's parked conversations (accountSwitch listBlockedConversations):
    // reading them through by_user_updated took every busy session along, and
    // the scheduled checks lost every commit to those sessions' writes.
    .index("by_user_pending_api_error", ["user_id", "pending_api_error", "updated_at"])
    // started_at last: a folder's rows come newest session first, not newest
    // row first. A folder's past sessions synced today get new rows, and the
    // Sync page's list must still open on the sessions run most recently.
    .index("by_user_git_root", ["user_id", "git_root", "started_at"])
    .index("by_user_git_remote_url", ["user_id", "git_remote_url"])
    .index("by_user_project_path", ["user_id", "project_path", "started_at"])
    .index("by_project_id", ["project_id", "updated_at"])
    // A person's link-placed sessions by marker ("move:<ms>" is one run of the repo-link move): its undo reads only them.
    .index("by_user_via_link", ["user_id", "project_via_link"])
    .index("by_user_favorite", ["user_id", "is_favorite"])
    .index("by_user_private", ["user_id", "is_private"])
    .index("by_team_id", ["team_id"])
    .index("by_team_user_updated", ["team_id", "user_id", "updated_at"])
    // A member's ACTIVE rows in the window (the org scan, collectOrgSessions).
    // Filtering status on by_team_user_updated still read every completed row:
    // one Union member's 30 days held 16,009 rows, 12,214 of them completed
    // workflow children, 60 MB of a 100 MB read limit (2026-10-27).
    .index("by_team_user_status_updated", ["team_id", "user_id", "status", "updated_at"])
    .index("by_user_status_updated", ["user_id", "status", "updated_at"])
    // (Removed: by_owner_updated. The owner's inbox merge and feed --mine now
    // read the canonical owner SET from session_owners — a single owner_user_id
    // can't express multiple owners. It was also not free: Convex indexes every
    // document (a missing optional field indexes as undefined), so with
    // updated_at as the second key EVERY conversation heartbeat rewrote an entry
    // in it. Nothing reads it anymore.)
    .index("by_share_token", ["share_token"])
    .index("by_session_id", ["session_id"])
    .index("by_short_id", ["short_id"])
    .index("by_forked_from", ["forked_from"])
    .index("by_git_branch", ["git_branch"])
    .index("by_parent_conversation_id", ["parent_conversation_id"])
    // A parent's workers that hold a fleet slot (lib/parkedWake.ts): exact
    // reads, where the parent index alone scans every Agent-tool child.
    .index("by_parent_subagent_slot", ["parent_conversation_id", "subagent_slot"])
    // A parent's adopted workers (adopted_at, a session a person dragged under
    // it): the inbox read sends every one on the parent's card, past the
    // newest-children cap. Both keys change only on an adopt or a detach.
    .index("by_parent_adopted", ["parent_conversation_id", "adopted_at"])
    // Sparse and STATIC key (spawned_by never changes after creation, so no
    // write amplification — the cost that killed by_user_updated_at above).
    // Powers the hide cascade: killing/stashing a team lead must find its
    // teammates (spawned_by + agent_team_name), which by_parent_conversation_id
    // can't see. See cascadeHideToNestedChildren (cleanup.ts).
    .index("by_spawned_by", ["spawned_by_conversation_id"])
    // The waits that reached a person no owner row names (wait_up_person): the
    // inbox scan's window for them.
    .index("by_wait_up_person", ["wait_up_person", "wait_up_at"])
    .index("by_handed_off_from", ["handed_off_from_conversation_id"])
    .index("by_user_pinned", ["user_id", "inbox_pinned_at"])
    // The adopted window (scanInboxConversations): nested rows the person
    // talked to, newest adoption first.
    .index("by_user_adopted", ["user_id", "inbox_adopted_at"])
    .index("by_user_stashed", ["user_id", "inbox_stashed_at"])
    .index("by_user_live_snoozed", ["user_id", "is_subagent", "inbox_killed_at", "inbox_snoozed_until"])
    // Inbox scan indexes (scanInboxConversations): exclude subagent / killed
    // rows at the index so the scan never reads docs the inbox filter drops.
    // The recent window reads PLAIN rows only: the four filing stamps are
    // pinned to absent ahead of updated_at, so a stashed agent's fresh
    // heartbeats cannot take a recent seat from a settled plain row (the
    // shared rule: inboxProjection isFiled). The subagent window reads the
    // same index — a parked parent's children carry its stamp (the hide
    // cascade) and every caller discards them.
    .index("by_user_plain_updated", ["user_id", "is_subagent", "inbox_pinned_at", "inbox_dismissed_at", "inbox_stashed_at", "inbox_snoozed_until", "updated_at"])
    // The same plain rows with no agent owner, not killed and not a workflow
    // run's own log: no role, no parent, no log flag, none of them ever set by a
    // heartbeat. A busy account's role runs, workers and run logs outnumber the
    // person's own sessions many times over and fill the recent window, so the
    // scan reads the person's own through this one (lib/inboxOwners ownPlainRows).
    .index("by_user_own_unlogged_updated", ["user_id", "is_subagent", "org_role_id", "parent_conversation_id", "is_workflow_primary", "inbox_killed_at", "inbox_pinned_at", "inbox_dismissed_at", "inbox_stashed_at", "inbox_snoozed_until", "updated_at"])
    // Superseded by the index above, and read by nothing in this tree. It stays
    // until the backend that reads it is replaced; a later change drops it.
    .index("by_user_own_plain_updated", ["user_id", "is_subagent", "org_role_id", "parent_conversation_id", "inbox_pinned_at", "inbox_dismissed_at", "inbox_stashed_at", "inbox_snoozed_until", "updated_at"])
    // The owners model's nested window (scanInboxConversations): the subagents
    // a person released from their parent, newest release first. Only the
    // releaseParent write sets parent_released_at, so the range holds nothing
    // else and each key is written once.
    .index("by_user_subagent_released", ["user_id", "is_subagent", "parent_released_at"])
    .index("by_user_live_dismissed", ["user_id", "is_subagent", "inbox_killed_at", "inbox_dismissed_at"])
    .index("by_user_live_stashed", ["user_id", "is_subagent", "inbox_killed_at", "inbox_stashed_at"])
    .index("by_user_profile_pinned", ["user_id", "profile_pinned_at"])
    .index("by_user_dismissed", ["user_id", "inbox_dismissed_at"])
    // The Killed shelf (listKilledSessions): a user's kills newest-first, paged
    // on demand — the inbox scan excludes killed rows, so this is their one
    // server channel.
    .index("by_user_killed", ["user_id", "inbox_killed_at"])
    // The Closed shelf's closes (listClosedSessions), newest-first.
    .index("by_user_closed", ["user_id", "inbox_closed_at"])
    // A team's team sessions by activity: every member's inbox window of them.
    .index("by_team_owner_updated", ["team_owner_team_id", "inbox_killed_at", "updated_at"])
    .index("by_owner_device", ["user_id", "owner_device_id"])
    .index("by_owner_device_register_only", ["user_id", "owner_device_id", "register_only", "ended_at"])
    // A device's live rows (cloud.hostSessions): a host that has run thousands
    // of stations reads only the ones still active, not its whole history.
    .index("by_owner_device_status", ["user_id", "owner_device_id", "status"])
    // The rows that can hold a host's checkout as shared (cloudPlacement
    // findSharedCheckoutOccupant): a start reads these, not every station the
    // host runs, so a station's transcript writes never conflict with a spawn.
    .index("by_owner_device_workspace", ["user_id", "owner_device_id", "cloud_workspace"])
    // Sparse: rows parked on a cloud host for a laptop to prepare
    // (cloudPlacement reissueStrandedCloudSpawns). A laptop's catch-up reads
    // these, not every station its hosts run, so it commits against their
    // transcript writes instead of retrying forever in a scheduler slot.
    .index("by_user_cloud_placement", ["user_id", "cloud_placement", "owner_device_id"])
    // Sparse: the fleet's queued rows for one user (subagentFleet.ts), plus
    // "running" rows from before subagent_slots held running slots.
    .index("by_user_subagent_slot", ["user_id", "subagent_slot", "subagent_slot_at"])
    // Sparse: only rows waiting in the work queue, in drain order (workQueue.ts).
    .index("by_user_start_queue", ["user_id", "start_queue_key"])
    .index("by_author", ["author_user_id"])
    .index("by_restored_from", ["restored_from_conversation_id"])
    // Sparse and written only by the priorities pass: the sessions one
    // priority holds (priorityPassRun.ts, priorities.ts). No updated_at key,
    // so a heartbeat never rewrites an entry.
    .index("by_priority", ["priority_id"])
    // `persistent` and `anchor_id` are plain fields with no index: anchors
    // resolve their conversation via anchors.conversation_id, and no query
    // scans conversations by either field. Indexes on written-to tables are
    // not free (each one adds rows to the backing `indexes` table and
    // tombstone cost on every delete) — don't add indexes speculatively.
    // Sparse: only spawned schedule runs carry agent_task_id. Powers the run
    // history strip (agentTasks.webListRuns) — every run of one schedule.
    .index("by_agent_task", ["agent_task_id"])
    // Sparse: only sessions filed under an org role carry org_role_id. Powers
    // retire's "clear every session under this role" sweep (orgRoles.retire).
    .index("by_org_role", ["org_role_id"])
    // Sparse: the one row that IS a role's standing session (T1).
    .index("by_standing_role", ["standing_role_id"])
    // Sparse: the sessions holding a task (active_task_id). Powers
    // parked_wake_kind's recompute when that task's blockers move (lib/parkedWake.ts).
    .index("by_active_task", ["active_task_id"])
    // Sparse: the sessions a dormant pin parks on a session or task (waiting_on).
    // A session settling or a task closing wakes only these (lib/waitingOn.ts).
    .index("by_waiting_on", ["waiting_on.kind", "waiting_on.ref"])
    .searchIndex("search_title_v2", {
      searchField: "title",
      filterFields: ["user_id"],
    })
    // Summaries are searched alongside titles (searchConversations): subtitle is
    // the generated multi-line session summary, idle_summary the one-line blurb.
    .searchIndex("search_subtitle", {
      searchField: "subtitle",
      filterFields: ["user_id"],
    })
    .searchIndex("search_idle_summary", {
      searchField: "idle_summary",
      filterFields: ["user_id"],
    }),

  // Stable-context records that arrived before their conversation existed. The
  // SessionStart hook fires at agent boot and reports by agent session id; a
  // terminal-started session's conversation row is only created when the daemon
  // first syncs the transcript, seconds later. recordStableContext parks the
  // record here and createConversation / updateSessionId consume it (patching
  // conversations.stable_context, deleting the row). Rows are transient — any
  // consumer also lazily prunes leftovers older than a day for its user.
  // A worker's running fleet slot (startQueuesSchema.ts).
  subagent_slots: subagentSlotsTable,
  // ── Bulk session migration (sessionMigrations.ts) ────────────────────────
  // One batch = one gesture ("move these N sessions to <device>"). The rows
  // under it are the unit of progress the web narrates and the runner
  // advances; a batch's status is derived from its rows, never stored.
  migration_batches: defineTable({
    resource_offload: v.optional(resourceOffloadIntent),
    user_id: v.id("users"),
    // Short public id (mg-xxxxxxxx): what the daemon command, the CLI and the
    // web all name the batch by.
    batch_id: v.string(),
    to_device_id: v.string(),
    created_at: v.number(),
    updated_at: v.number(),
    // Human-cancelled: queued rows were cancelled; running ones finish.
    cancelled_at: v.optional(v.number()),
    // How long the runner waits for a mid-turn session to go idle before it
    // interrupts the turn and moves anyway. 0 = interrupt immediately.
    wait_for_idle_ms: v.number(),
    interrupt_on_timeout: v.optional(v.boolean()),
    // The attempt a person pressed Move now on: that one waits no longer (lib/moveNow).
    move_now_attempt: v.optional(v.number()),
    // A move back from a cloud host that brings the conversation and leaves
    // the host checkout's files where they are (other sessions' work there).
    leave_files: v.optional(v.boolean()),
    // Sessions transferred in parallel per executor (SSH transfers).
    concurrency: v.number(),
    // The local daemons that run this batch, one command each.
    executor_device_ids: v.array(v.string()),
  })
    .index("by_batch_id", ["batch_id"])
    .index("by_user_created", ["user_id", "created_at"]),

  // A dry run of one session's move, made by the machine holding its files
  // (cast migrate rehearse) when the offload review asks: whether it would
  // land and what the session would miss on the destination. Read by the
  // review and by resourceOffload.start; MoveRehearsal is `result`.
  move_rehearsals: defineTable({
    user_id: v.id("users"),
    request_id: v.string(),
    source_device_id: v.string(),
    conversation_id: v.id("conversations"),
    session_id: v.string(),
    destination_id: v.string(),
    status: v.union(v.literal("pending"), v.literal("done"), v.literal("failed")),
    result: v.optional(v.string()),
    error: v.optional(v.string()),
    created_at: v.number(),
    finished_at: v.optional(v.number()),
  })
    .index("by_request", ["request_id"])
    .index("by_user_created", ["user_id", "created_at"])
    .index("by_session_destination", ["session_id", "destination_id", "created_at"]),

  session_migrations: defineTable({
    user_id: v.id("users"),
    batch_id: v.string(),
    conversation_id: v.id("conversations"),
    session_id: v.optional(v.string()),
    // Snapshot for the progress list (the row must read on its own).
    title: v.optional(v.string()),
    short_id: v.optional(v.string()),
    direction: v.union(v.literal("to_cloud"), v.literal("to_local")),
    from_device_id: v.optional(v.string()),
    to_device_id: v.string(),
    // The online local daemon that performs this row's transfer.
    executor_device_id: v.string(),
    status: v.union(
      v.literal("queued"),
      v.literal("waiting_idle"),
      v.literal("quiescing"),
      v.literal("transferring"),
      v.literal("switching"),
      v.literal("resuming"),
      v.literal("done"),
      v.literal("failed"),
      v.literal("cancelled"),
    ),
    // One line of narration for the current status ("pushing worktree…").
    stage: v.optional(v.string()),
    error: v.optional(v.string()),
    // Sequence in the batch (the order the executor works through rows).
    position: v.number(),
    attempt: v.number(),
    // This attempt's runner reads the wait again on every poll, so Move now can
    // end it. A CLI released before that keeps the wait it started with.
    rereads_wait: v.optional(v.boolean()),
    // This attempt gave the session to the destination, so a failure after it is a session to start there, not a move to run again.
    handed_off: v.optional(v.boolean()),
    created_at: v.number(),
    updated_at: v.number(),
    started_at: v.optional(v.number()),
    finished_at: v.optional(v.number()),
    // Where the files went, so a later batch can bring the session back
    // without the executor's local remote-moves.json.
    source_path: v.optional(v.string()),
    destination_path: v.optional(v.string()),
    verification: v.optional(v.string()),
    // The resume the flip enqueued on the destination — polled to confirm the
    // session actually came up there.
    resume_command_id: v.optional(v.id("daemon_commands")),
    // Repositories and folders on the source the move brings beside the
    // session's own checkout (a rehearsal found the session works in them).
    bring_paths: v.optional(v.array(v.string())),
  })
    .index("by_batch", ["batch_id", "position"])
    .index("by_conversation", ["conversation_id"])
    .index("by_user_created", ["user_id", "created_at"]),

  stable_context_spool: defineTable({
    user_id: v.id("users"),
    session_id: v.string(),
    data: v.string(),
    created_at: v.number(),
  })
    .index("by_session_id", ["session_id"])
    .index("by_user_created", ["user_id", "created_at"]),

  // ── Anchors ─────────────────────────────────────────────────────────────────
  // A standing agent member: one per team (shared) and one per user (personal).
  // The anchor owns a long-lived `conversation_id` (persistent, pinned, rendered
  // under `bot_user_id`'s identity) that is woken by events and delegates code
  // work to ephemeral `cast spawn` hands. `host_user_id` is the human whose
  // daemon actually runs and bills the session; `bot_user_id` is identity only.
  anchors: defineTable({
    scope_type: v.union(v.literal("team"), v.literal("user")),
    // Exactly one of these is set, matching scope_type.
    team_id: v.optional(v.id("teams")),
    scope_user_id: v.optional(v.id("users")), // the human a personal anchor belongs to
    bot_user_id: v.id("users"), // the synthetic is_bot identity it renders as
    // Who seated it. Who runs and bills it now is the session's user_id (lib/seatPlace).
    host_user_id: v.id("users"),
    conversation_id: v.optional(v.id("conversations")), // the persistent session (once started)
    name: v.string(), // display name; a seat carries its role's
    persona: v.optional(v.string()), // skill name or inline persona reference
    // The seat's folder is its standing session's project_path (lib/seatPlace).
    model: v.optional(v.string()),
    status: v.union(
      v.literal("provisioning"),
      v.literal("active"),
      v.literal("paused"),
      v.literal("decommissioned"),
    ),
    // Per-anchor governance: cap daily spawned-hand/session count; absent = default.
    daily_session_cap: v.optional(v.number()),
    // Back link to the org role this standing agent serves (org-roles-standing.md
    // T1); absent on the workspace anchor. Reserved for the provisioning wave.
    org_role_id: v.optional(v.id("org_roles")),
    // Its thread reads as a clean chat: the person's messages and what the
    // agent said with `cast say`, and its opening tells it to talk that way.
    // Set on every anchor provisioned since; absent reads as off.
    clean_chat: v.optional(v.boolean()),
    created_at: v.number(),
    updated_at: v.optional(v.number()),
  })
    .index("by_team", ["team_id"])
    .index("by_scope_user", ["scope_user_id"])
    .index("by_bot_user", ["bot_user_id"])
    .index("by_conversation", ["conversation_id"]),

  // Maps an external comms channel (e.g. a Slack channel) to the anchor that
  // answers there, plus the credentials/config to post back as the bot. Kept
  // separate from `anchors` so one anchor can own several channels and so the
  // Slack adapter can resolve channel → anchor with a single indexed lookup.
  anchor_channels: defineTable({
    anchor_id: v.id("anchors"),
    // "codecast" binds an anchor to a chat channel INSIDE codecast. These rows are
    // an override, not the wiring: a chat channel with no row resolves to its
    // team's anchor through `anchors.by_team`, so mentioning the anchor works with
    // no setup step and no row written per channel that could drift.
    surface: v.union(v.literal("slack"), v.literal("codecast")),
    // Slack: the channel id (e.g. "C0123"). codecast: the chat_channels _id.
    // Unique per surface.
    channel_key: v.string(),
    // Slack workspace/team id, for multi-workspace installs.
    workspace_key: v.optional(v.string()),
    project_path: v.optional(v.string()), // override the anchor's cwd for this channel
    created_at: v.number(),
  })
    .index("by_anchor", ["anchor_id"])
    .index("by_surface_channel", ["surface", "channel_key"])
    // Channel ids are only unique WITHIN a workspace, so multi-workspace routing
    // resolves on (surface, workspace, channel).
    .index("by_workspace_channel", ["surface", "workspace_key", "channel_key"]),

  ...orgTables,

  // Large per-conversation blobs that no LIST ever renders, keyed off the hot
  // doc so the inbox scan (which reads every candidate doc in full, on every
  // recompute) never pays for them. Same rationale as conversation_git_diffs.
  conversation_context: defineTable({
    conversation_id: v.id("conversations"),
    // StableContextData JSON snapshot — see conversations.stable_context
    // (legacy location) and recordStableContext.
    stable_context: v.optional(v.string()),
    updated_at: v.number(),
  }).index("by_conversation_id", ["conversation_id"]),

  conversation_git_diffs: defineTable({
    conversation_id: v.id("conversations"),
    git_diff: v.optional(v.string()),
    git_diff_staged: v.optional(v.string()),
    // `git status` text captured at session start. Lives here, not on the
    // conversation doc, for the same reason as the diffs: the inbox scan reads
    // every candidate doc in full and never renders this.
    git_status: v.optional(v.string()),
    updated_at: v.number(),
  }).index("by_conversation_id", ["conversation_id"]),

  public_conversations: defineTable({
    conversation_id: v.id("conversations"),
    user_id: v.id("users"),
    title: v.string(),
    description: v.optional(v.string()),
    tags: v.optional(v.array(v.string())),
    preview_text: v.string(),
    agent_type: v.string(),
    message_count: v.number(),
    created_at: v.number(),
    view_count: v.number(),
  }),

  messages: defineTable({
    conversation_id: v.id("conversations"),
    from_user_id: v.optional(v.id("users")),
    message_uuid: v.optional(v.string()),
    // Source ordering prevents an older durable retry from overwriting a newer
    // projection of the same logical message. Legacy clients omit both fields.
    source_device_id: v.optional(v.string()),
    source_revision: v.optional(v.number()),
    // Conversation-scoped server watermark at which this row last changed.
    transcript_revision: v.optional(v.number()),
    role: v.union(
      v.literal("user"),
      v.literal("assistant"),
      v.literal("system"),
      v.literal("tool")
    ),
    content: v.optional(v.string()),
    encrypted_content: v.optional(v.string()),
    is_encrypted: v.optional(v.boolean()),
    thinking: v.optional(v.string()),
    // A hosted message's thinking signature lives in message_thinking, and its
    // unredacted tool call arguments in message_tool_inputs (hostedReplay.ts).
    tool_calls: v.optional(v.array(v.object({
      id: v.string(),
      name: v.string(),
      input: v.string(),
    }))),
    tool_results: v.optional(v.array(v.object({
      tool_use_id: v.string(),
      content: v.string(),
      is_error: v.optional(v.boolean()),
    }))),
    images: v.optional(v.array(v.object({
      media_type: v.string(),
      data: v.optional(v.string()),
      storage_id: v.optional(v.id("_storage")),
      tool_use_id: v.optional(v.string()),
    }))),
    // Files the agent handed to the human with SendUserFile. Separate from
    // images because these are DELIVERIES, not screenshots the agent looked at:
    // each one is a document the person is meant to open, so it carries its own
    // name, size and caption, and the client renders a card, not a picture. A
    // row with `error` and no storage_id is a delivery that could not be
    // carried (too large, gone, upload failed) — kept, so the card can say so.
    files: v.optional(v.array(v.object({
      name: v.string(),
      media_type: v.string(),
      size: v.optional(v.number()),
      storage_id: v.optional(v.id("_storage")),
      tool_use_id: v.optional(v.string()),
      caption: v.optional(v.string()),
      display: v.optional(v.string()),
      error: v.optional(v.string()),
    }))),
    subtype: v.optional(v.string()),
    client_id: v.optional(v.string()),
    // Model that generated this assistant turn (from the agent transcript),
    // e.g. "claude-opus-4-8". Conversations can switch models mid-stream, so
    // this is per-message; conversations.model is only the last-known value.
    model: v.optional(v.string()),
    timestamp: v.number(),
    // On a compaction summary written ahead of its compaction: when it was
    // written. `timestamp` is where it was inserted; the rows between are not
    // in the summary, so a rebuilt transcript keeps them (cli jsonlGenerator).
    covers_until: v.optional(v.number()),
    tokens_used: v.optional(v.number()),
    usage: v.optional(v.object({
      input_tokens: v.number(),
      output_tokens: v.number(),
      cache_creation_input_tokens: v.optional(v.number()),
      cache_read_input_tokens: v.optional(v.number()),
    })),
    embedding: v.optional(v.array(v.float64())),
    // True on a row the message navigator lists (isNavigableUserMessage),
    // absent otherwise. Written at every insert and patch through
    // navPromptField/navPromptPatch, so getUserMessages reads prompts off
    // by_conversation_nav_prompt instead of scanning the user-role range,
    // which is mostly tool results.
    nav_prompt: v.optional(v.literal(true)),
  })
    .index("by_conversation_timestamp", ["conversation_id", "timestamp"])
    .index("by_conversation_uuid", ["conversation_id", "message_uuid"])
    .index("by_conversation_client_id", ["conversation_id", "client_id"])
    .index("by_message_uuid", ["message_uuid"])
    .index("by_timestamp", ["timestamp"])
    .index("by_conversation_role_timestamp", ["conversation_id", "role", "timestamp"])
    .index("by_conversation_nav_prompt", ["conversation_id", "nav_prompt", "timestamp"])
    .searchIndex("search_content_v2", {
      searchField: "content",
      filterFields: ["conversation_id"],
    }),

  // Recent-window mirror of message text for content search (see
  // searchMirror.ts). search_content_v2 above scans its whole posting list per
  // term across every message ever written, so common tokens exceed the query
  // budget; this table holds only the trailing window, making the scan small
  // by construction. Rows are created solely by the searchMirror cron walker;
  // a rewrite or delete of the message updates or drops its row.
  message_search_recent: defineTable({
    message_id: v.id("messages"),
    conversation_id: v.id("conversations"),
    role: v.union(
      v.literal("user"),
      v.literal("assistant"),
      v.literal("system"),
      v.literal("tool")
    ),
    content: v.string(),
    timestamp: v.number(),
    tool_calls_count: v.optional(v.number()),
    tool_results_count: v.optional(v.number()),
    // _creationTime of the SOURCE message — the window/GC axis. Distinct from
    // `timestamp` (client event time): imported old transcripts get fresh
    // creation times and should be searchable, not instantly GC'd.
    source_created_at: v.number(),
    // Owner/team of the conversation at mirror time, for SCOPED search
    // lookups (fetchMessageSearchPool): the global BM25 pool truncates at 512
    // rows BEFORE visibility filtering, so one user's term-heavy private
    // sessions can starve everyone else's hits out of the pool entirely.
    // Scoped lookups make the caller's own (and their teams') rows immune to
    // that flood. Stamps are snapshots — visibility is still enforced
    // post-pool against the live conversation doc, so a stale team_id costs
    // recall only, never leaks.
    user_id: v.optional(v.id("users")),
    team_id: v.optional(v.id("teams")),
  })
    .index("by_message_id", ["message_id"])
    .index("by_source_created_at", ["source_created_at"])
    // "_r2" because renaming a search index is convex's drop-and-rebuild: the
    // original "search_content" segment set was damaged beyond compaction
    // (2026-08-10 mass-patch incident — a segment blob went missing and the
    // TextCompactor crash-looped on it). Prod no longer carries the original
    // index — do NOT re-declare it (that re-creates it and forces a ~636k-doc
    // backfill).
    .searchIndex("search_content_r2", {
      searchField: "content",
      filterFields: ["conversation_id", "team_id", "user_id"],
    }),

  // Single row: the searchMirror walker's watermark. `cursor` = _creationTime
  // of the last mirrored message. Patched EVERY cron tick — nothing that a
  // subscribed query reads may live here (reactivity: reading this row would
  // re-run every open search each tick).
  search_mirror_state: defineTable({
    cursor: v.number(),
    // The fresh walk's position (searchMirror.ts): new messages are copied
    // seconds after they land, ahead of the settle walk at `cursor`.
    fresh_cursor: v.optional(v.number()),
    updated_at: v.number(),
  }),

  // Singleton: _creationTime position of the daemon_logs retention sweep
  // (advanceLogPrune). Same pattern and same reactivity warning as
  // search_mirror_state above — patched on every prune tick, so no subscribed
  // query may read it.
  log_prune_state: defineTable({
    cursor: v.number(),
    // Accounts the sweep has stepped over because their logs are being kept, each with the timestamp of its oldest kept
    // line: once an account is off the list, the purge starts again from there and then drops the entry.
    kept: v.optional(v.array(v.object({ user_id: v.id("users"), from: v.number() }))),
    updated_at: v.number(),
  }),

  // Single row, read by fetchMessageSearchPool: is the mirror serveable? The
  // walker writes it ONLY when liveness transitions (with hysteresis), so open
  // search subscriptions stay stable across cron ticks.
  search_mirror_live: defineTable({
    live: v.boolean(),
  }),

  // What one silent state correction replaced, so a whole run of them can be
  // undone (idleSummary.correctSettle; modelOutageBackfill `undoChecks`).
  settle_corrections: defineTable({
    conversation_id: v.id("conversations"),
    /** The run that wrote it: when it started. */
    run: v.number(),
    /** The session's updated_at at the write; a session that moved on since is left alone. */
    updated_at: v.number(),
    /** Each field written, as [before, after]; null stands for absent. */
    fields: v.record(v.string(), v.array(v.any())),
    viewers: v.array(v.object({ id: v.id("session_viewer_triage"), fields: v.record(v.string(), v.array(v.any())) })),
    was_waiting: v.boolean(),
    now_waiting: v.boolean(),
  })
    .index("by_run", ["run"])
    .index("by_conversation", ["conversation_id"]),

  // Story & Summary densities. Both are chunked first-person retellings cached
  // as JSON. `story` is an array of beats (each spans several turns); `summary`
  // is a coarser array of phases built by grouping the beats. Each level tracks
  // the message_count it was built at so the client knows when to regenerate.
  // Kept out of the conversations table so list queries don't carry the markdown.
  conversation_summaries: defineTable({
    conversation_id: v.id("conversations"),
    story: v.optional(v.string()),
    summary: v.optional(v.string()),
    story_message_count: v.optional(v.number()),
    summary_message_count: v.optional(v.number()),
    // Legacy field from the first (per-conversation single-summary) design.
    // Tolerated so old rows validate; superseded by the per-level counts above.
    message_count: v.optional(v.number()),
    generated_at: v.number(),
    model: v.optional(v.string()),
  }).index("by_conversation_id", ["conversation_id"]),

  bookmarks: defineTable({
    user_id: v.id("users"),
    conversation_id: v.id("conversations"),
    message_id: v.id("messages"),
    name: v.optional(v.string()),
    note: v.optional(v.string()),
    created_at: v.number(),
  })
    .index("by_user_id", ["user_id"])
    .index("by_user_conversation", ["user_id", "conversation_id"])
    .index("by_message_id", ["message_id"])
    .index("by_user_name", ["user_id", "name"]),

  // Manual session buckets: personal, lightweight named groups for organizing
  // inbox sessions by workstream. Purely attention-organization for the human —
  // orthogonal to plans (which carry agent-facing context). Archive = archived_at
  // set; rows are never hard-deleted so the delta sync cache converges.
  inbox_buckets: defineTable({
    user_id: v.id("users"),
    name: v.string(),
    color: v.optional(v.string()),
    sort_order: v.optional(v.number()),
    archived_at: v.optional(v.number()),
    created_at: v.number(),
    updated_at: v.number(),
  }).index("by_user_id", ["user_id"]),

  // One row per (user, conversation): exclusive bucket membership. Unassign sets
  // bucket_id null (delta-friendly tombstone) rather than deleting the row, so
  // every change reaches clients as an upsert. Kept off the conversation row on
  // purpose: conversations are hot, shared docs; filing is per-user and cold.
  bucket_assignments: defineTable({
    user_id: v.id("users"),
    conversation_id: v.id("conversations"),
    bucket_id: v.optional(v.id("inbox_buckets")),
    updated_at: v.number(),
  })
    .index("by_user_id", ["user_id"])
    .index("by_user_conversation", ["user_id", "conversation_id"]),

  // One row per (user, conversation): where the viewer's attention stopped.
  // Same reasoning as bucket_assignments above — conversations are hot shared
  // docs, a read mark is per-user and cold, so it lives off the row and ships
  // on its own query.
  //
  // Unread is DERIVED, never stored: acknowledged_at < conversations.updated_at.
  // That is the same "a stamp any later activity silently expires" contract as
  // inbox_rest_at (see userRestOf), which is what makes an agent re-reporting
  // the same state free — nothing bumps updated_at — while a real new turn
  // re-lights the card. Every replica re-derives from the same two numbers, so
  // web, mobile and the CLI cannot disagree.
  //
  // No `workspace` key: a read mark is never shared, so user_id IS the access
  // (the same choice thread_reads, bucket_assignments and bookmarks make).
  session_reads: defineTable({
    user_id: v.id("users"),
    conversation_id: v.id("conversations"),
    // Forward-only. Written only while the conversation is the active view
    // under page presence (see useAckActiveConversation).
    acknowledged_at: v.number(),
    // The manual "mark unread" gesture: unread whatever the stamps say, until
    // the next presence ack clears it.
    manual_unread: v.optional(v.boolean()),
    updated_at: v.number(),
  })
    // Newest-touched first: the client carries a bounded window of marks, and
    // the ones it needs are the sessions it has looked at most recently.
    .index("by_user_updated", ["user_id", "updated_at"])
    .index("by_user_conversation", ["user_id", "conversation_id"]),

  decisions: defineTable({
    user_id: v.id("users"),
    team_id: v.optional(v.id("teams")),
    // ACCESS axis — see tasks.workspace.
    workspace: v.optional(v.string()),
    project_path: v.optional(v.string()),
    title: v.string(),
    rationale: v.string(),
    alternatives: v.optional(v.array(v.string())),
    session_id: v.optional(v.string()),
    conversation_id: v.optional(v.id("conversations")),
    message_index: v.optional(v.number()),
    tags: v.optional(v.array(v.string())),
    // The repository the decision governs ("owner/name", getRepoKeyFromRemote)
    // and the paths in it, repo-relative files or directories ending in "/".
    // `cast decisions --touching` matches a diff against these, so a reviewer
    // finds the decisions a change could break.
    repo: v.optional(v.string()),
    files: v.optional(v.array(v.string())),
    // A later decision that reversed this one. A superseded decision binds
    // nothing; it stays for the history.
    superseded_by: v.optional(v.id("decisions")),
    // "automatic" when consolidated from a session insight (projectMemory.ts);
    // absent when a person or agent recorded it with `cast decisions add`.
    source: v.optional(v.literal("automatic")),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_user_id", ["user_id"])
    .index("by_team_id", ["team_id"])
    .index("by_workspace", ["workspace"])
    .searchIndex("search_decisions_v2", {
      searchField: "title",
      filterFields: ["user_id", "project_path"],
    }),

  patterns: defineTable({
    user_id: v.id("users"),
    team_id: v.optional(v.id("teams")),
    // ACCESS axis — see tasks.workspace.
    workspace: v.optional(v.string()),
    name: v.string(),
    description: v.string(),
    content: v.string(),
    source_session_id: v.optional(v.string()),
    source_conversation_id: v.optional(v.id("conversations")),
    source_range: v.optional(v.string()),
    tags: v.optional(v.array(v.string())),
    usage_count: v.number(),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_user_id", ["user_id"])
    .index("by_user_name", ["user_id", "name"])
    .index("by_team_id", ["team_id"])
    .index("by_workspace", ["workspace"])
    .searchIndex("search_patterns_v2", {
      searchField: "name",
      filterFields: ["user_id"],
    }),

  file_touches: defineTable({
    conversation_id: v.id("conversations"),
    user_id: v.id("users"),
    file_path: v.string(),
    operation: v.union(
      v.literal("read"),
      v.literal("edit"),
      v.literal("write"),
      v.literal("delete"),
      v.literal("glob"),
      v.literal("grep")
    ),
    line_range: v.optional(v.string()),
    message_index: v.number(),
    timestamp: v.number(),
  })
    .index("by_conversation", ["conversation_id"])
    .index("by_user_file", ["user_id", "file_path"]),

  // History: conversation comments written before 2026-11-03. Nothing writes
  // this table; every comment, these included, is read and written through
  // its review_comments row (commentStore.ts).
  comments: defineTable({
    conversation_id: v.id("conversations"),
    message_id: v.optional(v.id("messages")),
    user_id: v.id("users"),
    content: v.string(),
    parent_comment_id: v.optional(v.id("comments")),
    created_at: v.number(),
    github_comment_id: v.optional(v.number()),
    pr_id: v.optional(v.id("pull_requests")),
    file_path: v.optional(v.string()),
    line_number: v.optional(v.number()),
    // The commented line's text with two lines of context, to find it again
    // after the code moves (shared/comments/codeAnchor.ts).
    anchor_lines: v.optional(codeAnchorValidator),
    // Agent-reply comments: an opt-in "ask the agent to reply" spawns a hidden
    // fork whose answer is mirrored back into this comment. author_kind="agent"
    // renders it as the agent; agent_status tracks the reply lifecycle; the fork
    // it came from is recorded for traceability.
    author_kind: v.optional(v.union(v.literal("user"), v.literal("agent"))),
    agent_status: v.optional(v.union(
      v.literal("thinking"),
      v.literal("streaming"),
      v.literal("done"),
      v.literal("error"),
    )),
    fork_conversation_id: v.optional(v.id("conversations")),
    // Thread resolution (GitHub-style). Stamped on EVERY comment of a thread
    // when resolved, so "open" is simply "has an unstamped comment" — a reply
    // posted after resolution reopens the thread with no root bookkeeping.
    resolved_at: v.optional(v.number()),
    resolved_by: v.optional(v.id("users")),
    // Client-generated id for the optimistic store flow: the inboxStore stub
    // carries it as altKey so the synced server row supersedes the stub, and the
    // server dedups on it so a dispatch-outbox retry can't double-insert.
    client_id: v.optional(v.string()),
  })
    .index("by_conversation_id", ["conversation_id"])
    .index("by_user_id", ["user_id"]),

  // Retired: no function reads or writes it. Kept until confirmed empty.
  public_comments: defineTable({
    conversation_id: v.id("conversations"),
    user_id: v.id("users"),
    content: v.string(),
    parent_comment_id: v.optional(v.id("public_comments")),
    created_at: v.number(),
  })
    .index("by_conversation_id", ["conversation_id"]),

  sync_cursors: defineTable({
    user_id: v.id("users"),
    file_path_hash: v.string(),
    last_position: v.number(),
    last_synced_at: v.number(),
  })
    .index("by_user_id", ["user_id"]),

  rate_limits: defineTable({
    user_id: v.id("users"),
    endpoint: v.string(),
    window_start: v.number(),
    request_count: v.number(),
  })
    .index("by_user_endpoint", ["user_id", "endpoint"]),

  api_tokens: defineTable({
    user_id: v.id("users"),
    token_hash: v.string(),
    name: v.string(),
    created_at: v.number(),
    last_used_at: v.number(),
    expires_at: v.optional(v.number()),
    // The machine this token was minted for. OPTIONAL, and the optionality is
    // the migration: every token already in the wild carries none and keeps
    // authenticating from anywhere, exactly as before. Only a token that names a
    // device is checked against the device presenting it, so a token lifted off
    // one machine stops working on another WITHOUT a backfill and without
    // logging anybody out.
    //
    // Enforced in verifyApiToken, which stays a pure read — see the comment
    // there. Binding is a comparison, not a write.
    device_id: v.optional(v.string()),
  })
    .index("by_user_id", ["user_id"])
    .index("by_token_hash", ["token_hash"]),

  // Server-relayed `cast auth` handoffs for CLIs the browser can't reach over
  // 127.0.0.1 (SSH / remote machines). The web page deposits the minted token
  // keyed by a hash of the CLI's one-time nonce; the CLI polls /cli/claim-auth
  // and the row is deleted on first claim. Rows are transient: claimed within
  // minutes or swept (token revoked) by the cleanup cron.
  cli_auth_requests: defineTable({
    nonce_hash: v.string(),
    user_id: v.id("users"),
    token: v.string(),
    device_name: v.string(),
    created_at: v.number(),
  })
    .index("by_nonce_hash", ["nonce_hash"])
    .index("by_created_at", ["created_at"]),

  // `cast auth` requests the CLI registered before opening the browser
  // (POST /cli/auth-request). The Authorize page shows these server-recorded
  // facts instead of URL text, a deposit for a registered nonce is accepted
  // once and only while fresh, and the relay hands the token only to a claim
  // carrying the verifier whose hash is stored here (convex/cliAuth.ts).
  cli_auth_registrations: defineTable({
    nonce_hash: v.string(),
    verifier_hash: v.string(),
    device_name: v.string(),
    device_id: v.optional(v.string()),
    ip: v.string(),
    country: v.optional(v.string()),
    user_agent: v.optional(v.string()),
    created_at: v.number(),
    authorized_at: v.optional(v.number()),
  })
    .index("by_nonce_hash", ["nonce_hash"])
    .index("by_created_at", ["created_at"]),

  pending_messages: defineTable({
    conversation_id: v.id("conversations"),
    kill_generation: v.optional(v.number()),
    from_user_id: v.id("users"),
    // The user who OWNS the target conversation — i.e. whose daemon delivers this message.
    // For a self-send (the common case) this equals from_user_id; for a team send (one user
    // messaging a teammate's session) it's the teammate. Delivery, claiming, and status writes
    // route on owner; cancel/retry/status-read and failure notifications route on the sender.
    // Optional only for backward compat with rows created before this field existed (backfilled
    // to from_user_id, which they're equal to); enqueuePendingMessage always sets it on new rows.
    owner_user_id: v.optional(v.id("users")),
    // The device that delivers this row: its conversation's owner_device_id, or "none" for an unowned conversation.
    // Stamped as it is queued (pendingMessageWrites.ts) and again when the conversation changes device or the row is
    // carried to another one (lib/queueWait.ts). A daemon reads its own rows through it before any other device's, since
    // the account's 500 oldest rows read whole let one device's stuck backlog hide every other device's messages
    // (Dec 1). A hint for the read only: the live conversation decides who delivers. Unset on rows from before it.
    target_device_id: v.optional(v.string()),
    // The sender's own conversation, captured so the cron can tell the sending session when a
    // cross-user message can't be delivered (the "remote not responding" feedback path).
    from_conversation_id: v.optional(v.id("conversations")),
    // Set once when the sender has been told this cross-user message is stuck — keeps the cron
    // from notifying repeatedly.
    sender_notified_at: v.optional(v.number()),
    // The receipt that told the sender, so a later state (stuck, then unconfirmed) rewrites it
    // while it is still queued instead of stacking a second receipt.
    sender_notice_id: v.optional(v.id("pending_messages")),
    content: v.string(),
    image_storage_id: v.optional(v.id("_storage")),
    image_storage_ids: v.optional(v.array(v.id("_storage"))),
    client_id: v.optional(v.string()),
    // Who initiated the send. Absent = a person (web composer, cast send, team
    // send) — those clear dismissed/stashed/killed so the session resurfaces.
    // "scheduler" = the daemon's task scheduler firing a `cast trigger`
    // injection: a machine wake must not override the user's stash (stash =
    // "keep working out of my sight"), so enqueue skips the stash-clear.
    origin: v.optional(v.literal("scheduler")),
    // A person wrote this (enqueuePendingMessage.human). Kept on the row so
    // the echo can tell a person's message from one a program queued in
    // their name (a spawn brief, an account-switch "continue").
    human: v.optional(v.boolean()),
    // "composer": a signed-in person sent this from the web or phone composer
    // (a session login, never an API token). Server-set at those sends only;
    // absent reads as a program (lib/messageProvenance.ts). Unlike `human`,
    // no caller can declare it.
    channel: v.optional(v.literal("composer")),
    // With channel "composer": the words the person typed in the box, before
    // the composer folded in quotes, mention context or attachments. The part
    // of the message that is theirs (lib/messageProvenance.typedPart).
    typed_text: v.optional(v.string()),
    // Codecast's own "continue" to a stopped session, or the switch that would prove it one
    // (pendingMessageWrites.ts isCodecastResume). Server-set; no caller can declare it.
    codecast_resume: v.optional(v.union(v.literal(true), v.id("daemon_commands"))),
    status: v.union(
      v.literal("pending"),
      v.literal("injected"),
      v.literal("delivered"),
      v.literal("failed"),
      v.literal("undeliverable"),
      // User-initiated terminal state. The only way to stop the always-on retry loop short of
      // delivery — the daemon's getPendingMessages never returns it and the healer never revives it.
      v.literal("cancelled"),
      // A person's message into a role's standing session, parked until the
      // wake rail's flush folds it into one frame and releases it as
      // "pending" (org-roles-standing.md T3). The daemon polls and the retry
      // cron read "pending" only, so a held row waits for free; cancel and
      // kill still terminalize it.
      v.literal("held")
    ),
    created_at: v.number(),
    // When a row that was held, stopped or moved from another session became
    // deliverable. Absent = created_at. How long it has waited on its machine
    // counts from here (lib/queueWait.ts).
    deliverable_at: v.optional(v.number()),
    // Place in the conversation's queue when someone moved it (reorderQueued).
    // Absent = created_at. Every reader that takes "the oldest row" orders by
    // queueOrder(row), so a reorder changes what the session takes next.
    queue_at: v.optional(v.number()),
    // Set on a row folded into another by mergeQueued (status "cancelled"):
    // its words go out as a part of that row's joint turn.
    merged_into: v.optional(v.id("pending_messages")),
    // Stop and send: parked as "held" until the turn it stopped has ended,
    // then released (releaseQueuedRows). Ordinary sends never release these.
    queued: v.optional(v.boolean()),
    // Work a session handed another out of sight (enqueuePendingMessage.quiet): a hidden
    // stash survives it, and survives its risk resend too (executionBindings), which reads it here.
    quiet: v.optional(v.boolean()),
    // A "continue" the server sent itself, from recovery or a continue of every stopped session, never one a person
    // typed. A machine that becomes one kept for its records does not wake for it: it is parked as "held" until that
    // ends (lib/recordsHold.ts).
    recovery: v.optional(v.boolean()),
    delivered_at: v.optional(v.number()),
    // The transcript message this row's echo produced. Stamped when the echo
    // adopts the row (content rewrite, client_id, images, from_user_id),
    // guaranteeing each row is adopted at most once — an identical later send
    // can never re-match an already-echoed row.
    echo_message_id: v.optional(v.id("messages")),
    retry_count: v.number(),
    // Stamped by the daemon once it has SEEN its paste in the composer and the
    // Enter accepted. "injected" alone is the pre-paste mark; paste_verified_at
    // distinguishes a paste that reached the pane (so the healer fails it as
    // unconfirmed rather than re-pasting blindly, and a later echoed send can
    // flag it bypassed) from an attempt that died before pasting. Real delivery
    // is settled only by the transcript echo (never by an agent status report).
    paste_verified_at: v.optional(v.number()),
    // When the stuck-message healer re-pended this row for a session with no
    // live process, so the daemon would resume it. Set once: a row is revived
    // that way at most one time (see planDeadSessionRevive).
    dead_session_revived_at: v.optional(v.number()),
    // When a daemon was last let at this row (claimPendingMessageForDaemon);
    // cleared when the row goes back to the queue.
    claimed_at: v.optional(v.number()),
    // The earlier seat a row at a role's current one was sent to: carried over
    // with the seat (carrySeat), or sent there since (successorSeatOf).
    moved_from_conversation_id: v.optional(v.id("conversations")),
    // Present only after a conversation crosses the fenced-execution gate.
    // Legacy columns remain as a UI/backward-compatible projection, but legacy
    // daemon endpoints reject these rows. Convex assigns all four values in the
    // enqueue transaction; clients never mint ordering or delivery authority.
    delivery_protocol_version: v.optional(v.number()),
    delivery_id: v.optional(v.string()),
    conversation_sequence: v.optional(v.number()),
    execution_epoch: v.optional(v.number()),
    delivery_status: v.optional(v.union(
      v.literal("pending"),
      v.literal("claimed"),
      v.literal("delivery-started"),
      v.literal("delivered"),
      v.literal("rejected"),
      v.literal("cancelled-by-supersession"),
      v.literal("correlated-delivered"),
      v.literal("ambiguous"),
      v.literal("abandoned-ambiguous"),
    )),
    active_delivery_attempt_id: v.optional(v.id("delivery_attempts")),
    delivery_disposition_reason: v.optional(v.string()),
    // The terminal rows the daemon read when it held this message for a
    // dialog, so the person deciding what to do sees what it saw. Set and
    // cleared together with delivery_disposition_reason.
    delivery_hold_screen: v.optional(v.string()),
    // The status an automatic "continue" had when the healer closed it for age.
    expired_from: v.optional(v.string()),
    // The person chose "Send anyway" on a held message: the next delivery
    // types it past the dialog check, once.
    delivery_force: v.optional(v.boolean()),
    // When a person explicitly clicked Resend on an unconfirmed row: lets the
    // daemon bypass local dedup and reconcile/release a stale receipt against
    // the transcript (honored once per stamp, never stamped on still-pending rows).
    user_retried_at: v.optional(v.number()),
    // Explicit risk-bearing resend provenance. The original delivery remains
    // terminal abandoned-ambiguous; content is copied into a new logical
    // delivery with a new client/delivery id and sequence.
    resend_of_delivery_id: v.optional(v.string()),
  })
    .index("by_conversation_id", ["conversation_id"])
    // The rows a session's queue held around a moment (originator.queuedNear): a terminal line's words checked
    // against what the queue sent then, without reading a long-lived session's whole queue.
    .index("by_conversation_created", ["conversation_id", "created_at"])
    .index("by_conversation_status", ["conversation_id", "status"])
    .index("by_conversation_status_queue", ["conversation_id", "status", "queue_at", "created_at"])
    .index("by_conversation_status_kill_generation", ["conversation_id", "status", "kill_generation"])
    .index("by_conversation_status_delivered", ["conversation_id", "status", "delivered_at"])
    .index("by_conversation_sender_status", ["conversation_id", "from_user_id", "status"])
    .index("by_user_status", ["from_user_id", "status"])
    // A person's newest messages whatever their status, sent and received (sessionThreads.listSessionThreads).
    .index("by_user_created", ["from_user_id", "created_at"])
    .index("by_owner_created", ["owner_user_id", "created_at"])
    // The daemon polls by the TARGET owner, not the sender: a teammate's message lands in the right daemon's queue.
    .index("by_owner_status", ["owner_user_id", "status"])
    .index("by_owner_status_device", ["owner_user_id", "status", "target_device_id"])
    .index("by_owner_status_device_conversation", ["owner_user_id", "status", "target_device_id", "conversation_id"])
    .index("by_owner_status_device_human", ["owner_user_id", "status", "target_device_id", "human"])
    // The retryStuckMessages cron reads only the handful of non-terminal rows: a scan of the whole table conflicts
    // with every addMessages pending-write (OCC stampede, 60s sync timeouts).
    .index("by_status", ["status"])
    .index("by_conversation_sequence", ["conversation_id", "conversation_sequence"])
    .index("by_conversation_client_id", ["conversation_id", "client_id"])
    // `cast send --status`: one sender's sends into one target, newest first.
    .index("by_from_conversation", ["from_conversation_id", "conversation_id"])
    .index("by_from_moved", ["from_conversation_id", "moved_from_conversation_id"]),

  // One authoritative ordering/fencing row per conversation. Convex OCC on
  // this row serializes enqueue, delivery-slot acquisition, terminal-prefix
  // advancement, and epoch activation. There is deliberately one slot for the
  // whole conversation rather than one slot per epoch.
  conversation_execution_heads: defineTable({
    conversation_id: v.id("conversations"),
    owner_user_id: v.id("users"),
    protocol_state: v.union(v.literal("legacy-quiescing"), v.literal("fenced")),
    protocol_version: v.number(),
    current_epoch: v.optional(v.number()),
    pending_epoch: v.optional(v.number()),
    admission_epoch: v.optional(v.number()),
    next_conversation_sequence: v.number(),
    next_nonterminal_sequence: v.number(),
    pending_policy: v.optional(v.union(
      v.literal("drain-current"),
      v.literal("cancel-unstarted"),
    )),
    pending_requested_at_sequence: v.optional(v.number()),
    cancelled_through_sequence: v.optional(v.number()),
    // Browser/session-authenticated product intent. The browser can request a
    // restart or a model/effort reconfiguration, but it never names effect
    // authority (device/boot/runtime/operation/capabilities). Those fields are
    // derived here from the current binding and consumed by the daemon's
    // separate API-token-only successor proposal.
    successor_intent: v.optional(v.object({
      intent_id: v.string(),
      requested_by_user_id: v.id("users"),
      expected_current_epoch: v.number(),
      kind: v.union(v.literal("restart"), v.literal("reconfigure")),
      policy: v.union(v.literal("drain-current"), v.literal("cancel-unstarted")),
      requested_model_option: v.optional(v.string()),
      requested_effort_option: v.optional(v.string()),
      requested_agent: v.union(
        v.literal("claude"),
        v.literal("codex"),
        v.literal("cursor"),
        v.literal("gemini"),
        v.literal("opencode"),
        v.literal("pi"),
        v.literal("grok"),
        v.literal("muse"),
        v.literal("antigravity"),
      ),
      transport: v.union(v.literal("tmux"), v.literal("app-server"), v.literal("external")),
      project_path: v.string(),
      isolation: v.optional(v.object({
        sandbox: v.optional(v.union(
          v.literal("read-only"),
          v.literal("workspace-write"),
          v.literal("danger-full-access"),
        )),
        approval_policy: v.optional(v.union(
          v.literal("untrusted"),
          v.literal("on-failure"),
          v.literal("on-request"),
          v.literal("never"),
        )),
        isolated: v.optional(v.boolean()),
        worktree_name: v.optional(v.string()),
      })),
      configuration_revision: v.number(),
      model: v.optional(v.string()),
      effort: v.optional(v.string()),
      owner_device_id: v.string(),
      protocol_version: v.number(),
      required_capabilities: v.array(v.union(
        v.literal("single-flight-binding"),
        v.literal("delivery-permit-v1"),
        v.literal("strict-agent-routing"),
        v.literal("runtime-inspection-v1"),
      )),
      status: v.union(v.literal("pending"), v.literal("consumed"), v.literal("activated")),
      successor_epoch: v.optional(v.number()),
      consumed_daemon_boot_id: v.optional(v.string()),
      created_at: v.number(),
      consumed_at: v.optional(v.number()),
      activated_at: v.optional(v.number()),
    })),
    active_delivery_attempt_id: v.optional(v.id("delivery_attempts")),
    active_delivery_state: v.optional(v.union(
      v.literal("claimed"),
      v.literal("delivery-started"),
      v.literal("ambiguous"),
    )),
    // The migration proof is exact to one device and one daemon incarnation;
    // device identity alone is not a worker fence.
    legacy_owner_device_id: v.optional(v.string()),
    legacy_daemon_boot_id: v.optional(v.string()),
    terminated_legacy_daemon_boot_id: v.optional(v.string()),
    replacement_daemon_boot_id: v.optional(v.string()),
    legacy_runtime_disposition: v.optional(v.union(
      v.literal("stopped"),
      v.literal("adopted"),
      v.literal("quarantined"),
    )),
    termination_evidence: v.optional(v.string()),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_conversation", ["conversation_id"])
    .index("by_owner_state", ["owner_user_id", "protocol_state"]),

  // Immutable target/configuration per epoch plus the durable startup CAS.
  // The device's CURRENT fenced-execution daemon boot, upserted at rail
  // startup. Cross-boot binding recovery is authorized only for this exact
  // boot: a claim from any other boot id (a dead boot's late-arriving request,
  // or a boot that never registered) stays rejected, so a restart can adopt
  // stranded bindings without a stale claimant ever stealing one back.
  execution_daemon_boots: defineTable({
    user_id: v.id("users"),
    owner_device_id: v.string(),
    daemon_boot_id: v.string(),
    registered_at: v.number(),
  }).index("by_user_device", ["user_id", "owner_device_id"]),

  // Ready-only fields are optional in storage and validated as a complete set
  // by executionBindings.publishReadyBinding before state becomes `ready`.
  execution_bindings: defineTable({
    conversation_id: v.id("conversations"),
    epoch: v.number(),
    owner_user_id: v.id("users"),
    owner_device_id: v.string(),
    daemon_boot_id: v.string(),
    requested_agent: v.union(
      v.literal("claude"),
      v.literal("codex"),
      v.literal("cursor"),
      v.literal("gemini"),
      v.literal("opencode"),
      v.literal("pi"),
      v.literal("grok"),
      v.literal("muse"),
      v.literal("antigravity"),
    ),
    transport: v.union(v.literal("tmux"), v.literal("app-server"), v.literal("external")),
    project_path: v.string(),
    isolation: v.optional(v.object({
      sandbox: v.optional(v.union(
        v.literal("read-only"),
        v.literal("workspace-write"),
        v.literal("danger-full-access"),
      )),
      approval_policy: v.optional(v.union(
        v.literal("untrusted"),
        v.literal("on-failure"),
        v.literal("on-request"),
        v.literal("never"),
      )),
      isolated: v.optional(v.boolean()),
      worktree_name: v.optional(v.string()),
    })),
    configuration_revision: v.number(),
    model: v.optional(v.string()),
    effort: v.optional(v.string()),
    protocol_version: v.number(),
    required_capabilities: v.array(v.union(
      v.literal("single-flight-binding"),
      v.literal("delivery-permit-v1"),
      v.literal("strict-agent-routing"),
      v.literal("runtime-inspection-v1"),
    )),
    state: v.union(
      v.literal("requested"),
      v.literal("starting"),
      v.literal("ready"),
      v.literal("start-failed-before-effect"),
      v.literal("start-ambiguous"),
      v.literal("stopped"),
      v.literal("quarantined"),
    ),
    operation_id: v.optional(v.string()),
    actual_agent: v.optional(v.union(
      v.literal("claude"),
      v.literal("codex"),
      v.literal("cursor"),
      v.literal("gemini"),
      v.literal("opencode"),
      v.literal("pi"),
      v.literal("grok"),
      v.literal("muse"),
      v.literal("antigravity"),
    )),
    runtime_id: v.optional(v.string()),
    handle: v.optional(v.string()),
    applied_configuration_revision: v.optional(v.number()),
    capabilities: v.optional(v.array(v.union(
      v.literal("single-flight-binding"),
      v.literal("delivery-permit-v1"),
      v.literal("strict-agent-routing"),
      v.literal("runtime-inspection-v1"),
    ))),
    failure_code: v.optional(v.string()),
    failure_message: v.optional(v.string()),
    failure_retryable: v.optional(v.boolean()),
    suspected_runtime_id: v.optional(v.string()),
    stopped_reason: v.optional(v.string()),
    // Evidence-bearing retirement of an epoch that never reached `ready`.
    // `no-runtime-proven` is safe only after inspection proves no external
    // runtime exists; `runtime-quarantined` retains the suspected runtime id.
    pre_ready_disposition: v.optional(v.union(
      v.literal("no-runtime-proven"),
      v.literal("runtime-quarantined"),
    )),
    disposition_evidence: v.optional(v.string()),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_conversation_epoch", ["conversation_id", "epoch"]),

  // Every retry gets a fresh attempt row; delivery_id and sequence stay stable.
  // An ambiguous attempt remains the conversation-global slot owner until an
  // explicit proof/recovery decision resolves it.
  delivery_attempts: defineTable({
    conversation_id: v.id("conversations"),
    message_id: v.id("pending_messages"),
    delivery_id: v.string(),
    conversation_sequence: v.number(),
    execution_epoch: v.number(),
    configuration_revision: v.number(),
    owner_user_id: v.id("users"),
    owner_device_id: v.string(),
    daemon_boot_id: v.string(),
    runtime_id: v.string(),
    state: v.union(
      v.literal("claimed"),
      v.literal("delivery-started"),
      v.literal("delivered"),
      v.literal("failed-before-effect"),
      v.literal("ambiguous"),
      v.literal("correlated-delivered"),
      v.literal("cancelled-by-supersession"),
      v.literal("abandoned-ambiguous"),
    ),
    failure_code: v.optional(v.string()),
    failure_message: v.optional(v.string()),
    external_delivery_id: v.optional(v.string()),
    resolution_evidence: v.optional(v.string()),
    claimed_at: v.number(),
    delivery_started_at: v.optional(v.number()),
    completed_at: v.optional(v.number()),
  })
    .index("by_conversation_sequence", ["conversation_id", "conversation_sequence"]),

  // One row per machine the user runs a codecast daemon on. The remote Mac is
  // just another device. device_id is a stable hash of ~/.codecast/.machine_key,
  // bound to the machine's hardware UUID so a disk-copied ~/.codecast (Migration
  // Assistant) mints a fresh id instead of impersonating the source machine
  // (see remote/device.ts). Per-device fields (local_project_roots) live here
  // rather than on the user doc, so multiple machines don't clobber each other.
  devices: defineTable({
    user_id: v.id("users"),
    device_id: v.string(),
    label: v.string(),
    platform: v.string(),
    // The machine's own hostname, heartbeat-reported. Distinct from `label`,
    // which is the daemon's own string (config device_label, else
    // "macOS - hostname") and is rewritten on every beat. A name a person
    // typed lives in display_name. The hostname is only ever a SUGGESTION
    // for ssh_host — never interpolated into a command on its own, because
    // a hostname is not necessarily a reachable ssh target.
    hostname: v.optional(v.string()),
    // The WSL distro the daemon runs in, heartbeat-reported; absent off WSL.
    wsl_distro: v.optional(v.string()),
    // How to reach this machine over SSH from elsewhere, e.g. "nose" or
    // "m1@1.2.3.4". User-set in Settings → Devices (never heartbeat-written):
    // an ssh alias resolves against the VIEWER's ~/.ssh/config, which no daemon
    // can know. Absent = no target, and the UI then refuses to hand out an
    // attach command it can't stand behind. Shell-safe by construction — see
    // sanitizeSshHost in devices.ts, which is what makes it safe to paste.
    ssh_host: v.optional(v.string()),
    // A name and icon a person set in Settings → Devices. Heartbeats never
    // write these: `label` is the daemon's string and the next beat would
    // clobber a rename stored there. Absent means the automatic name
    // (deviceDisplayName) and the platform glyph. `icon` is a team-icon
    // token; `icon_color` is a team-color token. Both are display only.
    display_name: v.optional(v.string()),
    icon: v.optional(v.string()),
    icon_color: v.optional(v.string()),
    last_seen: v.number(),
    // When a human last touched THIS machine's keyboard/mouse — computed
    // server-side as (heartbeat arrival − the daemon's reported input idle), so
    // daemon clock skew can't fake it. macOS-only (cli/inputIdle.ts); absent on
    // Linux/headless boxes, which therefore never read as "the user is here".
    // Consumed by pushRouter unless the user opted out of machine_wide_presence.
    last_input_at: v.optional(v.number()),
    status: v.optional(v.union(v.literal("online"), v.literal("offline"))),
    // Per-device daemon health, written on every beat: boot time, ms the event
    // loop was blocked in the last minute, and the sync backlog. The web derives
    // "restarted, catching up" / "under load" / "syncing N" PER MACHINE from
    // these — the user-doc twins are last-writer across machines, so with two
    // daemons alive one machine's trouble is masked by the other's beats.
    daemon_started_at: v.optional(v.number()),
    loop_freeze_ms: v.optional(v.number()),
    // The same measure over the trailing hour, plus the worst single freeze and
    // the stacks it was in. This is the loop freeze budget the daemonLogs cron
    // alerts on and the devices settings page shows. Rounded by the daemon (1h
    // to 5s, max to 1s) so a beat that changed nothing else does not rewrite
    // the row and churn the roster.
    loop_freeze_1h_ms: v.optional(v.number()),
    loop_freeze_max_ms: v.optional(v.number()),
    loop_freeze_top: v.optional(v.string()),
    // Debounce state for the aggregated "daemon overloaded" notification
    // (daemonLogs.checkDeviceLoopFreeze). One write per incident, not per tick.
    // Dropped once the hour total has stayed under the bar past
    // FREEZE_NOTIFY_COOLDOWN_MS, which is what lets the next real incident on
    // this machine announce itself. Not on the first dip: a machine hovering at
    // the bar crosses it every other tick, and clearing on the dip would let it
    // reset its own debounce and alert every ten minutes.
    freeze_notify_state: v.optional(v.object({
      last_notified_at: v.number(),
      // Hour total covered by that notification; only a HIGHER total is a fresh
      // incident worth announcing again.
      last_hour_ms: v.number(),
    })),
    pending_sync_count: v.optional(v.number()),
    oldest_pending_ms: v.optional(v.number()),
    pending_sync_messages: v.optional(v.number()),
    pending_sync_conversations: v.optional(v.number()),
    sync_no_progress_ms: v.optional(v.number()),
    is_remote: v.optional(v.boolean()),
    // Set when work was queued for a REMOTE device that is offline (a cloud
    // host that put itself to sleep). The configured server waker or a local
    // daemon boots the host; a heartbeat from the device itself clears it.
    // Never set for a local device — nothing can wake
    // a closed laptop.
    wake_requested_at: v.optional(v.number()),
    // Only recovery asked for that wake (cloudWake.requestDeviceWake), so a machine that becomes one kept for its records
    // takes it back (lib/recordsHold.ts). Says nothing without an outstanding wake.
    wake_for_recovery: v.optional(v.boolean()),
    cloud_wake: v.optional(v.object({
      request_at: v.number(),
      attempt: v.number(),
      next_attempt_at: v.number(),
      status: v.union(v.literal("pending"), v.literal("starting"), v.literal("awake"), v.literal("failed")),
      lease_token: v.optional(v.string()),
      lease_until: v.optional(v.number()),
      last_error: v.optional(v.string()),
      aws_request_id: v.optional(v.string()),
    })),
    local_project_roots: v.optional(v.array(v.string())),
    // The line checkouts this device offers (lib/lineSlotsValidator).
    line_slots: v.optional(lineSlotsValidator),
    // An operator's hold on this device's line slots (linePool.holdLine): its checkouts stay in the pool with no room,
    // whatever the heartbeat reports, for a machine that cannot finish a run (no Codex for Review) and cannot be reached.
    line_hold: v.optional(v.object({ why: v.string(), at: v.number() })),
    // The one job this machine is kept for (e.g. "Union line"), set by its owner in Settings → Machines or
    // `cast devices reserve`. Automatic placement never picks it (deviceRouting.pickOwnerDevice and every
    // other picker go through isReservedDevice): work reaches it only by name (a --device pick, a move, a
    // line slot, the owner's saved new-session default) or because it already runs there. The saved default
    // is the person's own word, so newSessionDefaults.defaultDeviceFor and web's intendedMachineId honor it
    // on a reserved machine on purpose. Absent means any work may land here.
    reserved_for: v.optional(v.string()),
    // When a change last failed to start here and moved to another machine (lib/anyMachine.ts).
    start_failed_at: v.optional(v.number()),
    // Read by nothing: no session is held back on a machine kept for its records (lib/recordsHold.ts). Here so rows
    // that still carry it validate; the next change of the reservation clears it.
    records_allow: v.optional(v.array(v.object({ conversation_id: v.id("conversations"), move: v.optional(v.boolean()) }))),
    // The session that leads the machine's reserved work (cast devices reserve --lead), set by its owner. Optional, and
    // no exception to anything yet: a machine reserved for its records takes no new work, its lead's included.
    lead_session_id: v.optional(v.id("conversations")),
    ...deviceStartQueueFields,
    // Git-plane health per repo with live sessions on this device (gitPlane.ts),
    // heartbeat-reported: is origin a real rendezvous URL, does fetch succeed,
    // how far HEAD sits from upstream. Metadata only — never file content or
    // credentials. Surfaces silent drift (a dead bundle origin, a repo weeks
    // behind) in the UI instead of during an incident.
    git_plane: v.optional(v.array(v.object({
      root: v.string(),
      origin: v.optional(v.string()),
      origin_ok: v.boolean(),
      fetch_ok: v.optional(v.boolean()),
      ahead: v.optional(v.number()),
      behind: v.optional(v.number()),
      branch: v.optional(v.string()),
      fetched_at: v.optional(v.number()),
      repaired_from: v.optional(v.string()),
      // Fetch fails with an auth error even via the device key: the machine
      // needs to be granted repo access (the devices page renders the grant card).
      needs_access: v.optional(v.boolean()),
      // Whether this machine may push there; absent means not known (pushCheck.ts).
      push_ok: v.optional(v.boolean()),
      // "device" when the per-device fallback git key is the identity in use.
      identity: v.optional(v.string()),
      error: v.optional(v.string()),
    }))),
    // The device's PUBLIC git key (ed25519), heartbeat-reported. Not a secret —
    // it exists precisely to be pasted into GitHub/GitLab to grant this machine
    // repo access. The private half never leaves the device.
    git_pubkey: v.optional(v.string()),
    // A cloud host's readiness from its own disk (heartbeat, only when it
    // changed), and its managing laptop's report (cloud.reportCloudHost).
    host_readiness: v.optional(hostReadinessValidator),
    cloud_host: v.optional(cloudHostReportValidator),
    // Autoscale with this host as the template (Settings > Machines): the
    // laptop that prepares a placement reads it (cloud.autoscalePolicies).
    routing_pool: v.optional(v.object({ team: v.id("teams"), name: v.string() })),
    ...poolGrowthFields,
    // Saved CC account profiles on this machine (names/emails/tiers only,
    // never tokens) — heartbeat-reported, drives the web account switcher.
    cc_accounts: v.optional(ccAccountsValidator),
    // DEPRECATED (2026-08-01): superseded by codex_accounts. Kept as v.any()
    // because prod rows still hold data and old daemons still send it; drop
    // once the field is cleared everywhere.
    codex_usage: v.optional(v.any()),
    // Saved Codex (ChatGPT) account profiles on this machine (names/emails/
    // plans/usage percentages, never tokens) — heartbeat-reported, same shape
    // as cc_accounts so the web renders both with one component set.
    codex_accounts: v.optional(ccAccountsValidator),
    // What keeps this machine from reading each cloud agent provider (no
    // sign-in, expired, turned off for the account: CloudAgentSetupBlock),
    // heartbeat-reported, so Settings does not call it connected.
    cloud_agent_blocks: v.optional(cloudAgentBlocksValidator),
    ...deviceHeartbeatFields,
    ...loginReportFields,
    // Auto-switch on usage limits: limit-parked sessions switch this machine to the best saved profile and revive,
    // retrying until unblocked or every account is spent. Legacy per-machine form of users.cc_recovery_mode
    // (read only while that is unset); the heartbeat never writes these.
    cc_auto_switch: v.optional(v.boolean()),
    // The agent CLIs installed on this machine (AgentClientId), heartbeat-reported.
    // Unset: not known (an older daemon, or no login PATH recorded there).
    agent_clis: v.optional(v.array(v.string())),
    // Same-account resume once the limit window resets (no switch). Only an
    // explicit true turns it on; unset is off (recoveryModeOf). Shares cc_auto_switch_state.
    cc_auto_continue: v.optional(v.boolean()),
    // Ask before changing accounts. When on, a limit that would trigger an
    // account switch instead records a PROPOSAL (cc_auto_switch_state
    // .last_decision, kind "propose") and leaves the sessions parked for the
    // human to approve from the park card — same-account resume still runs on
    // its own. Opt-in like every recovery mode: a machine that never chose
    // recovers nothing. Never both: setRecoveryMode keeps cc_auto_switch and
    // this mutually exclusive.
    cc_recovery_ask: v.optional(v.boolean()),
    cc_auto_switch_state: v.optional(ccAutoSwitchStateValidator),
    // When this machine's heartbeat last booked a switch-ahead check
    // (lib/hostRecovery.switchAheadSlot): at most one per two minutes.
    switch_ahead_at: v.optional(v.number()),
    // The in-flight browser sign-in round trip (web CTA → daemon `claude auth
    // login` → outcome). Web-set to pending; daemon-set to confirmed/rejected.
    cc_login_flow: v.optional(ccLoginFlowValidator),
    // The in-flight MCP server sign-in on this machine (convex/mcpLogin.ts).
    mcp_login_flow: v.optional(mcpLoginFlowValidator),
    // Deprecated rollout field. Per-session account tokens are always enabled;
    // retained while existing device rows and older clients still carry it.
    cc_session_tokens: v.optional(v.boolean()),
    // The in-flight mint round trip (web/daemon → `claude setup-token` →
    // outcome). Web-set or daemon-set to pending; daemon-set to the outcome.
    cc_mint_flow: v.optional(ccMintFlowValidator),
    // Installed agent-feature snippets (by slug) + stable mode on this machine
    // — heartbeat-reported, drives the web Settings page (per-device toggles).
    settings: v.optional(deviceSettingsValidator),
    // Launchable `provider/model` ids per dynamic client (opencode/pi) on this
    // machine — heartbeat-reported (hash-gated), drives the web model pickers.
    model_inventory: v.optional(modelInventoryValidator),
    // Claude provider ids and their allowlisted model metadata on this machine.
    // Optional and independently hash-gated; never credentials, URLs or paths.
    claude_profiles: v.optional(claudeProfileInventoryValidator),
    // The same for the saved Codex accounts a session can run under: ids and
    // model ids only, hash-gated apart from the Claude report.
    codex_profiles: v.optional(profileInventoryValidator),
    // The OpenCode profiles a session can run under: ids and model ids only, hash-gated apart from the others.
    opencode_profiles: v.optional(profileInventoryValidator),
    // What a person named, drew and colored each of those profiles (web-set,
    // by profile id; convex/claudeProfileLooks.ts). Never reported by a daemon.
    claude_profile_looks: v.optional(claudeProfileLooksValidator),
    // The same for the agents after Claude, by agent then profile id (Codex now,
    // OpenCode next); validated against that agent's own report on write.
    agent_profile_looks: v.optional(agentProfileLooksValidator),
    // The cast version this device's daemon runs, and a newer release it could
    // update to (absent when none), for the device page. Heartbeat-written.
    cli_version: v.optional(v.string()),
    update_available: v.optional(v.string()),
    // Self update as desired state (lib/deviceUpdate.ts): whether this install
    // can replace its own binary and how it was installed (heartbeat), the
    // Update button's request (web), and the daemon's run for it (heartbeat).
    can_self_update: v.optional(v.boolean()),
    distribution: v.optional(distributionValidator),
    update_requested_version: v.optional(v.string()),
    update_requested_at: v.optional(v.number()),
    update_state: v.optional(updateStateValidator),
    update_error: v.optional(v.string()),
    // The team this machine is enrolled in through its MDM profile
    // (managedDevices.ts). Set when the enrollment completes, cleared when an
    // admin revokes it. The heartbeat and the policy guard read it here.
    enrolled_team_id: v.optional(v.id("teams")),
    // This machine's place on a running tailnet, heartbeat-reported only when
    // it changes (docs/architecture/peer-transport.md). Projected to the owner only.
    tailnet: v.optional(v.object({
      ip: v.string(),
      name: v.string(),
      tailnet: v.optional(v.string()),
      ts_user_id: v.optional(v.string()),
      bindable: v.optional(v.boolean()),
    })),
    // "Accept direct links" off: folderSync never asks this machine for a direct grant.
    direct_links_off: v.optional(v.boolean()),
    // `cast devices set <device> app_push on|off`: the server may ask GitHub with the app's own token whether this
    // machine's person may push (lib/hostPushAccess.ts). Only that switch writes it, never a heartbeat; absent is off.
    app_push: v.optional(v.boolean()),
    // True while this desktop machine's Chrome bridge host holds a connected real
    // Chrome extension (not a cloud host's own Chrome). Lets cloud/team boxes
    // route `cast browser` to an online signed-in Mac without SSH setup.
    browser_bridge_ready: v.optional(v.boolean()),
    // Turned off on this machine (`cast browser extension peer off`):
    // other devices of the same user may not drive this machine's Chrome.
    peer_browser_off: v.optional(v.boolean()),
    // Shared team host device ids explicitly opted in on this desktop
    // (`cast browser extension peer allow <device-id>`). Stored on the
    // desktop's own disk and reported via heartbeat so a shared box can never
    // grant itself access.
    peer_browser_allowed_devices: v.optional(v.array(v.string())),
    // When this machine asked for folders (folderSync rate limit), inside the window only.
    folder_export_at: v.optional(v.array(v.number())),
  })
    // The machines reserved for one job (deviceReservation.repairKeptMachines).
    .index("by_reserved_for", ["reserved_for"])
    .index("by_user_id", ["user_id"])
    .index("by_user_device", ["user_id", "device_id"])
    // The machines a person can sit at, without the cloud ones (presencePolicy.inputDevices).
    .index("by_user_remote", ["user_id", "is_remote"]),

  relay_heartbeats: defineTable({
    user_id: v.id("users"),
    device_id: v.string(),
    last_seen: v.number(),
  }).index("by_user_device", ["user_id", "device_id"]),

  // The last transfer outcome per ordered pair of one owner's machines
  // (peerLinks.ts): from = the source that served, to = the requester.
  peer_links: defineTable({
    user_id: v.id("users"),
    from_device_id: v.string(),
    to_device_id: v.string(),
    last_direct_ok_at: v.optional(v.number()),
    last_direct_failure: v.optional(v.object({ at: v.number(), reason: v.string() })),
    last_relay_ok_at: v.optional(v.number()),
    last_bytes: v.optional(v.number()),
    updated_at: v.number(),
  })
    .index("by_user", ["user_id"])
    .index("by_user_pair", ["user_id", "from_device_id", "to_device_id"]),

  // Every change codecast made to a device's agent harness (CLAUDE.md, hooks,
  // ~/.claude/settings.json), as the daemon's harness.ts recorded it: what,
  // why, and whether anyone asked. The device page's change history reads
  // this. Capped per device (harnessChanges.report).
  harness_changes: defineTable({
    user_id: v.id("users"),
    device_id: v.string(),
    at: v.number(),
    file: v.string(),
    action: v.union(v.literal("created"), v.literal("modified"), v.literal("removed")),
    what: v.string(),
    why: v.string(),
    automatic: v.boolean(),
    version: v.string(),
    bytes_before: v.number(),
    bytes_after: v.number(),
  }).index("by_user_device_at", ["user_id", "device_id", "at"]),

  // A person's machine opened to one of their teams (Settings → Devices). A
  // teammate may start sessions there, which run under the owner's daemon and
  // account exactly like a team agent box's run under the bot's. One row per
  // device per team; its presence is the whole fact. A share only counts
  // while the owner is still on the team (sessionLaunch.listTeamMachines).
  device_shares: defineTable({
    user_id: v.id("users"),
    device_id: v.string(),
    team_id: v.id("teams"),
    shared_at: v.number(),
  })
    .index("by_team", ["team_id"])
    .index("by_user_device", ["user_id", "device_id"]),

  managed_sessions: defineTable({
    session_id: v.string(),
    conversation_id: v.optional(v.id("conversations")),
    user_id: v.id("users"),
    pid: v.number(),
    tmux_session: v.optional(v.string()),
    // "sdk" while the session runs in an Agent SDK host (no pane); absent on
    // the tmux path. Written by the daemon's registration, cleared by a
    // registration that names a pane.
    backend: v.optional(v.literal("sdk")),
    started_at: v.number(),
    last_heartbeat: v.number(),
    agent_status: v.optional(agentStatusFieldValidator),
    agent_status_updated_at: v.optional(v.number()),
    agent_status_write_at: v.optional(v.number()),
    // The current agent_status settled the row on a SESSION BOUNDARY — a
    // resume, a clear, or a manual /compact landing the pane at an idle prompt
    // — rather than on a turn ending. Written by the hook path only, and
    // cleared by every status write that does not carry it, so it never
    // outlives the settle it describes. Every completion-reactive consumer
    // (the needs-input push, the settle classifier, unread) ignores such a
    // settle.
    agent_status_boundary: v.optional(v.boolean()),
    // When the lead turn behind the current status ended. A session the
    // harness keeps alive for background work settles as "waiting" and its
    // status then stops moving, so this stamp — not the status — is the
    // per-turn identity a completion consumer dedupes on.
    turn_completed_at: v.optional(v.number()),
    // When the daemon parked this session's pane to stay under the fleet cap.
    // Cleared when the session resumes. Separate from agent_status_updated_at
    // so a later status write does not lose when the park started.
    hibernated_at: v.optional(v.number()),
    // The row carries a hosted assistant conversation's status (plan pl-840):
    // no process or daemon stands behind it. Its heartbeat proves a running
    // turn, never a live daemon, so the user-wide daemon liveness skips it, and
    // the stale-row reaper leaves it alone (a status parked on an approval
    // writes no heartbeat while it waits).
    hosted: v.optional(v.boolean()),
    permission_mode: v.optional(v.union(v.literal("default"), v.literal("plan"), v.literal("acceptEdits"), v.literal("bypassPermissions"), v.literal("dontAsk"), v.literal("auto"))),
    current_cpu: v.optional(v.number()),
    current_memory: v.optional(v.number()),
    current_pid_count: v.optional(v.number()),
    // Real PID of the agent's process tree root (distinct from the daemon's PID
    // historically stored in `pid`). Set by the resource collector.
    agent_pid: v.optional(v.number()),
    // When that agent process started (ps etime, resolved to wall clock by the
    // resource collector). The session id survives a restart but this does not,
    // so it names the process GENERATION: the web fences background watches
    // armed by an earlier one, which died with it and are never notified.
    agent_started_at: v.optional(v.number()),
    // The background work the harness still holds for this session, as the
    // daemon last verified it (shared/contracts/openTasks). Reported with every
    // settle verdict and refreshed by the heartbeat reconcile while the session
    // is parked; `open_tasks_at` is when. Drives the inbox's "↳ Background …"
    // row without the conversation's messages, and vouches for a "waiting"
    // status past the quiet-time decay.
    open_tasks: v.optional(v.array(openTaskValidator)),
    open_tasks_at: v.optional(v.number()),
    // Accumulated time the session has been idle while the machine was AWAKE
    // (sleep gaps excluded). Reset to 0 whenever the session shows activity.
    awake_idle_ms: v.optional(v.number()),
    // When the daemon last reported live metrics for this session. Freshness
    // here is the liveness signal: a live process tree is what produces a report.
    last_metrics_at: v.optional(v.number()),
  })
    .index("by_session_id", ["session_id"])
    .index("by_conversation_id", ["conversation_id"])
    .index("by_user_id", ["user_id"])
    .index("by_user_heartbeat", ["user_id", "last_heartbeat"])
    .index("by_user_status", ["user_id", "agent_status"])
    // addMessages asks whether its session is idle or blocked here: while the
    // session works the range is empty, so heartbeats never conflict with it.
    .index("by_conversation_status", ["conversation_id", "agent_status"])
    .index("by_heartbeat", ["last_heartbeat"]),

  session_metrics: defineTable({
    session_id: v.string(),
    user_id: v.id("users"),
    cpu: v.number(),
    memory: v.number(),
    pid_count: v.number(),
    collected_at: v.number(),
  })
    .index("by_session_collected", ["session_id", "collected_at"])
    .index("by_user_collected", ["user_id", "collected_at"]),

  commits: defineTable({
    conversation_id: v.optional(v.id("conversations")),
    sha: v.string(),
    message: v.string(),
    author_name: v.string(),
    author_email: v.string(),
    timestamp: v.number(),
    files_changed: v.number(),
    insertions: v.number(),
    deletions: v.number(),
    repository: v.optional(v.string()),
    pr_number: v.optional(v.number()),
    // GitHub provenance for commits that arrive by webhook or backfill (the
    // transcript path sets conversation_id instead). team_id is the access
    // fallback for a commit with no session: members of the installing team
    // may read it. branch is the ref the push landed on; task_ids are the
    // ct- ids parsed from the message and branch (lib/gitRefs).
    team_id: v.optional(v.id("teams")),
    branch: v.optional(v.string()),
    author_login: v.optional(v.string()),
    author_avatar_url: v.optional(v.string()),
    pr_id: v.optional(v.id("pull_requests")),
    task_ids: v.optional(v.array(v.id("tasks"))),
    files: v.optional(v.array(v.object({
      filename: v.string(),
      status: v.string(),
      additions: v.number(),
      deletions: v.number(),
      changes: v.number(),
      patch: v.optional(v.string()),
    }))),
    // When it reached the repository's default branch, in push order (a push's
    // commits a millisecond apart): what orders main, so a target's waiting
    // queue is the commits after its live sha (deploys.md DP12).
    main_at: v.optional(v.number()),
    // The head of the push that brought it onto the default branch. CI runs once per push, on its head, over the
    // push's whole diff, so that run speaks for every commit the push carried (deployTargets autoDeployTargetsCore).
    main_push: v.optional(v.string()),
    // The GitHub login that pushed it onto the default branch (the push webhook's pusher, which GitHub
    // authenticates; author_login is derived from an email anyone can set). Red main wakes only its sessions.
    pushed_by: v.optional(v.string()),
    // The message, author and files are GitHub's word, so nothing a checkout or a session reports may replace them
    // (lib/commitRows.ts). Absent on rows from before the field: GitHub's next word replaces their content once.
    from_github: v.optional(v.boolean()),
  })
    .index("by_repository_main", ["repository", "main_at"])
    .index("by_team_repository_main", ["team_id", "repository", "main_at"])
    .index("by_conversation_id", ["conversation_id"])
    // Whether any of a session's commits reached main, in one read (priorityRead's shipped).
    .index("by_conversation_main", ["conversation_id", "main_at"])
    .index("by_timestamp", ["timestamp"])
    .index("by_sha", ["sha"])
    // One team's rows of a sha: any checkout can report a sha, so a lookup names its team (lib/commitRows.ts).
    .index("by_team_sha", ["team_id", "sha"])
    .index("by_repository", ["repository"])
    .index("by_repository_timestamp", ["repository", "timestamp"])
    .index("by_team_timestamp", ["team_id", "timestamp"])
    // Walked one row per repository to list the repositories a team's
    // activity names (repos.ts repositoriesForUser).
    .index("by_team_repository", ["team_id", "repository"]),

  // Per-edit file changes materialized at message ingest (materializeFileChanges
  // in messages.ts). Lets the diff viewer show the full session diff without
  // paginating the whole conversation to the top. change_key = the extractor's
  // stable per-edit id (toolCallId, or `${toolCallId}:${section}`) so re-synced
  // messages upsert idempotently instead of duplicating rows.
  file_changes: defineTable({
    conversation_id: v.id("conversations"),
    change_key: v.string(),
    message_id: v.id("messages"),
    tool_call_id: v.optional(v.string()),
    seq: v.number(),
    file_path: v.string(),
    // "write" replaces the whole file (old_content = the file before, when it
    // existed), "edit" is one string replacement, "delete" removes the file,
    // "commit" is a git commit the session made.
    change_type: v.union(v.literal("write"), v.literal("edit"), v.literal("delete"), v.literal("commit")),
    // The change's text lives in file_change_bodies (same conversation_id +
    // change_key), so a whale session's index stays readable under the 16 MiB
    // per-function read cap: whole-file writes carried inline pushed one
    // conversation's rows to 26 MiB. These two hold only the sizes; the fold
    // uses old_bytes === undefined as "the file did not exist before".
    old_bytes: v.optional(v.number()),
    new_bytes: v.optional(v.number()),
    // Legacy inline text, present only on rows fileChangeBodies.migrate has
    // not reached. Readers accept either place; writers fill the body table.
    old_content: v.optional(v.string()),
    new_content: v.optional(v.string()),
    commit_message: v.optional(v.string()),
    commit_hash: v.optional(v.string()),
    // The branch `git commit` reported. The diff pane's branch base is the
    // last commit that landed on the default branch.
    commit_branch: v.optional(v.string()),
    timestamp: v.number(),
  })
    .index("by_conversation_id", ["conversation_id"])
    // "Rewind to here" reads one conversation's changes after a moment (treeSnapshots.editedPaths).
    .index("by_conversation_timestamp", ["conversation_id", "timestamp"])
    .index("by_conversation_change_key", ["conversation_id", "change_key"])
    // cast blame: resolve a git SHA to the session that committed it. Stored
    // hashes are short (parsed from `[branch abc1234]` output), so lookups
    // range-scan [sha7, fullSha] and prefix-verify.
    .index("by_commit_hash", ["commit_hash"])
    // cast blame fallback: sessions often commit via compound commands whose
    // output carries no `[branch hash]` line, so the row has a message but no
    // hash. Blame then matches commit rows by subject + timestamp proximity.
    .index("by_type_timestamp", ["change_type", "timestamp"])
    // cast blame: attribute uncommitted lines to the newest edit of the file.
    .index("by_file_path", ["file_path"]),

  // The before/after text of one file change, split from its file_changes row
  // (fileChangeBodies.ts). Read by change_key on demand: the web asks for the
  // few changes a fold needs, never a conversation's whole history.
  // The API's signature over a hosted assistant message's thinking (plan
  // pl-840), one row per message that has one. Resuming a turn that thought
  // before a tool call must replay the thinking signed and unchanged, so the
  // turn engine reads these; no client does, which is why they sit here and
  // not on the message row every transcript query ships. `redacted` marks
  // thinking the API encrypted, whose payload is the signature.
  message_thinking: defineTable({
    conversation_id: v.id("conversations"),
    message_id: v.id("messages"),
    signature: v.string(),
    redacted: v.optional(v.boolean()),
  })
    .index("by_conversation_message", ["conversation_id", "message_id"]),

  // A hosted assistant message's tool call arguments as the model wrote them,
  // for each call whose stored arguments redaction changed. Server only: the
  // turn engine replays and runs approved calls with these (hostedReplay.ts),
  // while the message row clients read keeps the redacted form.
  message_tool_inputs: defineTable({
    conversation_id: v.id("conversations"),
    message_id: v.id("messages"),
    inputs: v.array(v.object({ id: v.string(), input: v.string() })),
  })
    .index("by_conversation_message", ["conversation_id", "message_id"]),

  file_change_bodies: defineTable({
    conversation_id: v.id("conversations"),
    change_key: v.string(),
    old_content: v.optional(v.string()),
    new_content: v.string(),
  })
    .index("by_conversation_change_key", ["conversation_id", "change_key"]),

  // Every image in a conversation, materialized at message ingest
  // (materializeConversationImages in messages.ts). The header gallery reads
  // this instead of scanning the loaded message window, so its list covers the
  // whole thread no matter how few pages are loaded. image_key = the storage id
  // or the markdown src — the same identity extractSessionImages dedupes on —
  // so a re-synced message upserts instead of duplicating a row.
  // Inline base64 (data:) images are deliberately NOT materialized: the payload
  // is the identity, and an index table is no place for it. The client window
  // extraction still surfaces those, and the merge folds them in.
  conversation_images: defineTable({
    conversation_id: v.id("conversations"),
    image_key: v.string(),
    storage_id: v.optional(v.id("_storage")),
    src: v.optional(v.string()),
    message_id: v.id("messages"),
    // Position within the message, so two images in one turn keep their order.
    seq: v.number(),
    timestamp: v.number(),
  })
    .index("by_conversation_id", ["conversation_id"])
    .index("by_conversation_image_key", ["conversation_id", "image_key"]),

  pull_requests: defineTable({
    team_id: v.id("teams"),
    github_pr_id: v.number(),
    repository: v.string(),
    number: v.number(),
    title: v.string(),
    body: v.string(),
    state: v.union(
      v.literal("open"),
      v.literal("closed"),
      v.literal("merged")
    ),
    ...pullRequestAuthorFields,
    head_ref: v.optional(v.string()),
    // The repository the head branch is in, a fork's own when it comes from one: a change is found by its branch only in its own repository.
    head_repository: v.optional(v.string()),
    base_ref: v.optional(v.string()),
    linked_session_ids: v.array(v.id("conversations")),
    pr_comment_posted: v.optional(v.boolean()),
    // Why the team's GitHub App could not serve this pull request: "none" (not installed on the repository) or "failing" (installed, no token). Unset when it served.
    github_app_access: v.optional(v.union(v.literal("none"), v.literal("failing"))),
    // files, commits, checks, behind_by and base_sha live in pull_request_parts
    // (lib/prParts.ts). They stay declared here only for rows not yet moved.
    files: v.optional(v.array(prFileValidator)),
    additions: v.optional(v.number()),
    deletions: v.optional(v.number()),
    changed_files: v.optional(v.number()),
    commits_count: v.optional(v.number()),
    files_synced_at: v.optional(v.number()),
    created_at: v.number(),
    updated_at: v.number(),
    merged_at: v.optional(v.number()),
    closed_at: v.optional(v.number()),
    // The commit the merge put on the base branch (a squash, a merge commit, or the last rebased commit): what a
    // deploy must hold for the change to be live (deployReach.ts).
    merge_commit_sha: v.optional(v.string()),
    // Live state mirrored from GitHub by the webhook processors and the merge
    // state refresh (githubWebhooks / prShepherd). Every field is optional so
    // rows that predate it stay valid.
    head_sha: v.optional(v.string()),
    base_sha: v.optional(v.string()),
    draft: v.optional(v.boolean()),
    // GitHub's mergeable / mergeable_state ("clean", "behind", "dirty",
    // "blocked", "unstable", "unknown", "draft"). behind_by is the compare
    // API's count of base commits the head lacks.
    mergeable: v.optional(v.union(v.boolean(), v.null())),
    mergeable_state: v.optional(v.string()),
    // GitHub's auto-merge request on the pull request, null when none is set.
    // Written from pull_request webhook payloads (processPRMetaEvent).
    auto_merge: v.optional(v.union(v.null(), v.object({
      merge_method: v.optional(v.string()),
      enabled_by: v.optional(v.string()),
    }))),
    behind_by: v.optional(v.number()),
    merge_state_checked_at: v.optional(v.number()),
    // "approved" | "changes_requested" | "review_required" | "none"
    review_decision: v.optional(v.string()),
    requested_reviewers: v.optional(v.array(v.string())),
    // GitHub's own metadata on the pull request, kept as GitHub sends it.
    labels: v.optional(v.array(v.object({ name: v.string(), color: v.optional(v.string()) }))),
    assignees: v.optional(v.array(v.string())),
    // The commits on the head branch, oldest first, read when the files are.
    commits: v.optional(v.array(prCommitValidator)),
    unresolved_review_count: v.optional(v.number()),
    // One entry per check run or commit status context on head_sha, keyed by
    // name plus the suite's triggering event when known (a job that runs on
    // both push and pull_request is two entries, as on GitHub). checks_state
    // folds them: "none" | "pending" | "success" | "failure".
    checks: v.optional(v.array(prCheckValidator)),
    checks_state: v.optional(v.string()),
    // Reasons that piled up since the last wake was DELIVERED. Several events
    // often land while the shepherd is mid-run, and the newest is rarely the
    // most urgent, so they are kept until the prompt is built and the headline
    // is chosen by severity. Cleared once the wake is handed over.
    shepherd_pending_reasons: v.optional(v.array(v.string())),
    // The one live retry chain's mark: its deadline, which is also its identity. A wake that finds the run going joins only while it is in the future; a retry that carries a different number stops (lib/prWakeRetry).
    shepherd_wake_chain_until: v.optional(v.number()),
    // ct- ids parsed from title, body and head_ref.
    task_ids: v.optional(v.array(v.id("tasks"))),
    // Merged into a branch other than the repository's default, so its change is not on main (lib/unlandedChange).
    merged_off_main: v.optional(v.boolean()),
    // Tasks with a wait still waiting on this PR (task-graph.md TG2), so a
    // state or checks move settles only them. Added by lib/waitWrite.writeWaits,
    // pruned by taskWaits.settlePr.
    waiting_task_ids: v.optional(v.array(v.id("tasks"))),
    // Shepherd: the session that owns this PR until it merges. One standing
    // agent_tasks row (shepherd_task_id) is woken with a prompt built from the
    // fields above. shepherd_state is the folded status the inbox card shows:
    // "review_pending" | "changes_requested" | "ci_pending" | "ci_red" |
    // "behind" | "conflicts" | "approved" | "ready" | "merged" | "closed".
    shepherd_conversation_id: v.optional(v.id("conversations")),
    shepherd_enabled: v.optional(v.boolean()),
    shepherd_task_id: v.optional(v.id("agent_tasks")),
    shepherd_state: v.optional(v.string()),
    shepherd_state_at: v.optional(v.number()),
    shepherd_last_wake_at: v.optional(v.number()),
    shepherd_last_wake_reason: v.optional(v.string()),
    shepherd_wake_count: v.optional(v.number()),
    // The `approval` status codecast last worked out for the head (changeApprovals.ts): its state and words, the
    // judged diff's key and files, the run behind the pull request, and the first head that run pushed.
    // "unposted": worked out, but the app could not post it (the reason is the description).
    approval: v.optional(changeApprovalRecordValidator),
  })
    .index("by_team_id", ["team_id"])
    .index("by_github_pr_id", ["github_pr_id"])
    .index("by_repository", ["repository"])
    .index("by_repository_number", ["repository", "number"])
    // Open PRs of one repository: check and push webhooks look a head sha or a
    // base branch up among these, never among every PR the repository ever had.
    .index("by_repository_state", ["repository", "state"])
    // The open PRs aimed at one base branch: what a push to that branch sweeps
    // (prShepherd.sweepBase), so a push to a branch no PR targets reads nothing.
    .index("by_repository_state_base", ["repository", "state", "base_ref"])
    .index("by_repository_head", ["repository", "head_sha"])
    .index("by_shepherd_conversation", ["shepherd_conversation_id"])
    // A team's pull requests touched in a trailing window (page data readers).
    .index("by_team_updated", ["team_id", "updated_at"])
    // Walked one row per repository (repos.ts repositoriesForUser).
    .index("by_team_repository", ["team_id", "repository"])
    // A pull request named by its number alone (prCli.resolvePullRequest).
    .index("by_team_number", ["team_id", "number"]),

  // A pull request's fast-moving and heavy fields, one row per part
  // (lib/prParts.ts): "merge" behind_by and base_sha, "checks", "files",
  // "commits". A write rewrites only the part it changes, never the PR row.
  pull_request_parts: defineTable({
    pr_id: v.id("pull_requests"),
    part: v.union(v.literal("merge"), v.literal("checks"), v.literal("files"), v.literal("commits")),
    behind_by: v.optional(v.number()),
    base_sha: v.optional(v.string()),
    checks: v.optional(v.array(prCheckValidator)),
    files: v.optional(v.array(prFileValidator)),
    commits: v.optional(v.array(prCommitValidator)),
  }).index("by_pr_part", ["pr_id", "part"]),

  // A person's approval of a change to judged paths (ct-100350, changeApprovals.ts): a Ship press in codecast that
  // listed the judged files beside the button, or a person's Ship on a run's card. Bound to the judged diff's key (its
  // patch id, lib/judgedDiff.ts), so it carries while that diff is unchanged. A press is untied (no pr_number,
  // judged_key) until the run it started pushes its first head; Revise or Drop on the run's card revokes.
  change_approvals: defineTable({
    repository: v.string(),
    pr_number: v.optional(v.number()),
    judged_key: v.optional(v.string()),
    files: v.array(v.string()),
    user_id: v.id("users"),
    // "engineer_yes": for a change Cam asked for, an engineer's in-person yes before the build; like a press, it covers
    // the judged files of the diff it was first tied to, never a mechanism.
    source: v.union(v.literal("ship_press"), v.literal("card"), v.literal("engineer_yes")),
    conversation_id: v.optional(v.id("conversations")),
    workflow_run_id: v.optional(v.id("workflow_runs")),
    task_id: v.optional(v.id("tasks")),
    change_id: v.optional(v.id("code_changes")),
    decision_id: v.optional(v.id("session_decisions")),
    head_sha: v.optional(v.string()),
    revoked_at: v.optional(v.number()),
    created_at: v.number(),
  })
    .index("by_pr_key", ["repository", "pr_number", "judged_key"])
    .index("by_run", ["workflow_run_id"])
    // A landing's approvals: keyed by its run and the diff key, never a pull request number.
    .index("by_run_key", ["workflow_run_id", "judged_key"])
    // And the task's: another run of the same task (one that stopped, then ran again) carries its approval of the same diff.
    .index("by_task_key", ["task_id", "judged_key"])
    // The change's own (changes.md CH10): an approval holds for the change it was given on.
    .index("by_change_key", ["change_id", "judged_key"])
    .index("by_conversation", ["conversation_id", "created_at"]),

  // A change guide a model wrote for a pull request whose author wrote none
  // (prGuides.ts, the PR page's Guide tab). One row per write, the newest
  // read; head_sha is the commit it describes, so a later push marks it stale.
  // Readable by whoever can read the pull request. Kept off the pull request
  // row, which every PR view subscribes to.
  pr_guides: defineTable({
    pr_id: v.id("pull_requests"),
    team_id: v.id("teams"),
    head_sha: v.optional(v.string()),
    status: v.union(v.literal("writing"), v.literal("ready"), v.literal("failed")),
    summary: v.optional(v.string()),
    steps: v.optional(v.array(changeGuideStepValidator)),
    error: v.optional(v.string()),
    model: v.string(),
    prompt_version: v.string(),
    input_tokens: v.optional(v.number()),
    output_tokens: v.optional(v.number()),
    cost_usd: v.optional(v.number()),
    requested_by: v.id("users"),
    created_at: v.number(),
    finished_at: v.optional(v.number()),
  })
    .index("by_pr_created", ["pr_id", "created_at"])
    .index("by_team_created", ["team_id", "created_at"]),

  // linked_session_ids as an index (lib/prSessions.ts): written only there,
  // read to find the pull requests a session links. `tier` is how strong the
  // link is: "observed" (the session sat on the branch) or "committed" (its own
  // commit is on the pull request). Absent reads as observed.
  pull_request_sessions: defineTable({
    pull_request_id: v.id("pull_requests"),
    conversation_id: v.id("conversations"),
    tier: v.optional(v.union(v.literal("observed"), v.literal("committed"))),
    // The pull request's number and team, stamped by syncPullRequestSessions
    // so a reader that lists a session's pull requests skips the heavy row.
    pr_number: v.optional(v.number()),
    team_id: v.optional(v.id("teams")),
    // The end (merged_at, else closed_at) of the pull request this link was
    // last judged for by the clear-on-merge setting. A redelivered close, or a
    // link examined once already, is never judged again for the same end.
    cleared_for: v.optional(v.number()),
  })
    .index("by_pull_request", ["pull_request_id"])
    .index("by_conversation", ["conversation_id"])
    // A session's unjudged committed links, newest first, with the observed ones that could crowd them out left aside (lib/prClearSettle).
    .index("by_conversation_tier_cleared", ["conversation_id", "tier", "cleared_for"]),

  reviews: defineTable({
    pull_request_id: v.id("pull_requests"),
    // Optional since reviews now also arrive by webhook from reviewers who
    // have no codecast account; those carry author_github_username instead.
    reviewer_user_id: v.optional(v.id("users")),
    author_github_username: v.optional(v.string()),
    // GitHub's author_association for a webhook review (OWNER, MEMBER,
    // COLLABORATOR, CONTRIBUTOR, NONE, ...): what standing the author has on
    // the repository, which the shepherd's wake names beside the review body.
    author_association: v.optional(v.string()),
    github_review_id: v.optional(v.number()),
    commit_sha: v.optional(v.string()),
    html_url: v.optional(v.string()),
    state: v.union(
      v.literal("pending"),
      v.literal("approved"),
      v.literal("changes_requested"),
      v.literal("commented"),
      // Withdrawn on GitHub: kept in the history, counted by nothing.
      v.literal("dismissed")
    ),
    body: v.optional(v.string()),
    // GitHub's time for that body: an older edit that comes late does not replace it.
    github_updated_at: v.optional(v.number()),
    // The place of its delivery in the order of arrival, for two within one of GitHub's seconds and one that names no time.
    github_arrived: v.optional(v.number()),
    submitted_at: v.number(),
    // Set when the pull request's owning session was handed this review as a
    // message (reviews.deliverSubmittedReview). The webhook's own wake for the
    // same review stands down when it finds this.
    session_delivered_at: v.optional(v.number()),
  })
    .index("by_pull_request", ["pull_request_id"])
    .index("by_reviewer", ["reviewer_user_id"])
    .index("by_github_review_id", ["github_review_id"]),

  // Code comments: a comment anchored to a file (and optionally a line range)
  // in a repository. Historically PR review comments only; now also comments
  // left on the source browser and on commit pages, with or without a PR.
  // A comment is a codecast object: it records the session, task, plan or doc
  // it was made from, and is mirrored to GitHub (github_comment_id) when the
  // file sits in an open PR.
  // The working tree of a checkout at the end of a turn, as a git commit the
  // daemon took on the machine that ran the session (cli/src/treeSnapshot.ts).
  // The transcript records only the edits an agent made through its tools; the
  // snapshot records the tree itself, so an edit made by a shell command, a
  // formatter or a person is in the history too. One snapshot describes one
  // checkout, and every session that shares that checkout gets a row naming
  // the same sha (checkout_key says which). Objects live in the session's own
  // git repository and travel on the hidden wip ref; this table is the index
  // that joins a sha to a conversation and a turn.
  tree_snapshots: defineTable({
    conversation_id: v.id("conversations"),
    sha: v.string(),
    tree_sha: v.string(),
    /** HEAD when the snapshot was taken (the commit's first parent). */
    base_sha: v.string(),
    /** The previous snapshot in the chain (the second parent), when chained. */
    prev_sha: v.optional(v.string()),
    branch: v.optional(v.string()),
    depth: v.number(),
    /** Paths that differ from prev (or from HEAD for a chain's first), capped at 200 by the daemon; the count is exact. */
    changed_paths: v.array(v.string()),
    changed_count: v.number(),
    /** The tree differs from HEAD's. */
    dirty: v.boolean(),
    /** Hash of the checkout's root path, the same hash project paths use, so sessions sharing a checkout are visible as such. */
    checkout_key: v.string(),
    device_id: v.optional(v.string()),
    /** Why the snapshot was taken: a lead turn ended, or the periodic sweep ran. */
    source: v.union(v.literal("turn"), v.literal("sweep"), v.literal("prompt")),
    taken_at: v.number(),
    /** The Stop hook's turn_completed_at for a turn snapshot, in ms. */
    turn_completed_at: v.optional(v.number()),
    /** How long the snapshot took on the daemon, ms: the cost the design promises to keep small. */
    took_ms: v.optional(v.number()),
    /** Other sessions the daemon recorded this same snapshot for: the checkout was shared, so the changes are theirs too. */
    shared_sessions: v.optional(v.number()),
  })
    .index("by_conversation_taken", ["conversation_id", "taken_at"])
    .index("by_conversation_sha", ["conversation_id", "sha"]),

  review_comments: defineTable({
    review_id: v.optional(v.id("reviews")),
    pull_request_id: v.optional(v.id("pull_requests")),
    repository: v.optional(v.string()),
    // Commit sha or branch the comment was made against.
    ref: v.optional(v.string()),
    file_path: v.optional(v.string()),
    line_number: v.optional(v.number()),
    line_end: v.optional(v.number()),
    // The commented lines' text with two lines of context, so a reader finds
    // the passage again after the code moves (shared/comments/codeAnchor.ts).
    anchor_lines: v.optional(codeAnchorValidator),
    // "LEFT" (old side of a diff) | "RIGHT". Absent = the file as it is at ref.
    side: v.optional(v.string()),
    parent_id: v.optional(v.id("review_comments")),
    conversation_id: v.optional(v.id("conversations")),
    task_id: v.optional(v.id("tasks")),
    change_id: v.optional(v.id("code_changes")),
    plan_id: v.optional(v.id("plans")),
    doc_id: v.optional(v.id("docs")),
    author_kind: v.optional(v.union(v.literal("user"), v.literal("agent"), v.literal("github"))),
    author_avatar_url: v.optional(v.string()),
    resolved_at: v.optional(v.number()),
    resolved_by: v.optional(v.id("users")),
    client_id: v.optional(v.string()),
    github_review_id: v.optional(v.number()),
    html_url: v.optional(v.string()),
    content: v.string(),
    resolved: v.boolean(),
    created_at: v.number(),
    updated_at: v.optional(v.number()),
    github_comment_id: v.optional(v.number()),
    // GitHub's time for the text we hold: an older edit that comes late does not replace it.
    github_edited_at: v.optional(v.number()),
    // As on reviews.
    github_arrived: v.optional(v.number()),
    // The FIRST comment of the thread this one replies to (GitHub's
    // comment.in_reply_to_id). A review thread is a conversation, and whether it
    // is still outstanding depends on who spoke last in it, not on the comment
    // that opened it. Absent means this comment opened its own thread.
    github_in_reply_to_id: v.optional(v.number()),
    // The GraphQL node id of the review thread this comment sits in. Resolving
    // a thread is a GraphQL mutation on that id, so it is cached here the first
    // time it is learned, from the thread webhook or from a lookup.
    github_thread_id: v.optional(v.string()),
    // A note in a review the author has not submitted yet. Visible to nobody
    // else, mirrored nowhere, until the review goes out as one GitHub review
    // or to a session as one message.
    pending_review: v.optional(v.boolean()),
    codecast_origin: v.optional(v.boolean()),
    author_github_username: v.optional(v.string()),
    author_github_id: v.optional(v.string()), // the account behind that login, which survives a rename
    // GitHub's author_association for a comment that arrived by webhook; see reviews.
    author_association: v.optional(v.string()),
    // When a shepherd wake first listed this page comment to its session; GitHub edits clear it (prOutstanding).
    shepherd_listed_at: v.optional(v.number()),
    author_user_id: v.optional(v.id("users")),
    // ── Review notes written from a worktree (`cast review`, ct-49560) ──
    // A note is a comment first, so it lives here and the web diff view picks
    // it up from listForFile like any other. These four fields are what a
    // batch needs on top of that.
    // ACCESS, not routing: a note written in a directory mapped to a team is
    // the team's, one written anywhere else is its author's alone. Set only on
    // notes; a GitHub-mirrored comment carries none and keeps its old rule.
    workspace: v.optional(v.string()),
    // The worktree the batch belongs to. Two worktrees of one repository hold
    // separate batches, because they hold separate diffs.
    git_root: v.optional(v.string()),
    // A stamp of the diff the note was written against. The CLI recomputes it
    // and flags a note whose file has moved on, so a stale note never reaches
    // an agent pretending to be current.
    diff_identity: v.optional(v.string()),
    // When the note was handed to a session. Editing it clears this: a changed
    // note has not been sent.
    sent_at: v.optional(v.number()),
    // Where it was handed and in which message (the pending message's
    // client_id, which the delivered user message keeps), so the agent's
    // reply can be matched to it.
    sent_to_conversation_id: v.optional(v.id("conversations")),
    sent_client_id: v.optional(v.string()),
    // The agent reply that answers this note (lib/reviewAnswered): it quoted
    // the note, named its file and line, or answered a batch of this one note.
    answered_message_id: v.optional(v.id("messages")),
    answered_at: v.optional(v.number()),
    // ── Composer quotes (quoteDrafts.ts) ──
    // A quote on a block of an assistant message, waiting in its author's
    // composer to ride their next message. `client_id` is the batch item's id,
    // `content` its note, `conversation_id` the conversation it quotes. Its
    // author's alone, before and after sending; the send stamps `sent_*` and
    // lib/reviewAnswered stamps `answered_*` like any sent note. Every other
    // reader of this table skips these rows (isQuoteRow). Origin "comment"
    // marks a conversation comment (below).
    origin: v.optional(v.union(v.literal("quote"), v.literal("comment"))),
    message_id: v.optional(v.id("messages")),
    block_index: v.optional(v.number()),
    // The quoted text and where it sat (shared/comments/proseAnchor.ts).
    prose_anchor: v.optional(proseAnchorValidator),
    verdict: v.optional(v.union(v.literal("approve"), v.literal("cut"))),
    // ── Findings as promises (fix loop) ──
    // A line reviewer's finding, or a person's note, that was fixed, deferred
    // or rejected. A deferred finding is a promise: it needs an owner (a user
    // or a role) and a due date, refused otherwise at write time, and the
    // overdue sweep (reviewNotes.sweepOverduePromises) files one signal for it
    // under fingerprint promise:<id>, stamped in promise_signaled_at so it
    // never fires twice.
    disposition: v.optional(v.union(v.literal("fixed"), v.literal("deferred"), v.literal("rejected"))),
    severity: v.optional(v.string()),
    owner_user_id: v.optional(v.id("users")),
    owner_role_id: v.optional(v.id("org_roles")),
    due_at: v.optional(v.number()),
    promise_task_id: v.optional(v.id("tasks")),
    promise_signaled_at: v.optional(v.number()),
    // ── Conversation comments (commentStore.ts, lib/conversationCommentRows) ──
    // Conversation comments live here: rows with origin "comment", and the
    // twins of `comments` rows written before the write path moved
    // (source_comment_id, the id such a comment still goes by). A comment's
    // pull request and GitHub id sit in their own fields, so no pull request
    // or GitHub reader of this table can reach one; every other reader skips
    // them (isConversationComment).
    source_comment_id: v.optional(v.id("comments")),
    source_pr_id: v.optional(v.id("pull_requests")),
    source_github_comment_id: v.optional(v.number()),
    agent_status: v.optional(v.union(
      v.literal("thinking"),
      v.literal("streaming"),
      v.literal("done"),
      v.literal("error"),
    )),
    fork_conversation_id: v.optional(v.id("conversations")),
    // ── A decision's team thread (decisionThread.ts) ──
    // A comment on a session decision, anchored by decision_id ALONE: never
    // conversation_id (conversation readers would take it in), never a twin,
    // a quote or a pending note. An agent row is a session's answer, written
    // as a placeholder (agent_status "thinking") when someone asks it;
    // `decision_session_id` names that session, and `decision_waiting` holds
    // while its reply can still land or grow. A pass or an escalation writes
    // an entry with `decision_event` and whom it went to.
    decision_id: v.optional(v.id("session_decisions")),
    decision_session_id: v.optional(v.id("conversations")),
    decision_waiting: v.optional(v.boolean()),
    decision_event: v.optional(v.union(v.literal("passed"), v.literal("escalated"))),
    decision_event_to: v.optional(v.object({ kind: v.union(v.literal("user"), v.literal("role")), ids: v.array(v.string()) })),
  })
    .index("by_decision", ["decision_id", "created_at"])
    .index("by_decision_waiting", ["decision_session_id", "decision_waiting"])
    .index("by_source_comment", ["source_comment_id"])
    .index("by_disposition_due", ["disposition", "due_at"])
    .index("by_owner_role", ["owner_role_id", "resolved"])
    .index("by_review", ["review_id"])
    .index("by_author_git_root", ["author_user_id", "git_root"])
    .index("by_pull_request", ["pull_request_id"])
    .index("by_change", ["change_id"])
    .index("by_github_comment_id", ["github_comment_id"])
    .index("by_repository_file", ["repository", "file_path"])
    .index("by_sent_conversation_answered", ["sent_to_conversation_id", "answered_at"])
    .index("by_conversation", ["conversation_id"])
    .index("by_parent", ["parent_id"])
    .index("by_author_client_id", ["author_user_id", "client_id"]),

  // External activity as first class events: one row per commit, push, PR
  // change, review, check result, merge, merge-state change, code comment,
  // or issue change (GitHub issues, Linear). Written only by
  // externalEvents.record (deduped by dedupe_key). Every event names the
  // codecast objects it belongs to so it can be rendered inline in the
  // transcript, the team feed and the task, plan and project timelines by
  // one component. Access follows the PR/commit rule: team membership, or
  // access to the linked conversation.
  external_events: defineTable({
    // Required on git and issue rows. Absent only on an ingestion row from a
    // personal workspace source, which has no team (external-data.md X1).
    team_id: v.optional(v.id("teams")),
    // github | linear | codecast
    source: v.string(),
    // owner/name for git events; absent for issue trackers without a repo.
    repository: v.optional(v.string()),
    // Git kinds: commit | push | pr_opened | pr_synchronize | pr_review
    // | pr_review_comment | pr_check | pr_merged | pr_closed | pr_reopened
    // | pr_behind | pr_conflict | pr_ready | pr_review_requested
    // | pr_ready_for_review | pr_draft | pr_edited | code_comment
    // Ship kinds (Changes, spec 7.3): release (a version tag push) | deploy
    // (cast ship mark); meta carries surface, version and tag.
    // Issue kinds (issue sync): issue_opened | issue_assigned | issue_closed
    // | issue_reopened | issue_commented | issue_status | issue_edited
    kind: v.string(),
    actor_login: v.optional(v.string()),
    actor_avatar_url: v.optional(v.string()),
    actor_user_id: v.optional(v.id("users")),
    title: v.string(),
    summary: v.optional(v.string()),
    url: v.optional(v.string()),
    sha: v.optional(v.string()),
    branch: v.optional(v.string()),
    pr_id: v.optional(v.id("pull_requests")),
    pr_number: v.optional(v.number()),
    commit_id: v.optional(v.id("commits")),
    comment_id: v.optional(v.id("review_comments")),
    // The external issue this event is about (issue sync).
    issue: v.optional(v.object({
      provider: v.string(),
      key: v.string(),
      url: v.optional(v.string()),
      title: v.optional(v.string()),
    })),
    conversation_id: v.optional(v.id("conversations")),
    // task_id is the first linked task (indexed); task_ids is the full set.
    task_id: v.optional(v.id("tasks")),
    task_ids: v.optional(v.array(v.id("tasks"))),
    plan_ids: v.optional(v.array(v.id("plans"))),
    project_ids: v.optional(v.array(v.id("projects"))),
    meta: v.optional(v.object({
      status: v.optional(v.string()),
      conclusion: v.optional(v.string()),
      check_name: v.optional(v.string()),
      review_state: v.optional(v.string()),
      file_path: v.optional(v.string()),
      line_number: v.optional(v.number()),
      additions: v.optional(v.number()),
      deletions: v.optional(v.number()),
      files_changed: v.optional(v.number()),
      commit_count: v.optional(v.number()),
      behind_by: v.optional(v.number()),
      mergeable_state: v.optional(v.string()),
      base_ref: v.optional(v.string()),
      head_ref: v.optional(v.string()),
      pr_state: v.optional(v.string()),
      shepherd_state: v.optional(v.string()),
      surface: v.optional(v.string()),
      version: v.optional(v.string()),
      tag: v.optional(v.string()),
      // The deploy object a deploy marker recorded or finished (deploys.short_id).
      deploy: v.optional(v.string()),
    })),
    // Ingestion rows (external-data.md X3): a group transition or a deploy a
    // source reported. `workspace` is their access key (equality, like
    // signals); git and issue rows keep the team rule and leave these unset.
    workspace: v.optional(v.string()),
    source_id: v.optional(v.id("event_sources")),
    group_id: v.optional(v.id("event_groups")),
    data: v.optional(externalEventDataValidator),
    dedupe_key: v.string(),
    // When we heard of it. `made_at` is when it was made, kept only for news that came late (lib/lateNews).
    created_at: v.number(),
    made_at: v.optional(v.number()),
  })
    .index("by_team_created", ["team_id", "created_at"])
    // listForTeam and the Changes scans read source_id = undefined here, so a
    // noisy product never pushes git activity out of the team feed.
    .index("by_team_source_created", ["team_id", "source_id", "created_at"])
    .index("by_source_created", ["source_id", "created_at"])
    .index("by_workspace_created", ["workspace", "created_at"])
    .index("by_repository_created", ["repository", "created_at"])
    .index("by_pr_created", ["pr_id", "created_at"])
    .index("by_conversation_created", ["conversation_id", "created_at"])
    .index("by_task_created", ["task_id", "created_at"])
    .index("by_dedupe_key", ["dedupe_key"]),

  // The tasks an external event names after its first (external_events.task_id), so each finds its own pushes and pull
  // requests (lib/unlandedChange). Written with the event (externalEvents.ts).
  external_event_tasks: defineTable({
    task_id: v.id("tasks"),
    event_id: v.id("external_events"),
    created_at: v.number(),
  })
    .index("by_task_created", ["task_id", "created_at"])
    .index("by_event", ["event_id"]),

  // A deploy as an object (docs/architecture/deploys.md): one version going
  // live on one target, with what it carried and who started it. The line's
  // deploy stage asks for one (status requested); the team's deploy path
  // finishes it when its marker arrives (changesDeploy.markDeploy, an ingest
  // deploy item), and a marker nobody asked for records one of its own. The
  // marker stays an external_events row (the team stream, triggers); its
  // meta.deploy names this row's short id.
  deploys: defineTable({
    short_id: v.string(), // "dp-N"
    // The store's stub of a deploy asked for from the web, which this row supersedes.
    client_key: v.optional(v.string()),
    workspace: v.string(),
    team_id: v.optional(v.id("teams")),
    project_id: v.optional(v.id("projects")),
    // The surface or environment it went to: "backend", "production".
    target: v.string(),
    status: v.union(v.literal("requested"), v.literal("running"), v.literal("live"), v.literal("failed"), v.literal("cancelled")),
    trigger: v.union(v.literal("person"), v.literal("role"), v.literal("schedule"), v.literal("count"), v.literal("outside")),
    started_by: v.optional(v.object({
      kind: v.union(v.literal("person"), v.literal("role"), v.literal("line"), v.literal("source"), v.literal("cli")),
      name: v.string(),
      user_id: v.optional(v.id("users")),
      role_id: v.optional(v.id("org_roles")),
    })),
    // Who reported it: "cast ship mark", or the source's name.
    source: v.string(),
    source_id: v.optional(v.id("event_sources")),
    event_ids: v.array(v.id("external_events")),
    repository: v.optional(v.string()),
    sha: v.optional(v.string()),
    previous_sha: v.optional(v.string()),
    // The sha's place in main's order (its commit's commits.main_at), stamped when the deploy's range is filled: a
    // merge is in the deploy's code when it reached main at or before this (contracts/causeHistory carryingDeploys).
    cut_at: v.optional(v.number()),
    version: v.optional(v.string()),
    // The CI run or the page that shows the deploy.
    url: v.optional(v.string()),
    // The GitHub Actions run that carried it (actionsRunKey of url, `<id>` or `<id>/attempts/<n>`), stamped wherever
    // url is written: how a run's marker finds its deploy and a run link in a message resolves to it.
    workflow_run: v.optional(v.string()),
    // What went out, with the session whose Codecast-Session trailer each commit carries.
    commits: v.optional(v.array(v.object({ sha: v.string(), subject: v.string(), author: v.optional(v.string()), conversation_id: v.optional(v.id("conversations")), task_ids: v.optional(v.array(v.id("tasks"))) }))),
    // The fixes it carried (contracts/deploys DeployCarry).
    carries: v.array(v.object({
      // One of the two names the work (changes.md CH9): the change, else the task of a run from before changes.
      change_id: v.optional(v.id("code_changes")),
      task_id: v.optional(v.id("tasks")),
      run_id: v.optional(v.id("workflow_runs")),
      decision_id: v.optional(v.id("session_decisions")),
      merge_sha: v.optional(v.string()),
      merged_at: v.optional(v.number()),
      pr_url: v.optional(v.string()),
      how: v.union(v.literal("sent"), v.literal("same commit"), v.literal("deployed after the merge")),
    })),
    // Why it failed, or the deploy command's last words.
    note: v.optional(v.string()),
    // The tail of what the runner printed when `cast line deploy run` exited non-zero (deploys.report, ct-112105): at
    // most DEPLOY_OUTPUT_TAIL_MAX characters. Only deploys.get hands it out.
    output_tail: v.optional(v.string()),
    // What was asked (DP13): a deploy of main's head, a redeploy of an earlier
    // deploy's sha, or the target's rollback command; rollback_of names the
    // deploy (dp-N) whose sha it puts back.
    action: v.optional(v.union(v.literal("deploy"), v.literal("redeploy"), v.literal("rollback"))),
    rollback_of: v.optional(v.string()),
    // The deploy (dp-N) a rollback on a machine queued behind because it was already sending: the rollback's Send waits
    // until that deploy can no longer push (deployCannotPush: no Send or Roll out running, and closed or its Roll out
    // finished), so it cannot go live after the rollback (lineDeployWait.ts).
    waits_for: v.optional(v.string()),
    // The step (send, gate or rollout) whose command a machine's CLI last said it was about to run (deploys.report
    // `entering`); a pause leaves a deploy that entered Send or Roll out to end (pauseMayCancel).
    entered: v.optional(v.string()),
    // Files under the target's sources that were uncommitted when it went out:
    // the sha names every commit up to it, and these went too.
    dirty: v.optional(v.number()),
    // The hostname of the machine that pushed it.
    machine: v.optional(v.string()),
    // Which push path sent it. The dev watcher's pushes are not deploys: they are dev_pushes.
    pushed_via: v.optional(v.literal("deploy.sh")),
    // What it put on the target that was not there before, and what it took off, as names (`fn:<module>:<export>`,
    // `http:<METHOD> <path>`, `index:<table>.<index>`, `table:<table>`). At most 500 each, 200 characters a name.
    // Present exactly when the push's diff ran (possibly empty).
    adds: v.optional(v.array(v.string())),
    drops: v.optional(v.array(v.string())),
    // When the push's diff read prod: a clean deploy that kept a name proves it committed only for pushes made before
    // this (deploys.adderOf).
    changes_read_at: v.optional(v.number()),
    // The `cast ship checkout` pass that sent it (DP11).
    ship_pass_id: v.optional(v.id("ship_passes")),
    // The line-deploy run that carries it through its steps (DP8): each
    // step's state is that run's station, read from the run, never copied here.
    run_id: v.optional(v.id("workflow_runs")),
    // When its send's command ran to an exit (the send step reports it): the deploy tried its commit, so a failure holds
    // that commit back from the automatic deploys (deploySendHold.ts deployRan).
    sent_at: v.optional(v.number()),
    no_runner: v.optional(v.boolean()), // Its GitHub run ended before a runner took any job (deployDispatch.ts noRunnerTook).
    // Its own path reported it cancelled after its send ran (DEPLOY_CANCELLED): somebody stopped this commit, so it is
    // held back from the automatic deploys as a failed one is (deployTargets.ts autoDeployTargetsCore).
    path_cancelled: v.optional(v.boolean()),
    // The machine a target's deploy was asked of (its line_deploy command's device), until its run names its own
    // runner: a send holds only its own target, on the machine it is on (deploySendHold.ts).
    device_id: v.optional(v.string()),
    // The line_deploy command that asked device_id for it, and each move of a send its machine could not take to the
    // target's next machine (deploySenders.ts).
    send_command: v.optional(v.id("daemon_commands")),
    // A cut hands one manifest to one Linux deploy. Moves keep the inputs on that row.
    send_deadline: v.optional(v.number()),
    finalize_deploy: v.optional(v.string()),
    finalize_parent: v.optional(v.id("deploys")),
    finalize_deadline: v.optional(v.number()),
    finalize_inputs: v.optional(v.object({
      workflow_ref: v.string(), version: v.string(), source_commit: v.string(), artifact_manifest: v.string(),
      uploaded_after: v.string(), ci_verdict: v.string(), dry_run: v.boolean(),
    })),
    // Only a script that checks back before publishing can move while it runs.
    send_phase: v.optional(v.union(v.literal("checkout"), v.literal("preparing"), v.literal("publishing"))),
    moves: v.optional(v.array(v.object({ from: v.string(), to: v.string(), at: v.number(), why: v.string() }))),
    // The personal flow run whose end recorded it (lib/runDeploy.ts): one deploy per run.
    ship_run: v.optional(v.id("workflow_runs")),
    // A deploy codecast sends through its GitHub app (deploys.md DP17): queued until nothing runs or waits for the
    // target's workflow, sending while it dispatches, sent once GitHub took it (the run's webhook then names it).
    dispatch: v.optional(v.object({
      state: v.union(v.literal("queued"), v.literal("sending"), v.literal("sent")),
      at: v.number(),
      inputs: v.optional(v.record(v.string(), v.string())),
      // The workflow it dispatches when not the target's own `workflow`: a machine target's `fallback_workflow`,
      // taken when its machine was offline or never picked the send up (deploySenders.ts fallBackToGithub).
      workflow: v.optional(v.string()),
      // The workflow its fallback cut handed the release to (finalize-cli-release.yml), whose run, named with the
      // deploy's dp-N, the deploy follows from then on (deployTargetsCi.ts recordFallbackCut).
      then: v.optional(v.string()),
      // When the run it follows passed: from then it waits for what that run starts, or for its live reader, and
      // fails if neither comes (deployDispatch.ts PUBLISH_WAIT_MS).
      passed_at: v.optional(v.number()),
    })),
    // A cancel codecast made itself (a pause or a rollback stopping a run before rollout): the only cancel that counts
    // as a pause. Any other cancelled run is neutral.
    cancel: v.optional(v.object({ by: v.string(), at: v.number(), why: v.string() })),
    // A deploy still open when a newer one of its target went live, closed as cancelled: that deploy's short id.
    // A later report of its own (live, failed) still lands on it.
    superseded_by: v.optional(v.string()),
    created_at: v.number(),
    live_at: v.optional(v.number()),
    finished_at: v.optional(v.number()),
    updated_at: v.number(),
  })
    .index("by_short_id", ["short_id"])
    .index("by_workspace_created", ["workspace", "created_at"])
    .index("by_source_created", ["source_id", "created_at"])
    .index("by_repository_created", ["repository", "created_at"])
    .index("by_workspace_target_created", ["workspace", "target", "created_at"])
    .index("by_workflow_run", ["workflow_run"])
    .index("by_ship_run", ["ship_run"]),

  // A dev watcher's push (scripts/gated-push.ts) of someone's working tree to a
  // target, which is not a deploy: nobody asked for it, it carries no fix and
  // ends no deploy's window, so it never enters `deploys`. One row per pusher,
  // machine, repository and sha between deploys of the target: a save lands on
  // its pusher's row from that machine that began after the target's live
  // deploy went live, and is a row of its own otherwise
  // (deploys.recordDevPush). Read for who added a name (deploys.adderOf), for
  // the notice that a push dropped someone's work, and for the uncommitted
  // work a target runs on top of its live deploy (deployTargetsState).
  dev_pushes: defineTable({
    // Access: the key the deploy of the same push would carry (`team:<id>`).
    workspace: v.string(),
    // Routing: the team whose deploys these are.
    team_id: v.optional(v.id("teams")),
    repository: v.optional(v.string()),
    target: v.string(),
    sha: v.string(),
    // The hostname of the machine that pushed.
    machine: v.optional(v.string()),
    started_by: v.optional(v.object({
      kind: v.union(v.literal("person"), v.literal("role"), v.literal("line"), v.literal("source"), v.literal("cli")),
      name: v.string(),
      user_id: v.optional(v.id("users")),
      role_id: v.optional(v.id("org_roles")),
    })),
    // Uncommitted files under the target's sources at the last save.
    dirty: v.number(),
    // The net change of the row's saves against what the target ran before the row began, by name (as deploys.adds):
    // a save's add of a name the row dropped takes it off drops, and its drop of a name the row added takes it off adds.
    adds: v.array(v.string()),
    drops: v.array(v.string()),
    created_at: v.number(),
    // The last save.
    live_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_workspace_target_live", ["workspace", "target", "live_at"])
    .index("by_workspace_target_machine_sha", ["workspace", "target", "machine", "sha", "created_at"]),

  // Read-through cache of repository content fetched with the GitHub App
  // token for the source browser and history pages: branch lists, trees,
  // blobs, commit logs and blame. Keyed by (repository, kind, ref, path).
  // Rows are re-fetched when older than their kind's TTL (repos.ts) and never
  // synced to the client store; the pages read them per view.
  repo_cache: defineTable({
    team_id: v.id("teams"),
    repository: v.string(),
    // branches | tree | blob | log | blame | compare
    kind: v.string(),
    ref: v.string(),
    path: v.string(),
    // Resolved commit sha for ref (a branch name resolves to its tip).
    sha: v.optional(v.string()),
    // JSON payload for structured kinds; raw text for blobs.
    content: v.string(),
    size: v.optional(v.number()),
    truncated: v.optional(v.boolean()),
    etag: v.optional(v.string()),
    fetched_at: v.number(),
    // Set on a row a local checkout published (repos.ingestLocal,
    // answerLocalRead): the workspace key of the team it was published to.
    // The repository name on such a row is the publisher's own claim, so the
    // row is read and replaced only inside that workspace. Absent on a row
    // fetched from GitHub with an installation token, and on rows from before
    // this field, which are read only through an installation.
    local_workspace: v.optional(v.string()),
  })
    .index("by_key", ["repository", "kind", "ref", "path"])
    .index("by_team_fetched", ["team_id", "fetched_at"])
    // Pruning asks one question across every team: what has not been read in a
    // week. by_team_fetched cannot answer it without walking the teams, so the
    // sweep gets an index of its own and reads only rows it is going to delete.
    .index("by_fetched", ["fetched_at"]),

  // A team member's local checkout that publishes a repository's git metadata
  // into repo_cache through the daemon (repos.ingestLocal), which is what makes
  // a repository browsable with no GitHub App installation at all. One row per
  // person and checkout root. team_id comes from the directory mapping that
  // already shares that person's sessions from this path: sharing the sessions
  // is what shares the source. `enabled` is the person's own switch.
  repo_sources: defineTable({
    user_id: v.id("users"),
    team_id: v.id("teams"),
    repository: v.string(),
    root: v.string(),
    remote_url: v.optional(v.string()),
    device_label: v.optional(v.string()),
    default_branch: v.optional(v.string()),
    head_sha: v.optional(v.string()),
    enabled: v.boolean(),
    last_synced_at: v.number(),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_user_root", ["user_id", "root"])
    .index("by_repository", ["repository"])
    .index("by_team_id", ["team_id"])
    // Whether a team holds a checkout of a repository (workflows.ts workspaceFactsForCli).
    .index("by_team_repository", ["team_id", "repository"]),

  ...repoReadTables,

  team_activity_events: defineTable({
    team_id: v.id("teams"),
    actor_user_id: v.id("users"),
    event_type: v.union(
      v.literal("session_started"),
      v.literal("session_completed"),
      v.literal("commit_pushed"),
      v.literal("member_joined"),
      v.literal("member_left"),
      v.literal("pr_created"),
      v.literal("pr_merged")
    ),
    title: v.string(),
    description: v.optional(v.string()),
    timestamp: v.number(),
    related_conversation_id: v.optional(v.id("conversations")),
    related_commit_sha: v.optional(v.string()),
    related_pr_id: v.optional(v.id("pull_requests")),
    metadata: v.optional(v.object({
      duration_ms: v.optional(v.number()),
      message_count: v.optional(v.number()),
      git_branch: v.optional(v.string()),
      files_changed: v.optional(v.number()),
      insertions: v.optional(v.number()),
      deletions: v.optional(v.number()),
    })),
  })
    .index("by_team_id", ["team_id"])
    .index("by_team_timestamp", ["team_id", "timestamp"])
    .index("by_actor", ["actor_user_id"])
    // Time-bounded actor reads: activity charts scan a trailing window, and a
    // long-lived account accumulates far more events than any window shows.
    .index("by_actor_timestamp", ["actor_user_id", "timestamp"]),

  // Per-day human-send counters (the "Typed" and "Words" chart metrics). One row per
  // (user, team, UTC day); `hours` holds 24 UTC-hour buckets. Written at
  // message-insert time by messages.ts via lib/userSend.recordUserSend — a
  // send is a user-role message a person actually typed (noise-classified),
  // which is not reconstructable cheaply from `messages` after the fact.
  user_send_daily: defineTable({
    user_id: v.id("users"),
    team_id: v.optional(v.id("teams")),
    day_start: v.number(),
    total: v.number(),
    hours: v.array(v.number()),
    // Words typed, in total and per UTC hour.
    words: v.optional(v.number()),
    word_hours: v.optional(v.array(v.number())),
    updated_at: v.number(),
  })
    .index("by_user_day", ["user_id", "day_start"])
    .index("by_user_team_day", ["user_id", "team_id", "day_start"]),

  // One row per counted send (the rows user_send_daily sums), so the Prompts
  // page reads a team's day of sends without scanning its sessions. Carries
  // the prompt as displayed, clipped, because a message row can hold inline
  // images and a day of them would pass a query's read limit. Written beside
  // the counter in recordSendFor and emptied with it by a send rebuild
  // (sendBackfill).
  user_sends: defineTable({
    user_id: v.id("users"),
    team_id: v.optional(v.id("teams")),
    conversation_id: v.id("conversations"),
    message_id: v.id("messages"),
    timestamp: v.number(),
    words: v.number(),
    text: v.string(),
    clipped: v.boolean(),
    // A decision answer: the question it answered, and whether it picked an
    // option (shown, not counted as typing) or was written.
    decision: v.optional(v.object({ question: v.string(), picked: v.boolean() })),
  })
    .index("by_team_timestamp", ["team_id", "timestamp"])
    .index("by_message", ["message_id"])
    // One person's sends across every team and their personal workspace,
    // newest first: the Messages feed (userSends.mine).
    .index("by_user_timestamp", ["user_id", "timestamp"])
    // One session's sends in order: what the person typed there, which the priorities classifier reads.
    .index("by_conversation_timestamp", ["conversation_id", "timestamp"])
    .searchIndex("search_text", { searchField: "text", filterFields: ["user_id"] }),

  // One person's typed sends in one session on one UTC day, in quarter-hour
  // slots: the user_sends rows of that person, session and day that are not
  // an option pick, counted. The priority strip reads these rather than every
  // send (lib/sessionSendDaily.ts). Written beside each user_sends row,
  // deleted with the session, emptied by a send rebuild (sendBackfill) and
  // rebuilt from user_sends by sessionSendBackfill.
  session_send_daily: defineTable({
    user_id: v.id("users"),
    conversation_id: v.id("conversations"),
    day_start: v.number(),
    quarters: v.array(v.number()),
    total: v.number(),
    last_at: v.number(),
  })
    .index("by_user_day", ["user_id", "day_start"])
    .index("by_conversation_user_day", ["conversation_id", "user_id", "day_start"]),

  // Per-day token and spend counters (the "Tokens" and "Spend" chart
  // metrics). One row per (user, team, UTC day), 24 UTC-hour buckets each;
  // spend is dollars at API list price. Never written by a transcript insert:
  // the insert adds to its own session's usage_pending rows and a scheduled
  // fold moves them here (lib/usageDaily.ts).
  user_usage_daily: defineTable({
    user_id: v.id("users"),
    team_id: v.optional(v.id("teams")),
    day_start: v.number(),
    // Set on the row holding sessions nobody was watching
    // (isUnattendedConversation); a day has one row of each.
    unattended: v.optional(v.boolean()),
    token_hours: v.array(v.number()),
    spend_hours: v.array(v.number()),
    // The part of spend_hours that priority sessions and the sessions nested
    // under them spent (lib/prioritySessionRow.spendsForPrioritySession), the
    // running count the priority-session spend cap reads (lib/prioritySpend).
    priority_spend_hours: v.optional(v.array(v.number())),
    updated_at: v.number(),
  })
    .index("by_user_day", ["user_id", "day_start"])
    .index("by_user_team_day", ["user_id", "team_id", "day_start"]),

  // A person's week with coding agents (shared contracts/weeklyCard): one row
  // per (user, local Monday). `stats` is built by weeklyCards.generate and
  // never holds a title, prompt, path or teammate; project names ride in it
  // but reach the public page only with show_projects. share_token is the
  // publicShare "card" kind's link; while it is set, the options are locked so
  // nothing reaches the page that the owner did not confirm.
  weekly_cards: defineTable({
    user_id: v.id("users"),
    workspace: v.string(),
    week_key: v.string(),
    week_start: v.number(),
    tz: v.string(),
    stats: v.any(),
    generated_at: v.number(),
    show_projects: v.optional(v.boolean()),
    show_tokens: v.optional(v.boolean()),
    share_token: v.optional(v.string()),
    // When the Monday sweep told the owner this week's card is ready.
    notified_at: v.optional(v.number()),
  })
    .index("by_user_week", ["user_id", "week_key"])
    .index("by_share_token", ["share_token"]),

  // A session's usage not yet folded into user_usage_daily, per UTC day.
  usage_pending: defineTable({
    conversation_id: v.id("conversations"),
    day_start: v.number(),
    // The account (email) the session's machine ran on when these turns
    // landed, so the fold can split a person's tokens by account
    // (account_usage_daily). Absent when the machine reports no account.
    account: v.optional(v.string()),
    token_hours: v.array(v.number()),
    spend_hours: v.array(v.number()),
  }).index("by_conversation_day", ["conversation_id", "day_start"]),

  // Per-day session-activity counters behind the profile contribution graph,
  // the hour punchcard and the team charts. One row per (user, team, UTC day,
  // attended or not); each counter holds 24 UTC-hour buckets. The raw sources (a year of
  // `team_activity_events`, `session_insights` and `conversations`) are one row
  // per session — tens of thousands for an active account, which blew the
  // per-transaction system-operation ceiling and made the profile fail. A day
  // is rolled up once (lib/activityDaily.ts) and read as one small row after
  // that; only today and yesterday are still computed from the raw rows.
  // `day_sessions` is the distinct sessions credited to the day, which per-hour
  // buckets cannot reconstruct (one session touches several hours).
  user_activity_daily: defineTable({
    user_id: v.id("users"),
    // The row's own routing team, matching the scope filter the profile
    // queries apply (a conversation's team_id, an event's team_id). Absent for
    // activity that carried no team.
    team_id: v.optional(v.id("teams")),
    day_start: v.number(),
    // Set on the row holding sessions nobody was watching
    // (isUnattendedConversation); a day has one row of each.
    unattended: v.optional(v.boolean()),
    hours: v.array(v.number()),
    msgs: v.array(v.number()),
    sessions: v.array(v.number()),
    day_sessions: v.number(),
    // Distinct project basenames worked on that day (a COUNT, never names —
    // the public contribution graph shows "N sessions on M projects").
    projects: v.number(),
    // The same counters over the sessions the owner SHARES with this team
    // (createTeamFeedFilter's rule at rollup time). A teammate's view of the
    // profile reads these; the owner and the anonymized public graph read the
    // totals above. A session whose conversation row is gone counts as shared:
    // the fallback sources carry no privacy facts, only a tally.
    shared_hours: v.array(v.number()),
    shared_msgs: v.array(v.number()),
    shared_sessions: v.array(v.number()),
    shared_day_sessions: v.number(),
    shared_projects: v.number(),
    updated_at: v.number(),
  })
    .index("by_user_day", ["user_id", "day_start"])
    .index("by_user_team_day", ["user_id", "team_id", "day_start"]),

  // Side answers (`/btw` in the composer, sideAnswers.ts): one person's
  // question about a conversation, answered by the cheap model over its synced
  // transcript and never sent to the agent. Private to the asker; readable only
  // while the asker can still read the conversation. `client_id` is the id the
  // composer's optimistic row carried, so the server row supersedes it.
  side_answers: defineTable({
    conversation_id: v.id("conversations"),
    user_id: v.id("users"),
    client_id: v.string(),
    question: v.string(),
    status: v.union(v.literal("pending"), v.literal("answered"), v.literal("failed")),
    answer: v.optional(v.string()),
    citations: v.optional(v.array(v.object({ line: v.number(), message_id: v.string() }))),
    unread: v.optional(v.object({ after: v.number(), before: v.number() })),
    error_code: v.optional(v.string()),
    error_message: v.optional(v.string()),
    created_at: v.number(),
    answered_at: v.optional(v.number()),
  })
    .index("by_conversation_user", ["conversation_id", "user_id", "created_at"])
    .index("by_user", ["user_id"])
    .index("by_client_id", ["client_id"]),

  session_insights: defineTable({
    conversation_id: v.id("conversations"),
    team_id: v.optional(v.id("teams")),
    actor_user_id: v.id("users"),
    source: v.union(
      v.literal("idle"),
      v.literal("commit"),
      v.literal("manual"),
      v.literal("periodic")
    ),
    generated_at: v.number(),
    summary: v.string(),
    headline: v.optional(v.string()),
    key_changes: v.optional(v.array(v.string())),
    timeline: v.optional(v.array(v.object({
      t: v.string(),
      event: v.string(),
      type: v.string(),
      session_title: v.optional(v.string()),
    }))),
    turns: v.optional(v.array(v.object({
      ask: v.string(),
      did: v.array(v.string()),
    }))),
    goal: v.optional(v.string()),
    what_changed: v.optional(v.string()),
    outcome_type: v.union(
      v.literal("shipped"),
      v.literal("progress"),
      v.literal("blocked"),
      v.literal("unknown")
    ),
    blockers: v.optional(v.array(v.string())),
    next_action: v.optional(v.string()),
    themes: v.array(v.string()),
    confidence: v.optional(v.number()),
    // Where the human redirected the agent, and the choices the session took:
    // the raw material project_memory consolidates (shared/contracts/projectMemory).
    corrections: v.optional(v.array(v.object({ said: v.string(), instead: v.string() }))),
    decisions: v.optional(v.array(v.object({ title: v.string(), why: v.string() }))),
    metadata: v.optional(v.object({
      commit_shas: v.optional(v.array(v.string())),
      pr_numbers: v.optional(v.array(v.number())),
      files_touched: v.optional(v.array(v.string())),
    })),
  })
    .index("by_conversation_id", ["conversation_id"])
    .index("by_team_generated_at", ["team_id", "generated_at"])
    .index("by_actor_generated_at", ["actor_user_id", "generated_at"]),

  // One row per conversation: the composer's suggested replies, generated
  // against a specific tail message (anchor). Storing them (rather than
  // returning from the action) makes them reactive and shared across the
  // owner's devices, and the anchor doubles as the dedupe key — same anchor,
  // no regeneration. An empty suggestions array is a valid, stored outcome:
  // "the model looked and found nothing confident", which must also not retry.
  composer_suggestions: defineTable({
    conversation_id: v.id("conversations"),
    user_id: v.id("users"),
    anchor_message_uuid: v.string(),
    suggestions: v.array(v.string()),
    generated_at: v.number(),
  }).index("by_conversation_id", ["conversation_id"]),

  // Append-only record of what the person did with the suggestion shown for
  // one agent turn: sent it as-is, edited it first, or passed it over for
  // their own words ("dismissed" is a retired literal on old rows). It holds
  // no text of theirs: what they sent is read from the transcript after the
  // anchor (getRecentOutcomes), so deleting or redacting the session reaches
  // it. Rows belong to their conversation (conversationRows) and account
  // (accountDelete).
  suggestion_outcomes: defineTable({
    user_id: v.id("users"),
    conversation_id: v.id("conversations"),
    anchor_message_uuid: v.string(),
    // The suggestion taken; for "ignored", the one on show when they typed.
    suggestion: v.string(),
    outcome: v.union(v.literal("sent"), v.literal("edited"), v.literal("ignored"), v.literal("dismissed")),
    // What was offered for the turn. Absent on rows recorded before Nov 2026,
    // which never reported "ignored" and so stay out of the take rate.
    shown: v.optional(v.array(v.string())),
    // How many trailing characters of the sent message the person typed (a
    // count, not the words): what the composer folded in ahead of them, such
    // as quotes and proposal answers, is not theirs.
    typed_length: v.optional(v.number()),
    created_at: v.number(),
  })
    .index("by_user_created", ["user_id", "created_at"])
    .index("by_conversation_id", ["conversation_id"])
    .index("by_created", ["created_at"]),

  // Per-user mined composer-input corpus: how this user actually talks to
  // their agents. `phrases` are recurring multi-word fragments mined across
  // inputs (each counted once per message); `frequent` is repeated whole
  // multi-word inputs; `recent` preserves the newest inputs in order for
  // style evidence. Refreshed lazily by the suggestions action past its TTL.
  suggestion_profiles: defineTable({
    user_id: v.id("users"),
    frequent: v.array(v.object({ text: v.string(), count: v.number() })),
    phrases: v.optional(v.array(v.object({ text: v.string(), count: v.number() }))),
    // Generalized habits mined by LLM: what the user recurrently asks for,
    // abstracted from topic ("demands e2e verification before accepting
    // work"), with one real quote as voice evidence. The suggester APPLIES
    // these to the current conversation instead of replaying old messages.
    patterns: v.optional(v.array(v.object({
      pattern: v.string(),
      example: v.string(),
      count: v.number(),
    }))),
    // Reusable prompts mined by LLM: full-text directives the user resends
    // across sessions near-verbatim ("you are a world class product
    // engineer… do another 10 rounds"). Unlike pattern examples these are
    // MEANT to be replayed, adapted to the current conversation.
    prompts: v.optional(v.array(v.object({
      text: v.string(),
      count: v.number(),
    }))),
    recent: v.array(v.string()),
    generated_at: v.number(),
  }).index("by_user_id", ["user_id"]),

  day_timelines: defineTable({
    user_id: v.id("users"),
    team_id: v.optional(v.id("teams")),
    date: v.string(),
    events: v.array(v.object({
      time: v.number(),
      t: v.string(),
      event: v.string(),
      type: v.string(),
      session_id: v.optional(v.id("conversations")),
      session_title: v.optional(v.string()),
      project: v.optional(v.string()),
    })),
    narrative: v.optional(v.string()),
    generated_at: v.number(),
  })
    .index("by_user_date", ["user_id", "date"])
    .index("by_team_date", ["team_id", "date"]),

  // A digest of a day, week or month. Two kinds of row share the table: a
  // person's digest (user_id set, events listed) and a team's Changes edition
  // (user_id unset, keyed by team, repository, scope and date), which carries
  // its standfirst in `narrative` and points at change_stories by story_key.
  digests: defineTable({
    user_id: v.optional(v.id("users")),
    team_id: v.optional(v.id("teams")),
    scope: v.union(v.literal("day"), v.literal("week"), v.literal("month")),
    date: v.string(),
    narrative: v.string(),
    events: v.optional(v.array(v.object({
      time: v.number(),
      t: v.string(),
      event: v.string(),
      type: v.string(),
      session_id: v.optional(v.id("conversations")),
      session_title: v.optional(v.string()),
      project: v.optional(v.string()),
    }))),
    session_count: v.optional(v.number()),
    generated_at: v.number(),
    // Team edition fields (docs/proposals/changes-page.md 7.5).
    repository: v.optional(v.string()),
    headline: v.optional(v.string()),
    lead_story_key: v.optional(v.string()),
    section_order: v.optional(v.array(v.string())),
    brief_story_keys: v.optional(v.array(v.string())),
    releases: v.optional(v.array(changeReleaseValidator)),
    stats: v.optional(v.object({
      commits: v.number(),
      stories: v.number(),
      releases: v.number(),
      people: v.number(),
      sessions: v.number(),
      private_sessions: v.number(),
    })),
    inputs_hash: v.optional(v.string()),
    model: v.optional(v.string()),
    input_tokens: v.optional(v.number()),
    output_tokens: v.optional(v.number()),
    cost_usd: v.optional(v.number()),
    // What the row spent under one prompt version: the daily cap counts this,
    // so a new version's rollout starts from zero while cost_usd keeps the total.
    cap_version: v.optional(v.string()),
    cap_cost_usd: v.optional(v.number()),
    // facts: stats headline only; written: prose for a live day; final: the
    // pass after the day ended; failed: prose unavailable, facts stay.
    status: v.optional(v.union(
      v.literal("facts"),
      v.literal("written"),
      v.literal("final"),
      v.literal("failed"),
    )),
    // When the team's daily prose cap first left a story or the edition of
    // this day unwritten. Independent of status: a written edition can be capped.
    capped_at: v.optional(v.number()),
    // Week editions (scope "week", date an ISO week `2026-W40`, changesWeek.ts):
    // the week's biggest stories by key, lead first, and its area totals.
    top_story_keys: v.optional(v.array(v.string())),
    area_totals: v.optional(v.array(v.object({ area: v.string(), stories: v.number(), files: v.number() }))),
    // The week build scheduled by a day edition finalizing, while it waits.
    scheduled_id: v.optional(v.id("_scheduled_functions")),
  })
    .index("by_user_scope_date", ["user_id", "scope", "date"])
    .index("by_team_scope_date", ["team_id", "scope", "date"])
    .index("by_team_repo_scope_date", ["team_id", "repository", "scope", "date"]),

  // One story of a team's Changes edition: one intent, built from the commits
  // and team-visible sessions behind it (docs/proposals/changes-page.md 7.1,
  // 8.1). Team-only by construction, so no `workspace` key: every input passed
  // teamVisibleInputs() when the row was written, and private sessions appear
  // only as a count. `date` is the team-local day (lib/teamDay.ts).
  change_stories: defineTable({
    team_id: v.id("teams"),
    repository: v.string(),
    date: v.string(),
    story_key: v.string(),
    area: v.string(),
    branch: v.string(),
    on_default_branch: v.boolean(),
    commit_shas: v.array(v.string()),
    conversation_ids: v.array(v.id("conversations")),
    pr_ids: v.array(v.id("pull_requests")),
    author_names: v.array(v.string()),
    actor_user_ids: v.array(v.id("users")),
    insertions: v.number(),
    deletions: v.number(),
    files_changed: v.number(),
    area_counts: v.record(v.string(), v.number()),
    release: v.optional(changeReleaseValidator),
    risks: v.array(v.object({ code: v.string(), evidence: v.array(v.string()) })),
    first_at: v.number(),
    last_at: v.number(),
    // Deterministic text from layer 0 first, replaced by prose when it lands.
    headline: v.string(),
    dek: v.string(),
    body: v.optional(v.string()),
    kind: v.string(),
    importance: v.number(),
    why_source: v.optional(v.union(
      v.literal("session"),
      v.literal("commit"),
      v.literal("pr"),
      v.literal("none"),
    )),
    risk_lines: v.optional(v.record(v.string(), v.string())),
    // Screenshots and pages its sessions made (lib/storyScreens), shown
    // whether or not prose placed them. Gated and cleared like the body.
    screens: v.optional(v.array(storyScreenValidator)),
    prose_status: v.union(
      v.literal("pending"),
      v.literal("written"),
      v.literal("failed"),
      v.literal("skipped"),
    ),
    // Prose calls that failed since the inputs last moved; a failed story is
    // retried until this reaches PROSE_ATTEMPTS (changes.ts).
    prose_attempts: v.optional(v.number()),
    inputs_hash: v.string(),
    generated_at: v.optional(v.number()),
    model: v.optional(v.string()),
    input_tokens: v.optional(v.number()),
    output_tokens: v.optional(v.number()),
    cost_usd: v.optional(v.number()),
    // As on digests: spend under one prompt version, which the daily cap counts.
    cap_version: v.optional(v.string()),
    cap_cost_usd: v.optional(v.number()),
    private_session_count: v.number(),
  })
    .index("by_team_repo_date", ["team_id", "repository", "date"])
    .index("by_team_date", ["team_id", "date"])
    .index("by_story_key", ["story_key"])
    // The per-team daily prose cap sums cost over rows generated today.
    .index("by_team_generated_at", ["team_id", "generated_at"]),

  // Which visible session (and its owner) fed which story, so a visibility
  // or membership change finds the stories to reset without a scan.
  change_story_inputs: defineTable({
    story_id: v.id("change_stories"),
    team_id: v.id("teams"),
    conversation_id: v.id("conversations"),
    owner_id: v.id("users"),
    // The mode the story was built at. A rebuild at a narrower mode resets
    // the prose. Absent reads as `full`, the widest.
    mode: v.optional(v.union(v.literal("summary"), v.literal("full"))),
  })
    .index("by_story", ["story_id"])
    .index("by_conversation", ["conversation_id"])
    .index("by_owner", ["owner_id", "team_id"]),

  // A team day whose Changes edition needs rebuilding, debounced: the first
  // mark schedules one rebuild and later marks ride it (changes-page.md 7.7).
  // `since` is the first mark; a row older than 15 minutes reads as stale.
  change_dirty: defineTable({
    team_id: v.id("teams"),
    repository: v.string(),
    date: v.string(),
    since: v.number(),
    scheduled_id: v.optional(v.id("_scheduled_functions")),
  }).index("by_key", ["team_id", "repository", "date"]),

  notifications: defineTable({
    recipient_user_id: v.id("users"),
    type: v.union(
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
      // Team chat. By default ordinary chatter produces unread state only —
      // never a notification row, never a push. A direct message is one
      // exception (addressed to you by construction, it notifies like a
      // mention); chat_post is the other: a plain channel line, written only
      // for members who set that channel's notify level to "all".
      v.literal("chat_mention"),
      v.literal("chat_reply"),
      v.literal("chat_here"),
      v.literal("chat_dm"),
      // Someone added you to a private channel or a group message.
      v.literal("chat_added"),
      v.literal("chat_post"),
      // One machine's daemon event loop froze past the budget in the last hour
      // (daemonLogs.checkDeviceLoopFreeze). Entity is the device, not a session:
      // the whole machine is late, not one conversation.
      v.literal("daemon_overloaded"),
      // A laptop under sustained CPU or memory pressure, announced from the
      // sample that confirmed it (machineResources.storeResourceSnapshot).
      v.literal("machine_overloaded"),
      // A team machine's admin daemon, which runs joins and removals, has not
      // beaten for an hour (teamHosts.noticeDownAdminDaemons). To the admin.
      v.literal("daemon_down"),
      // Something happened to the person's shared data folders without them (lib/dataSyncNotice.ts).
      v.literal("shared_folders"),
      // A role telling a person who reports to it that a high priority goal
      // has stalled (org-roles-run-work.md R6); one a day at most.
      v.literal("goal_stall"),
      // The needs-input digest: one row naming every session that started
      // waiting inside the window. Names a conversation only when one session
      // waits; naming several, it points at the inbox.
      v.literal("sessions_need_input"),
      // New messages in a session the recipient subscribed to every message of.
      v.literal("session_activity"),
      // A teammate opened one of their machines to a team you are on, so you
      // can now start sessions there (devices.performSetDeviceShares).
      v.literal("device_shared"),
      // The line (the-line-end-to-end.md LE16): a change card waits on the
      // recipient, a cause's change shipped, a watched cause reopened.
      v.literal("card_waiting"),
      v.literal("change_shipped"),
      v.literal("cause_reopened"),
      // A deploy took off what the recipient's uncommitted push had put on its
      // target (deploys.noticeDroppedWork). Entity is the dropping deploy.
      v.literal("deploy_dropped_work"),
      // A deploy that went out by itself (policy auto) failed, addressed to the person it ran as (deploys.onDeployStatus).
      v.literal("auto_deploy_failed"),
      v.literal("deploy_behind"), // a target stays behind main past its deadline (deployBehind.ts)
      // Production is still paused and the recipient lifts it (deployPause.remindPauses), in working hours.
      v.literal("production_paused"),
      // The last blocker of a task assigned to the recipient cleared and no
      // session owns it (taskWaits.onUnblocked, task-graph.md TG2).
      v.literal("task_unblocked"),
      // Someone outside a decision's people answered or dismissed it for
      // them (sessionDecisions.noticeAnsweredForPeople).
      v.literal("decision_answered_for_you"),
      // A teammate passed the recipient one of their priorities (priorityHandoff.ts).
      v.literal("priority_passed"),
      // A decision handed to the recipient with a note: passed by a teammate,
      // or escalated to them as the owner's manager or an admin (decisionHandoff.ts).
      v.literal("decision_passed"),
      v.literal("decision_escalated"),
      v.literal("decision_assigned"),
      // A card waiting on the recipient: every card one session asked in one turn (lib/decisionPush.ts).
      v.literal("decision_waiting"),
      // A session of the recipient's pinned itself blocked on them (lib/blockedPush.ts).
      v.literal("session_blocked"),
      // A comment in the thread of a decision the recipient owns or takes part in (decisionThread.ts).
      v.literal("decision_comment"),
      v.literal("decision_time_moved"),
      // Finding a team by work email (teamDiscovery.ts): someone asked to
      // join (to its admins), and an admin let them in (to them).
      v.literal("team_join_request"),
      v.literal("team_join_approved"),
      // A passkey added to or removed from the recipient's account (passkeys.ts).
      v.literal("passkey_changed"),
      // The person's weekly card is ready to look at and share (weeklyCards.ts).
      v.literal("weekly_card"),
      // A metric watch that names the recipient crossed its line, is still
      // past it, or recovered (metricAlerts.ts).
      v.literal("metric_alert"),
      // A role's standing session failed over off a quiet host, or could not
      // (roleFailover.ts). Entity is the role: it opens the role's page.
      v.literal("role_moved"),
      // An agent's own alert to the person who owns its session (`cast alert`,
      // notificationRouter.agentNoticeCore). Entity is the session.
      v.literal("agent_notice")
    ),
    actor_user_id: v.optional(v.id("users")),
    // Display identity for actors without an account (an anonymous artifact
    // commenter): name + avatar snapshot, used when actor_user_id is absent.
    actor_name: v.optional(v.string()),
    actor_avatar: v.optional(v.string()),
    comment_id: v.optional(v.union(v.id("comments"), v.id("review_comments"))),
    conversation_id: v.optional(v.id("conversations")),
    // What it opens; the literals say what each id names (lib/notificationTypes.ts).
    entity_type: v.optional(ENTITY_TYPE),
    entity_id: v.optional(v.string()),
    // The exact chat message a chat notification points at. entity_id names the
    // channel; this names the row inside it, so the bell, the toast and the phone
    // all deep-link to the same message instead of "the channel, somewhere".
    // Routing goes through entity_type + these ids, never through `link` — `link`
    // is for pages outside the app and web opens it in a new tab.
    chat_message_id: v.optional(v.id("chat_messages")),
    // Deep link the notification opens (e.g. codecast.sh/a/<slug>?c=<comment>
    // — the artifact page opens that comment thread). Takes precedence over
    // the entity_type route when present.
    link: v.optional(v.string()),
    message: v.string(),
    read: v.boolean(),
    created_at: v.number(),
    // Delivery state for an unread agent alert's idempotency and urgent upgrade.
    // Optional so existing rows need no backfill; absent reads as not urgent.
    time_sensitive: v.optional(v.boolean()),
    // A row that belongs in the list but must not interrupt: no desktop
    // banner, no push. The needs-input digest writes these while its window is
    // open, then one aggregate row carries the alert for all of them.
    quiet: v.optional(v.boolean()),
    // How many events this one row stands for, when a burst folded into it
    // (tasks.ts foldMachineAssignment). Absent means one.
    fold_count: v.optional(v.number()),
  })
    .index("by_recipient", ["recipient_user_id"])
    .index("by_recipient_read", ["recipient_user_id", "read"])
    .index("by_recipient_created", ["recipient_user_id", "created_at"])
    // Global recency scan for the email digest sweep (emails/digest.ts): find
    // recently-created unread rows without touching every user.
    .index("by_created", ["created_at"])
    // Session-state notifications (ready / needs permission / error) replace
    // per (recipient, conversation) instead of stacking — this is the lookup
    // for the row(s) being superseded.
    .index("by_recipient_conversation", ["recipient_user_id", "conversation_id"])
    // One person's notices about one thing: an approval card's notice is not repeated while one is unread (changeApprovalCards).
    .index("by_recipient_entity", ["recipient_user_id", "entity_id"]),

  // "A human is at a desktop surface" — one row per user, heartbeat-written by
  // the web/Electron client while visible (pushRouter.reportPresence). This is
  // presence of the PERSON (input recency), distinct from daemon liveness
  // (users.daemon_last_seen tracks the machine's agent). Read at push time to
  // decide whether the phone needs a copy; goes stale on its own when the tab
  // closes or the machine sleeps.
  user_presence: defineTable({
    user_id: v.id("users"),
    surface: v.string(),
    last_seen: v.number(),
    last_input_at: v.number(),
    focused: v.boolean(),
    updated_at: v.number(),
    // The conversation this person has open right now, as their focused
    // window reports it (usePresenceReporter). Written only when it changes,
    // so the heartbeat stays the one regular write on this hot row. Readers
    // (teams.getTeamMembers) reveal it only to callers who can open that
    // conversation, and never off a stale row: a closed tab stops reporting
    // and the id goes with it.
    viewing_conversation_id: v.optional(v.id("conversations")),
    viewing_since: v.optional(v.number()),
    // The viewed conversation's access fields, copied when the id is written
    // and refreshed by patchConversationVisibility (the one writer of the
    // mutable ones), so the roster gates the id without reading the
    // conversation: a read there re-ran getTeamMembers for every subscriber
    // at the viewed session's streaming rate (ct-92571).
    viewing_access: v.optional(v.object({
      user_id: v.id("users"),
      team_id: v.optional(v.id("teams")),
      is_private: v.boolean(),
      team_visibility: v.optional(v.string()),
      started_at: v.optional(v.number()),
    })),
  }).index("by_user", ["user_id"])
    .index("by_viewing_conversation", ["viewing_conversation_id"]),

  // Which session each of a person's clients had open, and when (`cast
  // viewed`). Append-only apart from closing: one row per stretch a focused,
  // visible client showed one conversation. `client_id` is one window or app
  // process, `surface` its kind (desktop, web, ios, android). The write rule
  // and its timings are in lib/sessionViews.ts; rows go after 120 days.
  // Read only by the person themselves, never by teammates.
  session_views: defineTable({
    user_id: v.id("users"),
    surface: v.string(),
    client_id: v.string(),
    conversation_id: v.id("conversations"),
    since: v.number(),
    // The last report that confirmed this view; a quiet client's row ends here.
    seen_at: v.number(),
    until: v.optional(v.number()),
    // Why the row closed, set with `until` (lib/sessionViews.ts VIEW_CLOSE_REASONS).
    closed_by: v.optional(v.union(
      v.literal("change"), v.literal("blur"), v.literal("hidden"), v.literal("stale"), v.literal("idle"),
    )),
  }).index("by_user_since", ["user_id", "since"])
    .index("by_user_conversation", ["user_id", "conversation_id", "since"])
    .index("by_user_client_open", ["user_id", "client_id", "until"])
    .index("by_until_seen", ["until", "seen_at"])
    .index("by_since", ["since"]),

  // Mobile push staging (pushRouter.ts). Rows wait out a routing delay (short
  // away-debounce, or a longer hold while the desktop is active), then a
  // per-user flush sends everything pending as ONE push — a burst of
  // notifications aggregates instead of buzzing the phone N times. Rows whose
  // notification is read (or superseded away) before the flush are dropped.
  // Rows are deleted on send; the table only ever holds in-flight pushes.
  push_outbox: defineTable({
    user_id: v.id("users"),
    notification_id: v.optional(v.id("notifications")),
    type: v.optional(v.string()),
    title: v.string(),
    // iOS second line ("#team", "thread · #team"). Only a single-row flush
    // shows it — a batch collapses to counts where a subtitle would lie.
    subtitle: v.optional(v.string()),
    body: v.string(),
    data: v.optional(v.any()),
    created_at: v.number(),
    due_at: v.number(),
    deferred: v.boolean(),
  }).index("by_user", ["user_id"]),

  push_ring: defineTable({
    user_id: v.id("users"),
    workspace: v.string(),
    epoch: v.string(),
    seq: v.number(),
    key: v.string(),
    type: v.optional(v.string()),
    title: v.string(),
    subtitle: v.optional(v.string()),
    body: v.string(),
    data: v.optional(v.any()),
    channel_id: v.optional(v.string()),
    interruption_level: v.optional(v.string()),
    created_at: v.number(),
  }).index("by_user_seq", ["user_id", "seq"]),

  // The Lock Screen Live Activity: one row per user, the phone's side of the
  // merged strip (liveActivity.ts). Holds the two APNs credentials ActivityKit
  // hands out — the push-to-start token (iOS 17.2+, starts an activity while
  // the app is closed) and the per-activity update token — plus the coalescing
  // clocks the refresh uses to decide start / update / end / wait. One row per
  // user mirrors users.push_token: one phone per account for now.
  live_activities: defineTable({
    user_id: v.id("users"),
    // Which APNs host the tokens belong to. Reported by the device from its
    // build configuration: a development build's tokens only work on sandbox.
    environment: v.union(v.literal("production"), v.literal("sandbox")),
    push_to_start_token: v.optional(v.string()),
    push_to_start_token_at: v.optional(v.number()),
    // The running activity. Both come from the device after the activity
    // exists (ActivityKit assigns the id); until they arrive updates cannot be
    // addressed and the refresh waits out the start grace.
    activity_id: v.optional(v.string()),
    activity_token: v.optional(v.string()),
    // When a start push went out (no id yet). Cleared when the id lands or the
    // activity ends; while set and inside the grace, no second start goes out.
    start_sent_at: v.optional(v.number()),
    last_push_at: v.optional(v.number()),
    // liveActivityStateKey / liveActivityStatusKey of the last pushed state, so
    // an unchanged derivation pushes nothing and a status change is urgent.
    last_state_key: v.optional(v.string()),
    last_status_key: v.optional(v.string()),
    // Refused relay sends (lib/liveActivityRefresh): the digest of the start or
    // update being retried, its attempt count, and the time before which nothing
    // is sent. An end keeps its final picture and its own count in pending_end,
    // because its binding has already left the running-activity fields.
    retry_key: v.optional(v.string()),
    retry_count: v.optional(v.number()),
    retry_after_at: v.optional(v.number()),
    pending_end: v.optional(v.object({
      token: v.string(),
      activity_id: v.string(),
      environment: v.union(v.literal("production"), v.literal("sandbox")),
      content_state: v.any(),
      attempts: v.number(),
      // When the end was handed to the push action. A lease: past it the end
      // counts as lost and goes out again (lib/liveActivityRefresh).
      in_flight_at: v.optional(v.number()),
    })),
    // The relay sends to production only; set once it has said it skips this row.
    relay_skip_logged: v.optional(v.boolean()),
    // The status key at the moment the person swiped the activity away. No
    // start goes out for that same picture: a dismissal is an answer, and
    // only a new event (a row entering, leaving or changing status) earns
    // another strip.
    dismissed_status_key: v.optional(v.string()),
    // The refresh is a single per-user job: a scheduled fire carries its due
    // stamp and stands down when the row has moved on to a newer one.
    refresh_due_at: v.optional(v.number()),
    updated_at: v.number(),
  })
    .index("by_user", ["user_id"]),

  // Fixed-window counters for the IP-keyed rate limiter (ipRateLimit.ts) used on
  // UNAUTHENTICATED endpoints (the auth relay, webhooks) — the existing per-user
  // rate_limits table can't cover them (no userId). Keyed per (endpoint, ip) so
  // counters distribute — no hot doc. Pruned hourly.
  ip_rate_limits: defineTable({
    key: v.string(),
    count: v.number(),
    window_start: v.number(),
  }).index("by_key", ["key"]),

  pending_permissions: defineTable({
    conversation_id: v.id("conversations"),
    session_id: v.string(),
    tool_name: v.string(),
    arguments_preview: v.string(),
    status: v.union(
      v.literal("pending"),
      v.literal("approved"),
      v.literal("denied"),
      v.literal("cancelled")
    ),
    created_at: v.number(),
    resolved_at: v.optional(v.number()),
    resolved_by: v.optional(v.id("users")),
    // Denormalized conversation owner so getAllRespondedPermissions can index by
    // (owner, resolved_at) instead of scanning the whole table — the scan made
    // that live per-daemon subscription re-run on every other user's writes.
    owner_user_id: v.optional(v.id("users")),
    // Claude Code's permission_suggestions for this call (PermissionUpdate
    // objects, as the PermissionRequest hook handed them over). The card shows
    // them as the rules "Always allow" would add.
    suggestions: v.optional(v.array(v.any())),
    // The answer beyond approve/deny: the reason a denial sends the model, and
    // whether an approval keeps the suggested rules.
    deny_message: v.optional(v.string()),
    remember: v.optional(v.boolean()),
    // Who is asking, for the card: the subagent's type when a subagent raised
    // the prompt, and whether it is Claude Code's built-in safety check (a
    // prompt raised in bypass mode, such as an rm it cannot resolve). The
    // subagent's own conversation holds its steps up to the call.
    subagent_type: v.optional(v.string()),
    subagent_conversation_id: v.optional(v.id("conversations")),
    safety_check: v.optional(v.boolean()),
    // The agent's one-line account of the call, and what each rm in it would
    // delete as the daemon read the disk when the prompt opened.
    intent: v.optional(v.string()),
    removals: v.optional(v.array(permissionRemovalValidator)),
    // What the call asks for in codecast's own rule terms (shared/contracts
    // permissionRules.ts): the permission, the patterns it touches, and the
    // rules "always" would keep. An answer re-checks the session's other
    // pending rows against the rules it saved.
    rule_request: v.optional(ruleRequestValidator),
  })
    .index("by_conversation_status", ["conversation_id", "status"])
    .index("by_session", ["session_id"])
    .index("by_owner_resolved", ["owner_user_id", "resolved_at"]),

  // An explicit decision an agent hands to its human: one question, real
  // options, and enough context to choose without opening the session. Written
  // by `cast decide`; consumed by the web decision queue. The web answers
  // client-side through the normal message send pipeline; a server-side answer
  // (`cast decide answer`, a role under a grant, a stack auto default) delivers
  // through finalizeAnswer in sessionDecisions.ts.
  //
  // W2 (docs/architecture/decisions-as-documents.md D1): a decision is a
  // document with rich options, routed through the org as a race, bound to a
  // task and station, grouped into stacks.
  // Corrections and decisions consolidated per project from session insights,
  // in plain code (no inference). `workspace` is ACCESS, `team_id` is ROUTING
  // (see CLAUDE.md "Workspace access vs routing"); reads are one equality on
  // by_workspace_project. A row is promoted once seen in 2+ sessions or 3+ times.
  project_memory: defineTable({
    workspace: v.string(),
    team_id: v.optional(v.id("teams")),
    user_id: v.id("users"),
    project_path: v.string(),
    kind: v.union(v.literal("correction"), v.literal("decision")),
    text: v.string(),
    detail: v.optional(v.string()),
    count: v.number(),
    first_seen: v.number(),
    last_seen: v.number(),
    conversation_ids: v.array(v.id("conversations")),
    promoted: v.boolean(),
  }).index("by_workspace_project", ["workspace", "project_path"]),
  // One row per round of a plan, written once: it points at the version row that holds the text as it was asked and its hash (plan_versions, lib/planReview.ts), and keeps no copy. The doc holds the current text.
  plan_rounds: defineTable({
    plan_id: v.id("plans"),
    conversation_id: v.id("conversations"),
    round: v.number(),
    version_id: v.id("plan_versions"),
    path: v.optional(v.string()),
    created_at: v.number(),
  }).index("by_plan_round", ["plan_id", "round"]).index("by_conversation", ["conversation_id"]),
  // A note on a plan, kept with the round it was written on. Readable by whoever reads the session; sent once, stamped sent_at.
  plan_notes: defineTable({
    plan_id: v.id("plans"),
    conversation_id: v.id("conversations"),
    round: v.number(),
    author_id: v.id("users"),
    client_id: v.string(),
    quote: v.string(),
    body: v.string(),
    block_index: v.number(),
    created_at: v.number(),
    updated_at: v.number(),
    sent_at: v.optional(v.number()),
    // Goes up with each accepted text, and names the window that wrote it: two windows of one person are told apart by these, never by their clocks (lib/planReviewFlow writeNotes).
    rev: v.optional(v.number()),
    writer: v.optional(v.string()),
  }).index("by_plan_round", ["plan_id", "round"]).index("by_author_client", ["author_id", "client_id"]).index("by_conversation", ["conversation_id"])
    // One person's unsent notes of a plan, and a plan's newest sent ones: what a save and a press count and what the page reads, never the whole plan's notes.
    .index("by_plan_author_sent", ["plan_id", "author_id", "sent_at"]).index("by_plan_sent", ["plan_id", "sent_at"]),

  session_decisions: defineTable({
    conversation_id: v.id("conversations"),
    session_id: v.string(),
    // Denormalized owner so the queue subscription indexes by (user, status).
    // Rows created before W2 have no decision_inbox rows: listForUser falls
    // back to this field for them.
    user_id: v.id("users"),
    short_id: v.optional(v.string()), // "sd-N" from counters.nextShortId
    question: v.string(),
    // Markdown: the reasoning, the tradeoff, what happens under each choice.
    context_md: v.optional(v.string()),
    reask: v.optional(v.object({ previous: v.optional(v.string()), since: v.array(v.string()) })),
    kind: v.optional(
      v.union(v.literal("single"), v.literal("multi"), v.literal("rank"), v.literal("form"))
    ),
    // Server assigned from lib/decisionCategory; the asker's proposal is kept.
    category: v.optional(v.string()),
    category_proposed: v.optional(v.string()),
    // Rich body: a docs row (doc_type "decision"); report_slug stays for a
    // published page.
    doc_id: v.optional(v.id("docs")),
    options: v.array(
      v.object({
        label: v.string(),
        description: v.optional(v.string()),
        body_md: v.optional(v.string()),
        evidence: v.optional(v.array(v.object({ label: v.string(), url: v.string() }))),
        cost: v.optional(v.string()),
        risk: v.optional(v.string()),
        // A published page of its own (the-line.md L6), its mockup, prototype or report; its pictures (contracts/designCard).
        page_slug: v.optional(v.string()), shots: v.optional(shotsValidator),
        route: v.optional(v.string()), // the gate edge it takes (--option-route)
      })
    ),
    // A gate on the line (the-line.md L4): the run this decision pauses and
    // the node that asked. finalizeAnswer resumes the run.
    workflow_run_id: v.optional(v.id("workflow_runs")),
    gate_node_id: v.optional(v.string()),
    // When its run took an edge on the answer: spent, so a run resumed at the gate never routes on it again (standingCard).
    gate_routed_at: v.optional(v.number()),
    // Answered while its run was paused on a change that edits CI (lib/ciApproval.ts): the head CI judged and the CI files
    // it edits (absent when the CI station could not read them). A person's Ship on it holds for the task until its change merges.
    ci_edit: v.optional(v.object({ head_sha: v.string(), files: v.optional(v.array(v.string())) })),
    // What a person's Ship on this card approves (changeApprovals.ts): the run's pull request, the judged diff's key
    // and its judged files as they stood when it was asked. Absent when the run had no pull request yet.
    // whole_key: the run's card also approves the whole diff it showed, which covers a mechanism.
    // `asked`: the people an approval card asked when codecast posted it (changeApprovalCards.postApprovalCard), the only
    // ones whose answer counts: a pass or an escalation rewrites asked_user_ids, never this. `held`: posted while the pull
    // request was held, so its approval clears the hold (changeApprovalRows mayClearHold). A landing's card names its run and
    // `sha` and no pr_number.
    approval: v.optional(v.object({ repository: v.string(), pr_number: v.optional(v.number()), sha: v.optional(v.string()), judged_key: v.string(), whole_key: v.optional(v.string()), files: v.array(v.string()), run_id: v.optional(v.id("workflow_runs")), reason: v.optional(v.string()), asked: v.optional(v.array(v.id("users"))), held: v.optional(v.boolean()) })),
    // An approval card codecast itself posted for a pull request's status (changeApprovals.ts): silent, one person's,
    // and settled by settleCardApproval from `approval` above.
    approval_card: v.optional(v.boolean()),
    form: v.optional(
      v.object({
        fields: v.array(
          v.object({
            key: v.string(),
            label: v.string(),
            type: v.union(v.literal("text"), v.literal("number"), v.literal("select"), v.literal("bool")),
            options: v.optional(v.array(v.string())),
          })
        ),
      })
    ),
    // Published artifact slug (cast publish) carrying a full HTML report.
    report_slug: v.optional(v.string()),
    today_shots: v.optional(shotsValidator), // a design card's screen as it looks today, beside its options' shots
    // The pages a run named when it asked through another account's session (askCore), and the account it asked as:
    // that account alone vouches for them, the card's own for every other page (lib/decisionAccess cardFilesPage).
    run_pages: v.optional(v.object({ by: v.id("users"), slugs: v.array(v.string()) })),
    // A change card (the-line-end-to-end.md LE10, shared/contracts/changeCard.ts):
    // the web renders it natively in place of a report. Validated on ask.
    card: v.optional(v.any()),
    // A priority change card (shared/contracts/priorityCard.ts PriorityCard):
    // the changes a priorities pass run proposes, with what answering writes
    // from (its held plan) and, once answered, its outcome. The decision row
    // is the proposal's one home (priorityCardPost.ts, lib/priorityCardApply.ts).
    priority_card: v.optional(v.any()),
    // A plan review (lib/planReview.ts): the round of the plan this card asks about, fixed when it was asked. Approve and Request changes answer it.
    plan_review: v.optional(v.object({ plan_id: v.id("plans"), round: v.number(), hash: v.string() })),
    // A command the asker wants a person to run (`cast decide --run`,
    // shared/contracts/commandRun.ts): the card shows it, a person's Run
    // executes it on the session's machine (daemon run_cast) and the result
    // comes back as the answer.
    run: v.optional(v.object({
      argv: v.array(v.string()),
      state: v.union(v.literal("waiting"), v.literal("queued"), v.literal("running"), v.literal("done"), v.literal("failed"), v.literal("skipped")),
      device_id: v.optional(v.string()),
      machine: v.optional(v.string()),
      cwd: v.optional(v.string()),
      exit_code: v.optional(v.number()),
      output: v.optional(v.string()),
      at: v.optional(v.number()),
      // Written only by the removed workspace trust card; kept so rows that
      // carry it still validate. Nothing reads it.
      approves: v.optional(v.object({
        title: v.string(),
        folder: v.string(),
        items: v.array(v.object({ label: v.string(), lines: v.array(v.string()), note: v.optional(v.string()) })),
      })),
    })),
    // An Ask first read of secrets one of which has Passkey on (secrets.ts askFirstGate): its Approve confirms with a passkey.
    touch_id: v.optional(v.boolean()),
    vouch_spent_at: v.optional(v.number()), // stamped by the one value write a pressed Run of `cast vault save-signin --from-chrome` vouched for (runVouchFor)
    // true = the agent ended its turn and is parked on this answer.
    // false = advisory: the agent proceeded with default_option and the
    // human's answer can override it later.
    blocking: v.boolean(),
    // true = a pointer card: answering resolves it and delivers no
    // "Decision: …" message into the asking session (a staffing proposal's
    // queue card, org-staffing.md S4).
    silent: v.optional(v.boolean()),
    // A trial project's question (convex lineTrial.ts): asked by a station of
    // a trial run, it sits in the trial's own stack and reaches nobody's
    // queue, inbox, ladder or digest; its answer only records what the person
    // would have done.
    trial: v.optional(v.boolean()),
    default_option: v.optional(v.number()),
    // How much getting it answered matters, 1-5, as the asker judged it, and
    // its one-line why (shared/contracts/decisionImpact.ts). Orders the lists
    // inside the blocking tiers; unset counts as the middle.
    impact: v.optional(v.number()),
    impact_reason: v.optional(v.string()),
    // The time it is good until and what happens without an answer (shared/contracts/decisionUntil.ts).
    until: v.optional(v.object({
      at: v.number(),
      then: v.optional(v.string()),
      moved_from: v.optional(v.number()),
      sent: v.optional(v.object({ to: v.union(v.literal("asker"), v.literal("holder")), id: v.string(), at: v.number() })),
      told: v.optional(v.object({ to: v.union(v.literal("asker"), v.literal("holder"), v.literal("role")), at: v.number() })),
    })),
    // answered / dismissed are the human's verdicts; withdrawn is the agent taking its own question back
    // (`cast decide cancel`): the facts changed and there is nothing left to decide. checking: written by a session
    // and not yet read by its independent readers (lib/cardReaders.ts); nobody is asked until both pass the current
    // version, when it becomes pending.
    status: v.union(v.literal("pending"), v.literal("answered"), v.literal("dismissed"), v.literal("withdrawn"), v.literal("checking"), v.literal("suggested")),
    // Retired with the automatic ask suggestions; kept for old "suggested" rows, which no queue reads.
    observer: v.optional(v.object({
      fingerprint: v.string(),
      evidence: v.array(v.string()),
      state: v.union(v.literal("open"), v.literal("dismissed"), v.literal("resolved")),
      at: v.number(),
    })),
    // The independent read: its versions, readers, verdicts and held delivery (lib/cardReaders.ts cardReadFields).
    ...cardReadFields,
    // Why it was withdrawn, when the withdrawing path knows (a problem closing takes its open questions with it).
    withdrawn_reason: v.optional(v.string()),
    answer_index: v.optional(v.number()),
    answer_text: v.optional(v.string()),
    // multi: number[] (indexes); rank: number[] (ordered); form: Record<key, value>.
    answer_json: v.optional(v.any()),
    // Keys of a form's fields its answer may hold untouched: an older app filled them in and the person never said so
    // (lib/decisionVerdict).
    answer_unconfirmed: v.optional(v.array(v.string())),
    // The task this decision blocks or informs, and the station (task status
    // category or team status id) the task is held at.
    task_id: v.optional(v.id("tasks")),
    // The change a run asked it about (changes.md CH10), and the commit it showed: what a Ship on it covers (lib/shipCover.ts).
    change_id: v.optional(v.id("code_changes")),
    shown_head: v.optional(v.string()),
    station: v.optional(v.string()),
    // Tasks with a wait on this decision (task-graph.md TG2), so answering,
    // dismissing or reopening it finds them. Added by lib/waitWrite.writeWaits,
    // never pruned (a reopen must find its met waits again):
    // each task is re-read and only its waits on this decision move.
    waiting_task_ids: v.optional(v.array(v.id("tasks"))),
    stack_id: v.optional(v.id("decision_stacks")),
    // When it joined its stack; the auto default deadline counts from here.
    stack_joined_at: v.optional(v.number()),
    // Who may answer: the people, or a role holding a grant for this category
    // and scope. holder_key is the flattened "user:<id>" / "role:<id>" for the
    // index (a user holder with several people uses the primary owner).
    holder: v.optional(
      v.object({ kind: v.union(v.literal("user"), v.literal("role")), id: v.string() })
    ),
    holder_key: v.optional(v.string()),
    // A person handed the question to someone else (passCore): a teammate or a
    // role. It then holds the decision whatever routing or grants say, and a
    // role it was passed to may answer it without a grant.
    // `from`: the people it was asked of before the first pass, whom taking the pass back (unassignCore) restores.
    // `note`: what the passer wrote for the new owner (decisionHandoff.ts).
    // `by_holder`: whether the passer had it to give (lib/decisionAccess mayHandOn), so whether the new owner's Ship counts.
    // `owners`: whose Ship still counts after a pass by someone who did not have it to give, when it had been handed on before (answerOwners).
    passed_to: v.optional(
      v.object({ kind: v.union(v.literal("user"), v.literal("role")), id: v.string(), by: v.id("users"), at: v.number(), from: v.optional(v.array(v.id("users"))), note: v.optional(v.string()), by_holder: v.optional(v.boolean()), owners: v.optional(v.array(v.id("users"))) })
    ),
    // Sent up to the owner's manager, else the workspace admins (escalateCore):
    // who sent it, why, when, and whom it went to. It sorts first for them; a later pass or unassign clears it.
    // No `by`: codecast escalated it because `waiting` changes wait on it (lib/cardWaiters.ts).
    escalated: v.optional(v.object({ by: v.optional(v.id("users")), at: v.number(), note: v.string(), to: v.array(v.id("users")), waiting: v.optional(v.number()) })),
    // Asked of named people (`cast decide --to`): Share out leaves it with them (decisionRouting.ts).
    addressed: v.optional(v.boolean()),
    covering_for: v.optional(v.id("users")),
    // The people it is visible to; materialized one row each in decision_inbox.
    asked_user_ids: v.optional(v.array(v.id("users"))),
    // The ladder: roles from the asker up to the first person, in order. A
    // recommendation or a skip note lands on the role's hop.
    hops: v.optional(
      v.array(
        v.object({
          role_id: v.id("org_roles"),
          recommendation: v.optional(v.number()),
          note: v.optional(v.string()),
          at: v.number(),
          passed_at: v.optional(v.number()),
          // On the ladder only because someone who did not hold the card passed it here: hears and recommends (lib/decisionAccess roleOnlyHears).
          by_reader: v.optional(v.boolean()),
        })
      )
    ),
    answered_by: v.optional(
      v.object({
        kind: v.union(v.literal("user"), v.literal("role"), v.literal("policy")),
        id: v.string(),
        // A person's answer given by their agent at their word (`cast decide
        // answer --for-human`): the session that carried it.
        via: v.optional(v.id("conversations")),
        // The recorded route (lib/answerRoute.ts).
        agent_tab: v.optional(v.boolean()),
        // Given with an api token and no session named: whose machine asked, not that the person did (decisionAccess answeredInPerson).
        by_token: v.optional(v.boolean()),
      })
    ),
    // Set when a role answered under a grant.
    grant_id: v.optional(v.id("decision_grants")),
    // The scope keys a grant may match for this row (the asker's role, its
    // projects and plans, the task's project and plan, the stack). Stored so
    // agreement history and grant matching read one field.
    scope_keys: v.optional(v.array(v.string())),
    // A person reopened a granted answer: the grant and the answer it gave, so
    // the person's own answer can be scored as an agreement or an override.
    // Set by `cast org apply` (orgInit.performApplyDecision) once an org
    // proposal's answer was acted on, so a second run skips the row.
    applied_at: v.optional(v.number()),
    applied_note: v.optional(v.string()),
    reopened_from: v.optional(
      v.object({ grant_id: v.id("decision_grants"), answer_index: v.optional(v.number()), at: v.number() })
    ),
    created_at: v.number(),
    // conversation.message_count when the ask landed. The live count minus this
    // is "messages since the ask" — how far the session has run past the
    // question — correct even when the client hasn't loaded that far back.
    asked_message_count: v.optional(v.number()),
    // Who asked, as a snapshot: the queue and the phone render the card from
    // this row alone, and the sessions collection on that device may not hold
    // the asking conversation (pruned, or a teammate's). Derived at render
    // from the live session row when present (lib/liveEntities rule).
    // ROUTING, never access (lib/decisionTeam.ts): the team whose Decisions
    // page lists it, its problem's team, else the asking conversation's.
    // Unset for a personal decision. Reads still answer to userMayRead.
    team_id: v.optional(v.id("teams")),
    session_title: v.optional(v.string()),
    project_path: v.optional(v.string()),
    // Last `cast decide edit`. created_at stays the ask time because the queue
    // ranks by age; this is what wakes a card whose text changed underneath it.
    updated_at: v.optional(v.number()),
    resolved_at: v.optional(v.number()),
    resolved_by: v.optional(v.id("users")),
    // Public sharing: "anyone with the link" (publicShare.ts).
    share_token: v.optional(v.string()),
    // What people said to the session that owns the decision, from the
    // decision's own surface (decisionDiscussion.ts): each ask and the session
    // it went to. The owner's replies are read from that session's transcript.
    discussion: v.optional(
      v.array(
        v.object({
          conversation_id: v.id("conversations"),
          user_id: v.id("users"),
          text: v.string(),
          client_id: v.string(),
          at: v.number(),
        })
      )
    ),
  })
    .index("by_share_token", ["share_token"])
    .index("by_plan_review", ["plan_review.plan_id", "status"])
    .index("by_user_status", ["user_id", "status"])
    // The few pending cards from before asked_user_ids, without reading the rest (lib/decisionRing ownPendingBeforeAsked).
    .index("by_user_status_asked", ["user_id", "status", "asked_user_ids"])
    .index("by_conversation_status", ["conversation_id", "status"])
    // Global recency scan for the email digest sweep: recent pending decisions.
    .index("by_status_created", ["status", "created_at"])
    .index("by_task", ["task_id", "status"])
    .index("by_change", ["change_id", "status"])
    .index("by_holder_status", ["holder_key", "status"])
    .index("by_short_id", ["short_id"])
    .index("by_doc", ["doc_id"]) // the decisions a document is attached to (docLimits.ts)
    .index("by_report_slug", ["report_slug"]) // a card's page routes its comments to the asker (lib/cardPageComments)
    // Agreement history and grant scope moves: one range read per category.
    .index("by_category_status_created", ["category", "status", "created_at"])
    // org.health and the analyzer inputs: one workspace's week, member by
    // member, never the deployment's newest rows.
    .index("by_user_status_created", ["user_id", "status", "created_at"])
    .index("by_user_status_resolved", ["user_id", "status", "resolved_at"])
    // A team's Decisions page and its Flows' decisions: one team's rows, never the deployment's.
    .index("by_team_status_created", ["team_id", "status", "created_at"])
    // The Answered view read back a page at a time, newest answer first (decisionTeamList.listAnsweredPage).
    .index("by_team_status_resolved", ["team_id", "status", "resolved_at"]),

  // Derived page-to-decision references. Readability always comes from the live decision.
  decision_page_references: defineTable({ page_id: v.id("artifacts"), decision_id: v.id("session_decisions") })
    .index("by_page", ["page_id"]).index("by_decision", ["decision_id"]),
  // The automatic legacy fill owns its cursor and completion; no page or reader data is copied here.
  decision_page_reference_index: defineTable({ key: v.string(), cursor: v.union(v.string(), v.null()), complete: v.boolean(), job_id: v.optional(v.id("_scheduled_functions")) })
    .index("by_key", ["key"]),

  // Re-explain (decisionReexplain.ts): one reader's own rewrite of a decision
  // card's explanation. The card itself never changes, and each viewer's feed
  // joins in only their own entry (sessionDecisions decisionRowsForViewer).
  decision_reexplains: defineTable({
    decision_id: v.id("session_decisions"),
    user_id: v.id("users"),
    client_id: v.string(),
    style: v.string(),
    status: v.union(v.literal("pending"), v.literal("done"), v.literal("failed"), v.literal("cleared")),
    at: v.number(),
    text: v.optional(v.string()),
    error: v.optional(v.string()),
    source: v.optional(v.string()),
    /** When a runner took the request to the model, so the scheduled fallback does not ask again. */
    started_at: v.optional(v.number()),
  }).index("by_decision_user", ["decision_id", "user_id"]),

  // One row per person a decision is visible to (D2): the queue reads
  // (user, pending) here and joins the decision. `done` once the decision is
  // resolved, so "Handled without you" can list what a role answered.
  decision_inbox: defineTable({
    decision_id: v.id("session_decisions"),
    user_id: v.id("users"),
    status: v.union(v.literal("pending"), v.literal("done")),
    created_at: v.number(),
    // When status last changed: the recently handled reads take a window of
    // done rows by index instead of every row a person was ever asked.
    status_at: v.optional(v.number()),
    // This person snoozed it (sessionDecisions.snooze): out of their queue, count, bell and digest until then, when
    // wakeSnoozed clears it. Readers also compare it with now, so a late wake never keeps it hidden.
    snoozed_until: v.optional(v.number()),
    // This person parked it on a task, plan or decision (decisionSnooze, shared contracts decisionPark): out of their
    // queue until that finishes (lib/decisionParkWake, from every write that closes it), or snoozed_until comes first.
    parked_on: v.optional(v.object({
      kind: v.union(v.literal("task"), v.literal("plan"), v.literal("decision")),
      id: v.string(),
      ref: v.string(),
      title: v.optional(v.string()),
    })),
    // What they wrote it waits for, kept after it comes back so the returned decision still says why it was parked.
    park_note: v.optional(v.string()),
  })
    .index("by_user_status", ["user_id", "status"])
    .index("by_user_status_at", ["user_id", "status", "status_at"])
    .index("by_decision", ["decision_id"])
    .index("by_parked_on", ["parked_on.id"]),

  // An ordered set of decisions one person clears in one sitting (D5).
  // Access is the anchor rule (lib/orgAccess): team_id / scope_user_id carry
  // the boundary; owner_user_id is the host.
  // A session's goal (shared/contracts/sessionGoal.ts, task ct-87437): the
  // objective a person gave the session, and the loop's own state. Each turn
  // end the judge reads it (managedSessions applyAgentStatus → sessionGoals
  // scheduleGoalJudge); continue delivers the next round, done and blocked
  // stop it. One row per goal; setting a new goal clears the session's
  // previous one, so the newest row is the session's goal. Access follows the
  // conversation (no workspace key: a goal is part of its session).
  session_goals: defineTable({
    conversation_id: v.id("conversations"),
    // Who set it: the loop's messages are sent in their name.
    set_by: v.id("users"),
    objective: v.string(),
    status: v.union(v.literal("active"), v.literal("paused"), v.literal("done"), v.literal("blocked"), v.literal("cleared")),
    rounds: v.number(),
    max_rounds: v.number(),
    stalls: v.number(),
    max_stalls: v.number(),
    idle_limit_ms: v.number(),
    reason: v.optional(v.string()),
    next_step: v.optional(v.string()),
    verdict: v.optional(v.union(v.literal("done"), v.literal("continue"), v.literal("blocked"), v.literal("paused"))),
    // The newest agent_status_updated_at a judge was scheduled for, so two
    // reports of one turn end judge it once.
    judged_status_ts: v.optional(v.number()),
    last_activity_at: v.number(),
    // The idle check chain that is current: a set or resume arms a new one.
    idle_armed_at: v.optional(v.number()),
    // The web's optimistic stub key: /goal paints the pill under this before
    // the server answers, and the feed's altKey supersedes it.
    client_key: v.string(),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_conversation", ["conversation_id", "created_at"])
    .index("by_client_key", ["client_key"]),
  decision_stacks: defineTable({
    short_id: v.string(), // "ds-N"
    title: v.string(),
    team_id: v.optional(v.id("teams")),
    scope_user_id: v.optional(v.id("users")),
    owner_user_id: v.id("users"),
    role_id: v.optional(v.id("org_roles")),
    decision_ids: v.array(v.id("session_decisions")),
    policy: v.object({
      // Advisory members answer with their default when this passes.
      auto_default_after_ms: v.optional(v.number()),
      // This role holds every non protected category for the stack's members.
      delegate_role_id: v.optional(v.id("org_roles")),
      // When the person means to have cleared it; the queue sorts overdue
      // stacks first (the-line.md L10).
      due_at: v.optional(v.number()),
    }),
    status: v.union(v.literal("open"), v.literal("done")),
    // The web's optimistic stub key: "group into a stack" paints a row under
    // this before the server answers, and the list feed's altKey supersedes it.
    client_key: v.optional(v.string()),
    created_at: v.number(),
    updated_at: v.number(),
    // Public sharing: "anyone with the link" (publicShare.ts).
    share_token: v.optional(v.string()),
  })
    .index("by_share_token", ["share_token"])
    .index("by_team", ["team_id"])
    .index("by_scope_user", ["scope_user_id"])
    .index("by_short_id", ["short_id"])
    .index("by_status", ["status"]),

  // A saved approval or a configured deny (lib/permissionRules.ts): settles a
  // tool call from any harness before a card exists. Owned and read by
  // `user_id` alone; `project` and `scope` say where it applies (the
  // repository, and the workspace key of the sessions it settles). `scope` is
  // not access: a team-scoped rule still governs only its owner's sessions.
  permission_rules: defineTable({
    user_id: v.id("users"),
    project: v.string(),
    scope: v.string(),
    permission: v.string(),
    pattern: v.string(),
    action: v.union(v.literal("allow"), v.literal("deny")),
    created_at: v.number(),
    source_conversation_id: v.optional(v.id("conversations")),
  })
    .index("by_user_project", ["user_id", "project"])
    .index("by_user", ["user_id", "created_at"]),

  // A role may answer decisions of one category in one scope without a person
  // (D2). Earned from agreement history or delegated by a stack policy; expires
  // after 30 days; revoked after two consecutive overrides.
  decision_grants: defineTable({
    role_id: v.id("org_roles"),
    category: v.string(),
    scope_key: v.string(), // "role:<id>" | "project:<id>" | "plan:<id>" | "stack:<id>"
    granted_by: v.id("users"),
    granted_from_decision_id: v.optional(v.id("session_decisions")),
    granted_at: v.number(),
    expires_at: v.number(),
    revoked_at: v.optional(v.number()),
    revoked_reason: v.optional(v.string()),
    // Consecutive person overrides of this grant's answers; 2 revokes it.
    override_streak: v.optional(v.number()),
  }).index("by_role", ["role_id", "category"]),

  // A signed-in link recipient (someone who opened a shared conversation but is
  // neither its owner nor a team member) asking to do more than read: to send
  // messages into the live session — which, since the agent runs whatever it's
  // told, means running commands on the owner's machine. The owner approves once
  // per session; the grant then lets performSessionSend accept that user's sends.
  // Co-writing the draft needs no grant — only firing it into the session does.
  // A signed-in viewer who presented a conversation's share link. Access via a
  // share link requires PRESENTING the token — id knowledge is not a grant
  // (issue #27). Anonymous guests carry the token on every query; signed-in
  // viewers redeem it once here and checkConversationAccess honors the row
  // only while its stored token still matches the conversation's current one,
  // so rotating or revoking the token cuts every past redeemer off.
  // Append only record of every act that creates or changes authority: a
  // permission answered, a share link minted/revoked/redeemed, a conversation's
  // visibility moved, an org role's trust/caps/authority set, a proposal
  // accepted, a team membership added/removed/re-roled. The row is written
  // inside the same mutation as the change (lib/authorityEvents.ts is the one
  // writer; authorityEvents.guard.test.ts keeps it so), so the change cannot
  // commit without its audit row. `workspace` is ACCESS (computeWorkspaceKey),
  // `team_id` is ROUTING only. Never a raw token: share links are stored as a
  // sha256 hash.
  authority_events: defineTable({
    kind: v.union(
      v.literal("permission_answered"),
      v.literal("permission_rule_saved"),
      v.literal("permission_rule_removed"),
      v.literal("share_link_minted"),
      v.literal("share_link_revoked"),
      v.literal("share_link_redeemed"),
      v.literal("conversation_visibility_changed"),
      v.literal("org_role_trust_changed"),
      v.literal("org_role_caps_changed"),
      v.literal("org_role_authority_changed"),
      v.literal("org_proposal_accepted"),
      v.literal("team_member_added"),
      v.literal("team_member_removed"),
      v.literal("team_member_role_changed"),
      v.literal("team_member_visibility_changed"),
      v.literal("staff_daemon_command"),
      v.literal("team_read_key_minted"),
      v.literal("team_read_key_revoked"),
      v.literal("team_read_key_used"),
      v.literal("session_owners_changed"),
      v.literal("session_wait_passed_up"),
      v.literal("vault_group_created"), v.literal("vault_group_renamed"), v.literal("vault_group_deleted"),
      v.literal("vault_group_member_added"), v.literal("vault_group_member_removed"), v.literal("vault_admins_only_changed"),
      v.literal("release_token_given"),
    ),
    // One of the two: the person who acted, or the team read key that was used.
    actor_user_id: v.optional(v.id("users")),
    actor_key_id: v.optional(v.id("team_read_keys")),
    actor_conversation_id: v.optional(v.id("conversations")),
    // The API token the person acted through (the CLI, a script), when not a
    // signed-in app window.
    actor_token_id: v.optional(v.id("api_tokens")),
    conversation_id: v.optional(v.id("conversations")),
    team_id: v.optional(v.id("teams")),
    target_user_id: v.optional(v.id("users")),
    role_id: v.optional(v.string()),
    share_table: v.optional(v.string()),
    share_token_hash: v.optional(v.string()),
    // `via`: the door the change came through (`cli:own`, `app:reparent`, `binding`).
    detail: v.object({ before: v.optional(v.any()), after: v.optional(v.any()), via: v.optional(v.string()) }),
    workspace: v.string(),
    created_at: v.number(),
  })
    .index("by_workspace_created", ["workspace", "created_at"])
    .index("by_actor_created", ["actor_user_id", "created_at"])
    .index("by_conversation_created", ["conversation_id", "created_at"]),

  share_redemptions: defineTable({
    conversation_id: v.id("conversations"),
    user_id: v.id("users"),
    token: v.string(),
    created_at: v.number(),
  }).index("by_conversation_user", ["conversation_id", "user_id"]),

  // One teammate the session's owner let read it by @mentioning them in a
  // comment (Alex, 2026-11-14: "the mention shares it"). Read access only, the
  // tier a share-link viewer gets; it holds while the grantee is still on the
  // session's team (privacy.ts hasMentionReadGrant).
  conversation_read_grants: defineTable({
    conversation_id: v.id("conversations"),
    user_id: v.id("users"),
    granted_by: v.id("users"),
    // `bring_in`: an owner brought a tagged teammate in (sessionTags.ts); Revoke takes it back with the send grant.
    source: v.union(v.literal("mention"), v.literal("bring_in"), v.literal("request")), // `request`: the runner said yes to a teammate who asked (lib/readAccess.ts); Revoke takes it back too.
    comment_id: v.optional(v.string()),
    created_at: v.number(),
  }).index("by_conversation_user", ["conversation_id", "user_id"]),

  collab_grants: defineTable({
    conversation_id: v.id("conversations"),
    grantee_user_id: v.id("users"),
    // The conversation owner whose session is acted on — the one who must approve.
    owner_user_id: v.id("users"),
    status: v.union(
      v.literal("requested"),
      v.literal("granted"),
      v.literal("denied"),
      v.literal("revoked")
    ),
    // A request someone's @-tag made for a teammate who cannot see the session (sessionTags.ts): who tagged them.
    tagged_by: v.optional(v.id("users")), wants: v.optional(v.literal("read")), // `wants` asks for (or holds) reading only, never sending (lib/readAccess.ts)
    // Snapshot of the requester so the approve/deny card renders without a join.
    grantee_name: v.optional(v.string()),
    grantee_image: v.optional(v.string()),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_conversation", ["conversation_id"])
    .index("by_conversation_grantee", ["conversation_id", "grantee_user_id"]),

  // An anonymous viewer of a session's share link who gave a name to suggest
  // messages (guestSuggestions.ts). They prove it with the secret their
  // browser was handed; only its hash is stored. A guest is bound to the
  // share token they joined on, so turning the link off or rotating it
  // shuts them out.
  session_guests: defineTable({
    conversation_id: v.id("conversations"),
    name: v.string(),
    secret_hash: v.string(),
    share_token_hash: v.string(),
    created_at: v.number(),
  }).index("by_conversation_created", ["conversation_id", "created_at"]),

  // One message a guest, or a teammate while the owner is in the session
  // (teamSuggestions.ts), proposed for a session. Nothing reaches the session
  // until its owner sends it.
  guest_suggestions: defineTable({
    conversation_id: v.id("conversations"),
    // Set for a guest; a teammate's row has author_user_id instead.
    guest_id: v.optional(v.id("session_guests")),
    author_user_id: v.optional(v.id("users")),
    // Snapshot of the author's name so the owner's card renders without a join.
    guest_name: v.string(),
    // Absent: a message. "answer": a reply to the agent's open question
    // (tool_use_id names it; body is the answer as the card would send it).
    // "permission": approve or deny one pending permission.
    kind: v.optional(v.union(v.literal("answer"), v.literal("permission"))),
    tool_use_id: v.optional(v.string()),
    permission_id: v.optional(v.id("pending_permissions")),
    decision: v.optional(v.union(v.literal("approved"), v.literal("denied"))),
    // The proposing client's key for its optimistic copy (store altKey).
    client_key: v.optional(v.string()),
    // Written by composers from before every send went in at once; nothing
    // reads it.
    queued: v.optional(v.boolean()),
    owner_user_id: v.id("users"),
    body: v.string(),
    // closed: what a proposal answered (a question, a prompt) ended some
    // other way, or its author can no longer send here.
    status: v.union(v.literal("pending"), v.literal("sent"), v.literal("dismissed"), v.literal("withdrawn"), v.literal("closed")),
    // What the owner actually sent, when they edited it first.
    sent_body: v.optional(v.string()),
    created_at: v.number(),
    decided_at: v.optional(v.number()),
  })
    .index("by_conversation_status", ["conversation_id", "status"])
    .index("by_guest", ["guest_id"])
    .index("by_author_conversation", ["author_user_id", "conversation_id"])
    .index("by_author_client_key", ["author_user_id", "conversation_id", "client_key"]),

  github_webhook_events: defineTable({
    delivery_id: v.string(),
    event_type: v.string(),
    action: v.optional(v.string()),
    payload: v.string(),
    processed: v.boolean(),
    created_at: v.number(),
    // Set on CI deliveries (check_run, check_suite, workflow_run): the
    // repository whose drain folds them (githubWebhooks.drainCiEvents).
    ci_repository: v.optional(v.string()),
    // How often the late sweep's run of its processor threw (lateWebhooks.failed).
    late_tries: v.optional(v.number()),
    // The pull request, status, deployment or thread it is about, for a kind kept in order (lib/githubNews.ts). The late
    // sweep leaves such a delivery without one alone: it came before the order was kept, and may be older than what we hold.
    about: v.optional(v.string()),
    // Legacy: the stale-drain stamp before drain_markers. No longer written.
    ci_redrain_at: v.optional(v.number()),
  })
    .index("by_delivery_id", ["delivery_id"])
    // Nothing reads by_processed. Convex refuses to drop an index this large unless the deploy is run with
    // --allow-deleting-large-indexes, which Land does not pass, so it goes in a deploy of its own.
    .index("by_processed", ["processed"])
    .index("by_ci_pending", ["ci_repository", "processed"]),

  // The newest thing GitHub told about each pull request, commit status, check, deployment and review thread, so an older
  // delivery worked off late does not overwrite it (lib/githubNews.ts). Kept a week after the last news.
  github_news: defineTable({
    about: v.string(),
    // GitHub's time for it, and the stored delivery's place in the order of arrival.
    said_at: v.number(),
    arrived: v.number(),
    // How that news had it: a pull request "open" or "closed", a review thread "resolved" or "unresolved". For a review
    // comment not stored yet, the thread it is in.
    state: v.optional(v.string()),
    // A commit status, check run or suite, as the check it is on a pull request whose head is that commit.
    check: v.optional(prCheckValidator),
    // The review or comment that waits for its pull request to be stored (lib/waitsForPull.ts).
    event_id: v.optional(v.id("github_webhook_events")),
    heard_at: v.number(),
  })
    .index("by_about", ["about"])
    .index("by_heard_at", ["heard_at"]),

  // How far a push too large for one transaction has been recorded (githubWebhooks.processPushEvent). The row goes with
  // its last page, when the delivery counts as processed.
  github_push_progress: defineTable({
    event_id: v.id("github_webhook_events"),
    // Where the push goes in main's order, as its first page found it (deployTargetsCi.mainPlaceOf).
    place: v.number(),
    // Commits recorded, how many of them were new, whether any took a place on main, and the session of the first that has one.
    commits: v.number(),
    created: v.number(),
    stamped: v.boolean(),
    conversation_id: v.optional(v.id("conversations")),
    // Its changes (lib/codeChangeLanded.recordPushLanded): commits searched, the changes they carry, how many of those are
    // stamped, and commits read for reverts.
    landing: v.object({
      found: v.number(),
      groups: v.array(v.object({ change_id: v.id("code_changes"), again: v.boolean(), at: v.array(v.number()) })),
      landed: v.number(),
      reverted: v.number(),
    }),
    updated_at: v.number(),
  }).index("by_event", ["event_id"]),

  // A repository's main read back from GitHub because a commit was missing from it (mainReadback.ts): one row per missing
  // commit, so a read that cannot help is not made again and again.
  main_readbacks: defineTable({
    repository: v.string(),
    sha: v.string(),
    asked_at: v.number(),
    // Why reading cannot find it, or why the last read failed. Neither: it is being read, or was found.
    cannot: v.optional(v.string()),
    error: v.optional(v.string()),
  }).index("by_repository", ["repository"]),

  // Pull request comments deleted on GitHub, so an older event of one that comes late does not store it again
  // (lib/githubDeletedComments.ts). Kept a week.
  github_deleted_comments: defineTable({
    github_comment_id: v.number(),
  }).index("by_github_comment_id", ["github_comment_id"]),

  // Whether a drain is on its way for a key (lib/drainMarker.ts): a sync
  // outbox scope ("outbox:<scope>") or a repository's CI queue ("ci:<repo>").
  drain_markers: defineTable({
    key: v.string(),
    scheduled: v.boolean(),
    scheduled_at: v.number(),
  }).index("by_key", ["key"]),

  // Which event triggered a GitHub Actions check suite. A check_run names its
  // suite but not the event; the workflow_run delivery for the same suite does.
  github_check_suites: defineTable({
    repository: v.string(),
    suite_id: v.string(),
    event: v.string(),
    workflow_run_id: v.optional(v.string()),
    head_sha: v.optional(v.string()),
    updated_at: v.number(),
  }).index("by_repository_suite", ["repository", "suite_id"]),

  github_app_installations: defineTable({
    // The codecast workspace that owns this credential (exactly one set): a
    // team, whose members act through it inside the team, or a person, who
    // acts through it in every workspace they work in.
    team_id: v.optional(v.id("teams")),
    scope_user_id: v.optional(v.id("users")),
    installation_id: v.number(),
    account_login: v.string(),
    account_type: v.union(v.literal("User"), v.literal("Organization")),
    account_id: v.number(),
    repository_selection: v.union(v.literal("all"), v.literal("selected")),
    repositories: v.optional(v.array(v.object({
      id: v.number(),
      name: v.string(),
      full_name: v.string(),
    }))),
    suspended_at: v.optional(v.number()),
    installed_by_user_id: v.optional(v.id("users")),
    // Health stamps read by the integrations page. issue-sync.md S1.5.
    last_webhook_at: v.optional(v.number()),
    last_sync_at: v.optional(v.number()),
    last_error: v.optional(v.string()),
    // Repositories whose pull requests get codecast's `approval` status (changeApprovals.ts), set by an admin
    // (changeApprovals.setGate). "shadow" posts it as `approval (shadow)`, which no ruleset requires; "required" posts
    // `approval`. `judges`: the judges file's entries as last read from the default branch, for Ship's confirm.
    approval_gate: v.optional(v.array(v.object({
      repository: v.string(),
      judges_path: v.string(),
      mode: v.union(v.literal("shadow"), v.literal("required")),
      judges: v.optional(v.array(v.string())),
      // Main's engineers file beside the judges file, as last read: who is told of a merged Captain revert.
      engineers: v.optional(v.array(v.object({ user_id: v.string(), name: v.string() }))),
    }))),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_team_id", ["team_id"])
    .index("by_scope_user", ["scope_user_id"])
    .index("by_installation_id", ["installation_id"])
    .index("by_account_login", ["account_login"]),

  // An install the server agreed to before GitHub was ever asked: who clicked
  // Install, at which scope, and for how long the answer stays valid. The
  // install URL carries only the nonce (hashed here, so the row is not itself
  // a bearer token), and the callback reads the principal back from this row
  // rather than from the request it was handed.
  github_app_install_intents: defineTable({
    nonce_hash: v.string(),
    user_id: v.id("users"),
    scope: v.union(v.literal("team"), v.literal("personal")),
    team_id: v.optional(v.id("teams")),
    created_at: v.number(),
    expires_at: v.number(),
    // Set the moment a callback spends it. A second callback carrying the same
    // nonce is a replay and binds nothing.
    consumed_at: v.optional(v.number()),
    // The installation the setup URL named, kept while the person confirms who
    // they are on GitHub's authorize page, which comes back without it.
    installation_id: v.optional(v.number()),
    // "app": the phone app started it, and the callback goes back to the app.
    return_to: v.optional(v.literal("app")),
    // The one-time ticket the callback gave the browser, hashed. Its person
    // finishes the install with it (lib/githubInstallCallback.ts).
    ticket_hash: v.optional(v.string()),
    ticket_expires_at: v.optional(v.number()),
  }).index("by_nonce_hash", ["nonce_hash"]),

  // An installation that has come back from GitHub once. Kept for an hour: the
  // first arrival is the only one an install can be finished from.
  github_app_install_arrivals: defineTable({
    installation_id: v.number(),
    arrived_at: v.number(),
  }).index("by_installation_id", ["installation_id"]),

  github_installation_tokens: defineTable({
    installation_id: v.number(),
    // Absent on the installation-wide token the server's own work uses. Set to
    // `owner/name` on a token minted for one repository, which is what a cloud
    // host's git credential gets: same installation, narrower authority, so
    // the two are cached as separate rows and never answer for each other.
    repository: v.optional(v.string()),
    token: v.string(),
    expires_at: v.number(),
    // What GitHub said this token may do, as it was minted (`contents: write`
    // is push access). Cached beside the token so a caller can refuse a push
    // the App cannot perform without minting a second one. Absent on rows
    // cached before this was recorded, which reads as "unknown", never "no".
    permissions: v.optional(v.record(v.string(), v.string())),
    created_at: v.number(),
  }).index("by_installation_id", ["installation_id"])
    .index("by_installation_repo", ["installation_id", "repository"]),

  message_shares: defineTable({
    share_token: v.string(),
    message_id: v.id("messages"),
    user_id: v.id("users"),
    context_before: v.optional(v.number()),
    context_after: v.optional(v.number()),
    message_ids: v.optional(v.array(v.id("messages"))),
    note: v.optional(v.string()),
    // When set, the shared page links to the full conversation via its public
    // share_token (minted at share time if the sharer owns the conversation).
    include_conversation_link: v.optional(v.boolean()),
    created_at: v.number(),
    // The session the messages are in. Absent on older links, placed by message_id.
    conversation_id: v.optional(v.id("conversations")),
    // Turned off, when and by whom. A closed link never opens again.
    revoked_at: v.optional(v.number()),
    revoked_by: v.optional(v.id("users")),
  })
    .index("by_share_token", ["share_token"])
    .index("by_conversation", ["conversation_id"])
    .index("by_user_conversation", ["user_id", "conversation_id"]),

  system_config: defineTable({
    key: v.string(),
    value: v.string(),
    updated_at: v.number(),
    updated_by: v.optional(v.id("users")),
  }).index("by_key", ["key"]),

  // --- Task Layer: Projects, Tasks, Docs ---

  projects: defineTable({
    user_id: v.id("users"),
    team_id: v.optional(v.id("teams")),
    // ACCESS axis — see tasks.workspace.
    workspace: v.optional(v.string()),
    short_id: v.optional(v.string()),
    title: v.string(),
    description: v.optional(v.string()),
    // Standing instructions every session in the project starts with
    // (session-projects.md SP6), verbatim. Capped by PROJECT_INSTRUCTIONS_MAX.
    instructions: v.optional(v.string()),
    status: v.union(
      v.literal("planning"),
      v.literal("active"),
      v.literal("paused"),
      v.literal("done")
    ),
    color: v.optional(v.string()),
    icon: v.optional(v.string()),
    project_path: v.optional(v.string()),
    target_date: v.optional(v.number()),
    labels: v.optional(v.array(v.string())),
    // The key a web create painted its stub under; the synced row carrying it
    // supersedes that stub (the projects collection's altKey).
    client_key: v.optional(v.string()),
    // ── Charter (docs/architecture/org-staffing.md S7) ──
    // The direction a role reads before the task list: the goal, how success
    // is measured, how urgent, which role owns the line, what it will not do,
    // what could go wrong, and the daily budget the owner role may spend.
    goal: v.optional(v.string()),
    success_metrics: v.optional(v.array(v.string())),
    // Its numbers, the goal's shape (lib/metricSeries): each with a target,
    // read live from the metric watch it names (projects.projectMetricsPatch).
    metrics: v.optional(v.array(metricValidator)),
    priority: v.optional(v.union(v.literal("p0"), v.literal("p1"), v.literal("p2"), v.literal("p3"))),
    owner_role_id: v.optional(v.id("org_roles")),
    // The project's canonical session (session-projects.md SP4): the one its
    // own composer first started, while it has no seated lead. A lead hired
    // from the project adopts it as the seat's standing session.
    default_session_id: v.optional(v.id("conversations")),
    // Named after its main session (started with the composer's new project
    // switch): the session's generated title becomes the project's until a
    // person renames the project.
    title_from_session: v.optional(v.boolean()),
    non_goals: v.optional(v.array(v.string())),
    risks: v.optional(v.array(v.string())),
    budget: v.optional(v.object({ tokens_per_day: v.optional(v.number()), hands_per_day: v.optional(v.number()) })),
    // Ongoing (a business line that outlives any plan) or bounded (an effort
    // with an end); a bounded project is what a program role ends with
    // (org-staffing.md S10).
    horizon: v.optional(v.union(v.literal("ongoing"), v.literal("bounded"))),
    // The repo's resolved line profile (line-profile.md LP3), published by
    // `cast line profile --publish` onto every project its finders file
    // into: the finders for this project, every other value with where it
    // came from, the loader's notes and warnings, and the checkout and device
    // that published it. The repo holds the truth; this copy is what the app
    // reads. default: this is that profile's `[line] project`. Shape:
    // @codecast/shared/contracts/lineProfile.
    line_profile: v.optional(publishedLineProfileValidator),
    // A trial project (lineTrial.ts): its line runs go through every station
    // up to the decision card and stop there. A gate asks nobody; it becomes a
    // trial_cards row answered on the trial review page, and nothing merges.
    // graph and cwd: the trial graph `cast line trial run` starts, and the
    // checkout it runs from, on the machine that turned the trial on.
    // dispatch: when set, the trial starts its own runs (lineTrial.dispatch),
    // the problems most in need first, while its billed money stays under
    // cap_usd and its subscription accounts have quota; last is what the
    // latest pass started, or why it held.
    line_trial: v.optional(v.object({
      since: v.number(),
      by: v.id("users"),
      graph: v.optional(v.string()),
      cwd: v.optional(v.string()),
      // The graph a problem of cases against a judge runs instead (LL11's
      // judge route), its checkout, and its digraph name, which tells its
      // runs apart from the product graph's when a dispatch picks one to copy.
      // `decides`: the role a judge-route run's decision belongs to (a fix to
      // the judges changes how every conversation is graded, so it is that
      // role's call, not the trial owner's; trialDecision.trialDeciderOf).
      judge: v.optional(v.object({ graph: v.string(), cwd: v.string(), name: v.string(), decides: v.optional(v.id("org_roles")) })),
      // max_runs: the trial's line runs (every route, since it began) past
      // which the dispatcher starts none, next to the dollar cap.
      dispatch: v.optional(v.object({
        cap_usd: v.number(),
        max_runs: v.optional(v.number()),
        last: v.optional(v.object({ at: v.number(), started: v.array(v.string()), held: v.optional(v.string()) })),
      })),
      // Money the trial was billed outside codecast's own accounting (shadow
      // harnesses and evals on an API key), recorded by `cast line trial
      // spend add`; `billed_by` names the key or account that billed it. It
      // counts toward the dispatcher's cap with the rest of billed money.
      outside: v.optional(v.array(v.object({ usd: v.number(), what: v.string(), billed_by: v.optional(v.string()), at: v.number(), by: v.id("users") }))),
      // The one stack the trial's decisions sit in (lineTrial.trialStackOf).
      stack_id: v.optional(v.id("decision_stacks")),
      // The viewing password every page a trial decision attaches gets
      // (trialDecision.gateTrialPages): a trial's pages quote customer text.
      page_password: v.optional(v.string()),
    })),

    created_at: v.number(),
    updated_at: v.number(),
    // Public sharing: "anyone with the link" (publicShare.ts).
    share_token: v.optional(v.string()),
  })
    .index("by_share_token", ["share_token"])
    .index("by_user_id", ["user_id"])
    .index("by_user_status", ["user_id", "status"])
    .index("by_team_id", ["team_id"])
    .index("by_workspace", ["workspace"])
    .index("by_short_id", ["short_id"])
    // A fresh role restart moves projects off the seat it retires.
    .index("by_default_session", ["default_session_id"])
    // Trial projects that start their own runs (lineTrial.dispatch).
    .index("by_trial_dispatch_cap", ["line_trial.dispatch.cap_usd"])
    // Trial projects (lineTrial.priceRunsTick prices their runs).
    .index("by_trial_since", ["line_trial.since"]),

  // A repo's icon as one person sees it, per user and repo (repo_key is normalizeGitRemote of the
  // origin): the PNG the user's daemon guessed from the checkout, and what the
  // person chose instead (shared/contracts/repoIcon.ts). A guess only ever
  // writes guess_*, so a pick or the letter tile in `choice` always wins.
  // Read by its owner alone (lib/userRepoIcons.ts), never through team_id. Not
  // the generated face the Deploys page draws per workspace (repo_icons,
  // repoIcons.ts).
  user_repo_icons: defineTable({
    user_id: v.id("users"),
    repo_key: v.string(),
    // "guess" (absent), "letter" or an icon string encoded like projects.icon.
    choice: v.optional(v.string()),
    guess_hash: v.optional(v.string()),
    // The 64 px guess as a Convex storage object (image/png, at most 16 KB).
    // Ours alone: replacing the guess deletes the old object.
    guess_storage_id: v.optional(v.id("_storage")),
    updated_at: v.number(),
  }).index("by_user_repo", ["user_id", "repo_key"]),

  // How many of a project's board tasks sit in one (workspace, status) bucket,
  // kept by the write interceptor (lib/projectTaskCounts.ts) so a project list
  // never reads the tasks themselves.
  project_task_counts: defineTable({
    project_id: v.id("projects"),
    workspace: v.string(),
    status: v.string(),
    count: v.number(),
  }).index("by_bucket", ["project_id", "workspace", "status"]),

  // Single row: the backfill cursor for project_task_counts (tasks created at
  // or before `through` are counted; `done` once the backfill caught up).
  project_task_count_state: defineTable({
    through: v.number(),
    done: v.boolean(),
  }),

  // An initiative (docs/architecture/initiatives-projects-role-page.md I1): a
  // goal the company is trying to reach, carried by an intentional set of
  // projects, with one owner who drives it. The row shape is
  // @codecast/shared/contracts/initiative. Low volume and read whole, so it
  // stays off the change feed: the web reads one live query per workspace.
  initiatives: defineTable({
    // Who created it. The access stamp reads `user_id` on every table.
    user_id: v.id("users"),
    team_id: v.optional(v.id("teams")),
    // ACCESS axis — see tasks.workspace.
    workspace: v.string(),
    short_id: v.string(), // "in-N"
    // The optimistic stub's key; the row that carries it supersedes the stub.
    client_key: v.optional(v.string()),
    title: v.string(),
    // Purpose, scope and context.
    description: v.optional(v.string()),
    status: v.union(
      v.literal("proposed"),
      v.literal("planned"),
      v.literal("active"),
      v.literal("completed"),
      v.literal("cancelled")
    ),
    // A person or a role (org-roles-run-work.md R5). Absent = nobody drives it.
    owner: v.optional(v.union(
      v.object({ kind: v.literal("user"), user_id: v.id("users") }),
      v.object({ kind: v.literal("role"), role_id: v.id("org_roles") })
    )),
    target_date: v.optional(v.number()),
    priority: v.optional(v.union(v.literal("p0"), v.literal("p1"), v.literal("p2"), v.literal("p3"))),
    labels: v.optional(v.array(v.string())),
    // Ordered, added on purpose. A project may sit in several initiatives.
    project_ids: v.array(v.id("projects")),
    // One level: a row that has a parent is never a parent itself. The parent
    // is the top level goal this one feeds.
    parent_initiative_id: v.optional(v.id("initiatives")),
    // Where it reads among its siblings, set by hand (the Goals document). Lower
    // first; a goal without one reads after those that have one, by status and date.
    position: v.optional(v.number()),
    // How the goal is measured (shared/contracts/initiative InitiativeMetric):
    // at most two numbers with a target each. The reported values live in
    // `scoreboard` by key, the template scoreboard's own shape, written by
    // the same recordScores path `cast org template report` uses.
    metrics: v.optional(v.array(metricValidator)),
    // The environments that predict it, ordered by level (contracts/envs GoalEnv).
    envs: v.optional(v.array(goalEnvValidator)),
    scoreboard: v.optional(v.record(v.string(), scoreValidator)),
    // The intent record (I5, lib/initiativeValidators): every reported value
    // by metric key oldest first, written only with `scoreboard`; why it
    // matters and what done looks like; and four lists edited one entry at a
    // time through initiatives.record.
    score_history: v.optional(v.record(v.string(), v.array(scoreValidator))),
    why: v.optional(v.string()),
    done_when: v.optional(v.string()),
    milestones: v.optional(v.array(milestoneValidator)),
    questions: v.optional(v.array(questionValidator)),
    decisions: v.optional(v.array(decisionValidator)),
    sources: v.optional(v.array(intentSourceValidator)),
    // Copied from the latest update when it is posted; "none" before one.
    health: v.union(v.literal("none"), v.literal("on_track"), v.literal("at_risk"), v.literal("off_track")),
    health_at: v.optional(v.number()),
    latest_update_id: v.optional(v.id("initiative_updates")),
    created_at: v.number(),
    updated_at: v.number(),
    // Public sharing: "anyone with the link" (publicShare.ts).
    share_token: v.optional(v.string()),
  })
    .index("by_share_token", ["share_token"])
    .index("by_user_id", ["user_id"])
    .index("by_team_id", ["team_id"])
    .index("by_workspace", ["workspace"])
    .index("by_short_id", ["short_id"])
    .index("by_parent", ["parent_initiative_id"]),

  // What the owner said about an initiative, and how it is going. Access is
  // the parent initiative's; `workspace` and `team_id` are copies written with
  // the row (an initiative never changes workspace), so a list filters on them
  // without reading the parent.
  initiative_updates: defineTable({
    initiative_id: v.id("initiatives"),
    user_id: v.id("users"),
    team_id: v.optional(v.id("teams")),
    workspace: v.string(),
    client_key: v.optional(v.string()),
    body: v.string(),
    health: v.union(v.literal("on_track"), v.literal("at_risk"), v.literal("off_track")),
    // A person, or a role through its standing session.
    by: v.union(
      v.object({ kind: v.literal("user"), user_id: v.id("users") }),
      v.object({ kind: v.literal("role"), role_id: v.id("org_roles"), conversation_id: v.optional(v.id("conversations")) })
    ),
    at: v.number(),
  })
    .index("by_initiative_at", ["initiative_id", "at"]),

  // A post on a project's Updates tab: a human status post or an agent's
  // periodic digest. Untracked by the change feed (same trade as
  // task_comments): every write bumps the parent project's updated_at, and the
  // web reads these through reactive queries, so clients stay fresh without
  // first-class sync plumbing. Access is always derived from the parent
  // project (owner or team member) — rows carry no workspace stamp of their
  // own, so they can never drift from the project's scope.
  project_updates: defineTable({
    project_id: v.id("projects"),
    // Short id ("pu-N") so the CLI can address an update for commenting.
    short_id: v.optional(v.string()),
    user_id: v.id("users"),
    author: v.string(),
    // The person behind the post; absent for agent/system authored rows.
    author_user_id: v.optional(v.id("users")),
    author_kind: v.union(v.literal("user"), v.literal("agent")),
    // "update" = a deliberate post; "digest" = an automated roll-up (the
    // weekly what-changed post). The UI badges digests differently.
    kind: v.union(v.literal("update"), v.literal("digest")),
    title: v.optional(v.string()),
    body: v.string(),
    conversation_id: v.optional(v.id("conversations")),
    // The web's optimistic stub id for a post (store/projectUpdatesSlice):
    // the row carrying it supersedes the stub when the list echoes it.
    client_key: v.optional(v.string()),
    created_at: v.number(),
    updated_at: v.number(),
    edited_at: v.optional(v.number()),
  })
    .index("by_project_created", ["project_id", "created_at"])
    .index("by_short_id", ["short_id"]),

  // Discussion under a project update. Mirrors task_comments: flat thread,
  // denormalized project_id so the timeline can scan one index.
  project_update_comments: defineTable({
    update_id: v.id("project_updates"),
    project_id: v.id("projects"),
    author: v.string(),
    author_user_id: v.optional(v.id("users")),
    author_kind: v.union(v.literal("user"), v.literal("agent")),
    text: v.string(),
    conversation_id: v.optional(v.id("conversations")),
    created_at: v.number(),
  })
    .index("by_update_created", ["update_id", "created_at"])
    .index("by_project_created", ["project_id", "created_at"]),


  // Saved list views — a named set of filters/grouping/sort for /tasks, /docs or
  // /plans. These used to live in the owner's client_state bag, which made them
  // per-user by construction: there was nowhere for a teammate to read them
  // from. As a table they can be SHARED, so a view one person tunes shows up on
  // everyone's rail instead of being rebuilt by hand three times.
  //
  // `shared` is the whole access rule: private rows are owner-only, shared rows
  // are readable by any member of the row's team. A shared row without a
  // team_id is a contradiction (nobody to share with), so writes require one.
  // Codecast mods (plan pl-839, shared/contracts/mods.ts). One row per mod an
  // author owns, carrying the bundle that runs now: `cast mod dev` rewrites it
  // on every save (rev), `cast mod publish` also snapshots it into
  // mod_versions so a version can be read back, diffed and rolled back to.
  // Access is the saved_views rule: the author, or the team it is shared with.
  mods: defineTable({
    user_id: v.id("users"),
    team_id: v.optional(v.id("teams")),
    shared: v.optional(v.boolean()),
    name: v.string(),
    title: v.optional(v.string()),
    description: v.optional(v.string()),
    // The validated codecast-mod.json; its shape lives in the shared contract.
    manifest: v.any(),
    // The bundled script (SDK + the author's module) the sandbox runs.
    code: v.string(),
    // The local half (manifest `local`), bundled for the daemon, and its hash:
    // a new hash restarts it on every machine that runs it.
    local_code: v.optional(v.string()),
    local_hash: v.optional(v.string()),
    // The author's machines (by device name) the local half is turned off on.
    local_off: v.optional(v.array(v.string())),
    // What each machine's daemon last said the local half is doing there,
    // written only when that changes.
    local_devices: v.optional(v.array(v.object({
      device: v.string(),
      state: v.union(v.literal("running"), v.literal("off"), v.literal("failed")),
      error: v.optional(v.string()),
      at: v.number(),
    }))),
    // Which of the manifest's secrets the author has set, and when (modSecrets.ts); the values live in mod_secrets.
    secrets_set: v.optional(v.array(v.object({ name: v.string(), at: v.number() }))),
    rev: v.number(),
    version: v.number(),
    enabled: v.boolean(),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_user_name", ["user_id", "name"])
    .index("by_team_id", ["team_id"]),

  mod_versions: defineTable({
    mod_id: v.id("mods"),
    version: v.number(),
    manifest: v.any(),
    code: v.string(),
    local_code: v.optional(v.string()),
    local_hash: v.optional(v.string()),
    // The source files as written, path -> text, so a version can be read,
    // forked and diffed without the author's folder.
    source: v.optional(v.any()),
    note: v.optional(v.string()),
    created_at: v.number(),
  }).index("by_mod_version", ["mod_id", "version"]),

  // Objects of the kinds mods declare (shared/contracts/mods.ts ModObjectKind):
  // `bug-14`, `inc-3`. One table for every kind; `prefix` names the kind and
  // `number` counts per workspace and prefix. `workspace` is the access key,
  // written by computeWorkspaceKey like tasks; `fields` holds the kind's own
  // fields as the declaring manifest types them.
  mod_objects: defineTable({
    user_id: v.id("users"),
    team_id: v.optional(v.id("teams")),
    workspace: v.string(),
    prefix: v.string(),
    number: v.number(),
    short_id: v.string(),
    title: v.string(),
    status: v.optional(v.string()),
    fields: v.optional(v.any()),
    body: v.optional(v.string()),
    archived: v.optional(v.boolean()),
    client_key: v.optional(v.string()),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_workspace_prefix_number", ["workspace", "prefix", "number"])
    .index("by_workspace_updated", ["workspace", "updated_at"])
    .index("by_short_id", ["short_id"])
    .index("by_client_key", ["client_key"]),

  // A mod's secrets (manifest `secrets`): encrypted values its author set,
  // attached on the server to requests bound for their declared origins
  // (modServer.ts), never sent to a browser.
  mod_secrets: defineTable({
    mod_id: v.id("mods"),
    name: v.string(),
    value_enc: v.string(),
    set_by: v.id("users"),
    updated_at: v.number(),
  }).index("by_mod_name", ["mod_id", "name"]),

  // Vault (docs/architecture/vault.md): the team's keys, logins, files and
  // saved browser sign-ins, one row per secret. `workspace` is ACCESS (a team
  // secret is every member's, a personal one its owner's); team_id is routing.
  // The value lives in secret_values (value_id), never on this row, so the
  // list and every metadata read load no ciphertext. A `requested` row is an
  // agent's ask with no value yet.
  secrets: defineTable({
    workspace: v.string(),
    team_id: v.optional(v.id("teams")),
    short_id: v.string(),
    name: v.string(),
    kind: v.union(v.literal("key"), v.literal("login"), v.literal("signin"), v.literal("file")),
    status: v.union(v.literal("ready"), v.literal("requested")),
    // The current value (secret_values). value_enc is the LEGACY inline
    // ciphertext of rows written before the split; secrets.moveValuesOut
    // moves it there.
    value_id: v.optional(v.id("secret_values")),
    value_enc: v.optional(v.string()),
    // The row name this secret's values are sealed for, when it is not the
    // row's own id: a new secret's value is sealed before its row exists
    // (lib/secretCrypto.ts sealRowOf). Never changed once set.
    seal_id: v.optional(v.string()),
    env: v.optional(v.array(v.string())),
    sites: v.optional(v.array(v.string())),
    // A sign-in whose sites or cookies an api token set with no person
    // vouching: whose token it was. Only that user's browsers sign in with it
    // or write it back until a person sets its sites (secrets.ts scopedBy).
    sites_by_token: v.optional(v.id("users")),
    note: v.optional(v.string()),
    // First 4 and last 4 of a key (shared/contracts/secrets fingerprint).
    fingerprint: v.optional(v.string()),
    // A sign-in's latest cookie expiry, so the page says when it runs out.
    signin_expires_at: v.optional(v.number()),
    created_by: v.id("users"),
    created_at: v.number(),
    updated_by: v.optional(v.id("users")),
    updated_at: v.number(),
    // When the VALUE last changed (create, rotate, fill, refresh, restore):
    // the version a sign-in's write-back names. updated_at also moves on a
    // metadata edit and is for display. Absent on rows written before it;
    // updated_at stands in until the next write.
    value_updated_at: v.optional(v.number()),
    earlier_windows: v.optional(v.array(v.object({ from: v.number(), before: v.number() }))), // a restored value's spans as current before it was rotated away (lib/secretFeed.ts valueWindows)
    rotated_at: v.optional(v.number()),
    last_used_at: v.optional(v.number()),
    last_used_by_conversation: v.optional(v.id("conversations")),
    use_count: v.optional(v.number()),
    // A row a registry owns (the key of a shared MCP server, mcpServers.ts):
    // the Vault never resolves, lists, redacts or lets anyone change it
    // (lib/managedSecret.ts). Only the owner writes it, and removing the owner removes it.
    managed_by: v.optional(v.literal("mcp_server")),
    // A request (`cast vault request`): who asked first, from which session,
    // and why. Every later session that asks for the same name is added to
    // also_requested_from, and the fill wakes them all.
    requested_by: v.optional(v.id("users")),
    requested_from_conversation: v.optional(v.id("conversations")),
    also_requested_from: v.optional(v.array(v.id("conversations"))),
    request_why: v.optional(v.string()),
    // A login with a 2FA seed, set when the value is written (never by decrypting on read).
    has_otp: v.optional(v.boolean()),
    // Ask first: an agent's read needs a person's approval per session (secret_approvals).
    ask_first: v.optional(v.boolean()),
    // Passkey: revealing it, approving an Ask first read of it and turning a guard off take a passkey.
    touch_id: v.optional(v.boolean()),
    // How many previous values secret_versions holds for it, kept by every write that moves one.
    version_count: v.optional(v.number()),
    ...secretExtraFields,
  })
    .index("by_workspace", ["workspace"])
    .index("by_workspace_name", ["workspace", "name"])
    .index("by_short_id", ["short_id"]),

  // A person's standing yes to fill a workspace's sign-in requests from their
  // own Chrome on one laptop (signinAutofill.ts). Set only by a person on the
  // web. `tried` holds when each open request was last sent there, keyed by
  // the secret's id, so a signed-out site waits AUTOFILL_RETRY_MS.
  signin_autofill: defineTable({
    user_id: v.id("users"),
    workspace: v.string(),
    team_id: v.optional(v.id("teams")),
    device_id: v.string(),
    created_at: v.number(),
    tried: v.optional(v.record(v.string(), v.number())),
  })
    .index("by_user_workspace", ["user_id", "workspace"])
    .index("by_workspace", ["workspace"]),
  // What a mod's local half published ($.publish): one value per mod and key,
  // the latest write wins. The web syncs these into the store, so the
  // sandboxed half reads them like any other data ($.local.get).
  mod_state: defineTable({
    mod_id: v.id("mods"),
    user_id: v.id("users"),
    key: v.string(),
    value: v.any(),
    device_name: v.optional(v.string()),
    updated_at: v.number(),
  })
    .index("by_mod_key", ["mod_id", "key"])
    .index("by_user", ["user_id"]),

  // A call from a mod's UI to its local half ($.local.call): queued here,
  // claimed by a daemon that runs that half, answered with a result or an error.
  mod_calls: defineTable({
    mod_id: v.id("mods"),
    // The author: whose machines run the call. caller_id is who made it and reads the answer.
    user_id: v.id("users"),
    caller_id: v.optional(v.id("users")),
    method: v.string(),
    args: v.any(),
    status: v.union(v.literal("pending"), v.literal("running"), v.literal("done"), v.literal("failed")),
    result: v.optional(v.any()),
    error: v.optional(v.string()),
    device_name: v.optional(v.string()),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_user_status", ["user_id", "status"])
    .index("by_mod_created", ["mod_id", "created_at"]),

  // What a running mod said: console lines, thrown errors, refused calls. The
  // author's loop reads them with `cast mod logs`; capped per mod on write.
  mod_logs: defineTable({
    mod_id: v.id("mods"),
    user_id: v.id("users"),
    level: v.string(),
    text: v.string(),
    created_at: v.number(),
  }).index("by_mod_created", ["mod_id", "created_at"]),

  saved_views: defineTable({
    user_id: v.id("users"),
    team_id: v.optional(v.id("teams")),
    name: v.string(),
    // "workspace" = a layout workbench: a saved arrangement of the chrome
    // itself (rails, panels, sizes) rather than of a list page's filters.
    page: v.union(v.literal("tasks"), v.literal("docs"), v.literal("plans"), v.literal("decisions"), v.literal("workspace")),
    // The list preferences this view restores. Deliberately loose: the pages own
    // their own pref vocabularies and grow new filters often, and a view is only
    // ever handed straight back to the page that wrote it.
    prefs: v.any(),
    shared: v.optional(v.boolean()),
    // Presentation, so a rail of views is scannable rather than a wall of text.
    icon: v.optional(v.string()),
    color: v.optional(v.string()),
    // Client-minted idempotency key: an optimistic create writes a stub under
    // this key and the server row supersedes it, so a retried create can never
    // leave two copies of the same view.
    client_key: v.optional(v.string()),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_user_id", ["user_id"])
    .index("by_team_id", ["team_id"])
    .index("by_client_key", ["client_key"]),

  // Entity-to-conversation association. Messages stay in the existing
  // conversations/messages substrate; this row only records that a conversation
  // relates to a Task/Plan and how. Existing direct task/plan conversation
  // fields remain part of their existing execution surfaces; new associations
  // also write here (see dispatch.linkConversationToObject).
  //
  // A row whose conversation / task / plan side is hard-deleted lingers:
  // reads re-check access and omit danglers (no leak) and unlink can clear
  // them, so a GC hook on those deleters is deliberately deferred.
  entity_conversations: defineTable({
    user_id: v.id("users"),
    team_id: v.optional(v.id("teams")),
    entity_type: linkableEntityTypeValidator,
    entity_id: v.string(),
    conversation_id: v.id("conversations"),
    relationship: v.union(
      v.literal("discussion"),
      v.literal("work"),
      v.literal("investigation"),
      v.literal("evidence"),
    ),
    created_at: v.number(),
  })
    .index("by_entity", ["entity_type", "entity_id"])
    .index("by_conversation", ["conversation_id"]),

  plans: defineTable({
    user_id: v.id("users"),
    team_id: v.optional(v.id("teams")),
    // ACCESS axis — see tasks.workspace.
    workspace: v.optional(v.string()),
    project_id: v.optional(v.id("projects")),
    project_path: v.optional(v.string()),
    short_id: v.string(),
    title: v.string(),
    // Generated 1-2 word NAME ("Auth redirect"), filled by the short-title
    // cron (titleGeneration.fillShortTitles) for rows that lack one; cleared
    // when the title changes so it regenerates. Reference pills show it on
    // repeat mentions in prose.
    short_title: v.optional(v.string()),
    description: v.optional(v.string()),
    goal: v.optional(v.string()),
    acceptance_criteria: v.optional(v.array(v.string())),
    status: v.union(
      v.literal("draft"),
      v.literal("active"),
      v.literal("paused"),
      v.literal("done"),
      v.literal("abandoned"),
    ),
    source: v.union(
      v.literal("human"),
      v.literal("agent"),
      v.literal("insight"),
      v.literal("promoted"),
      v.literal("plan_mode"),
      v.literal("imported"),
    ),
    plan_mode_key: v.optional(v.string()), // The key an ExitPlanMode plan was saved under (its doc's source_file): it outlives the doc. A Plan subagent's plan has none.
    owner_id: v.optional(v.id("users")),
    task_ids: v.optional(v.array(v.id("tasks"))),
    progress: v.optional(v.object({
      total: v.number(),
      done: v.number(),
      in_progress: v.number(),
      open: v.number(),
    })),
    progress_log: v.optional(v.array(v.object({
      timestamp: v.number(),
      entry: v.string(),
      session_id: v.optional(v.string()),
    }))),
    decision_log: v.optional(v.array(v.object({
      timestamp: v.number(),
      decision: v.string(),
      rationale: v.optional(v.string()),
      session_id: v.optional(v.string()),
    }))),
    discoveries: v.optional(v.array(v.object({
      timestamp: v.number(),
      finding: v.string(),
      session_id: v.optional(v.string()),
    }))),
    context_pointers: v.optional(v.array(v.object({
      label: v.string(),
      path_or_url: v.string(),
    }))),
    // Unified comment/entry timeline (replaces progress_log, decision_log, discoveries, context_pointers for new writes)
    entries: v.optional(v.array(v.object({
      type: v.union(
        v.literal("progress"),
        v.literal("decision"),
        v.literal("discovery"),
        v.literal("reference"),
        v.literal("blocker"),
        v.literal("note"),
        // The shared log's entries (cast plan comment --type fail|interface);
        // a fact is stored as "discovery".
        v.literal("fail"),
        v.literal("interface"),
      ),
      timestamp: v.number(),
      session_id: v.optional(v.string()),
      content: v.string(),
      author: v.optional(v.string()),
      rationale: v.optional(v.string()),
      path_or_url: v.optional(v.string()),
      // The writer's checkout when it wrote: short HEAD, "+dirty" with uncommitted changes.
      commit: v.optional(v.string()),
    }))),
    session_ids: v.optional(v.array(v.id("conversations"))),
    current_session_id: v.optional(v.id("conversations")),
    created_from_conversation_id: v.optional(v.id("conversations")),
    created_from_insight_id: v.optional(v.id("session_insights")),
    // The call this plan was pulled from (a transcripts row). Set by `cast
    // plan create --from-call`.
    from_call: v.optional(v.id("transcripts")),
    doc_id: v.optional(v.id("docs")),
    plan_version: v.optional(v.number()),
    drive_state: v.optional(
      v.object({
        current_round: v.number(),
        total_rounds: v.number(),
        rounds: v.array(
          v.object({
            round: v.number(),
            findings: v.array(v.string()),
            fixed: v.array(v.string()),
            deferred: v.optional(v.array(v.string())),
          }),
        ),
      }),
    ),
    model_stylesheet: v.optional(v.string()),
    fidelity: v.optional(v.union(
      v.literal("full"),
      v.literal("compact"),
      v.literal("summary_high"),
      v.literal("summary_medium"),
      v.literal("summary_low"),
      v.literal("truncate"),
    )),
    retro: v.optional(v.object({
      smoothness: v.string(),
      headline: v.string(),
      learnings: v.array(v.any()),
      friction_points: v.array(v.any()),
      open_items: v.array(v.any()),
      generated_at: v.number(),
    })),
    join_policy: v.optional(v.union(
      v.literal("wait_all"),
      v.literal("first_success"),
      v.literal("k_of_n"),
      v.literal("quorum"),
    )),
    join_k: v.optional(v.number()),
    // How the plan's agents share findings; absent = "lead" (lib/messagingPolicyValidator).
    messaging_policy: v.optional(messagingPolicyValidator),
    orchestration_metadata: v.optional(
      v.object({
        wave_count: v.optional(v.number()),
        last_wave_at: v.optional(v.number()),
        agent_count: v.optional(v.number()),
        last_orchestrated_at: v.optional(v.number()),
      }),
    ),
    escalation_log: v.optional(
      v.array(
        v.object({
          task_id: v.optional(v.string()),
          reason: v.string(),
          created_at: v.number(),
          resolved: v.optional(v.boolean()),
        }),
      ),
    ),

    // Workflow binding
    workflow_id: v.optional(v.id("workflows")),
    workflow_run_id: v.optional(v.id("workflow_runs")),

    // Public sharing
    share_token: v.optional(v.string()),

    // ── Charter (docs/architecture/org-staffing.md S7); `goal` above is the
    // program's goal, these complete it.
    success_metrics: v.optional(v.array(v.string())),
    priority: v.optional(v.union(v.literal("p0"), v.literal("p1"), v.literal("p2"), v.literal("p3"))),
    owner_role_id: v.optional(v.id("org_roles")),
    non_goals: v.optional(v.array(v.string())),

    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_short_id", ["short_id"])
    .index("by_short_title", ["short_title"])
    .index("by_share_token", ["share_token"])
    .index("by_user_id", ["user_id"])
    .index("by_user_status", ["user_id", "status"])
    .index("by_team_id", ["team_id"])
    .index("by_team_status", ["team_id", "status"])
    .index("by_team_updated", ["team_id", "updated_at"])
    .index("by_workspace", ["workspace"]).index("by_workspace_updated", ["workspace", "updated_at"])
    .index("by_created_from_conversation_id", ["created_from_conversation_id"])
    .index("by_project_id", ["project_id"])
    .index("by_doc_id", ["doc_id"]),

  // How far each session has read its plan's shared log (plans with
  // messaging_policy "shared-log"): planLog.unread delivers each fact, fail and
  // interface entry once per session, then moves read_at past it.
  plan_log_reads: defineTable({
    conversation_id: v.id("conversations"),
    plan_id: v.id("plans"),
    read_at: v.number(),
  }).index("by_conversation_plan", ["conversation_id", "plan_id"]),

  tasks: defineTable({
    user_id: v.id("users"),
    team_id: v.optional(v.id("teams")),
    // ACCESS, independent of team_id (which stays routing): "team:<id>" or
    // "user:<id>" — see lib/access.ts workspaceKey. Written at create,
    // recomputed only when a linked conversation's visibility changes.
    workspace: v.optional(v.string()),
    project_id: v.optional(v.id("projects")),
    parent_id: v.optional(v.id("tasks")),
    plan_id: v.optional(v.id("plans")),
    // Made only because a run needed a task (changes.md CH8): the change it carries.
    carrier_of: v.optional(v.id("code_changes")),
    // Client-minted idempotency key for optimistic creates: webCreate returns
    // the existing row for a repeat key, so a retried/replayed create (timeout
    // after commit, lost ack) never inserts a second task.
    client_key: v.optional(v.string()),
    short_id: v.string(),

    title: v.string(),
    // Generated 1-2 word NAME ("Auth redirect"), filled by the short-title
    // cron (titleGeneration.fillShortTitles) for rows that lack one; cleared
    // when the title changes so it regenerates. Reference pills show it on
    // repeat mentions in prose.
    short_title: v.optional(v.string()),
    description: v.optional(v.string()),
    task_type: v.union(
      v.literal("feature"),
      v.literal("bug"),
      v.literal("task"),
      v.literal("chore")
    ),
    // The status CATEGORY — one of the six canonical values every index,
    // filter and close predicate keys on. A team's custom statuses refine it
    // via status_id below; this field never holds a custom value.
    status: taskStatusCategoryValidator,
    // Id of a team-defined status within the category (teams.task_statuses).
    // Absent = the category's default. Resolution falls back to the category
    // default when the id no longer exists, so deleting a status needs no
    // task migration.
    status_id: v.optional(v.string()),
    priority: v.union(...TASK_PRIORITIES.map((p) => v.literal(p))),

    assignee: v.optional(v.string()),
    labels: v.optional(v.array(v.string())),

    // Manual list rank (fractional; unranked rows fall back to created_at,
    // which shares the ms scale so midpoint inserts stay consistent).
    sort_order: v.optional(v.number()),
    // Short id of the canonical task this one duplicates; set when a human
    // marks a duplicate (which also drops this task).
    duplicate_of: v.optional(v.string()),

    model: v.optional(v.string()),
    verify_with: v.optional(v.string()),
    max_visits: v.optional(v.number()),
    retry_target: v.optional(v.string()),
    thread_id: v.optional(v.string()),
    fidelity: v.optional(v.string()),
    condition: v.optional(v.string()),

    // Dependencies
    blocked_by: v.optional(v.array(v.string())),
    blocks: v.optional(v.array(v.string())),
    // The task graph (docs/architecture/task-graph.md). Waits are blockers on
    // something that is not a task (TG2); every write goes through
    // lib/waitWrite.writeWaits, which keeps waiting_since set exactly while one
    // is waiting. Events find their tasks through the target's back
    // reference (waiting_task_ids on the PR or decision), never a scan.
    waits: v.optional(v.array(taskWaitValidator)),
    waiting_since: v.optional(v.number()),
    // Links that do not block (TG5), all task short ids. related is mirrored
    // on both rows like blocks.
    found_during: v.optional(v.string()),
    superseded_by: v.optional(v.string()),
    related: v.optional(v.array(v.string())),
    // Execution hint read before spawning (TG8).
    effort: v.optional(v.union(...TASK_EFFORTS.map((e) => v.literal(e)))),
    // Bookkeeping kept out of default views, feed and notifications (TG9).
    ephemeral: v.optional(v.boolean()),

    // Session linkage
    conversation_ids: v.optional(v.array(v.id("conversations"))),
    // conversation_ids[0], indexed (lib/accessKeys.ts firstLinkedConversationStamp).
    first_linked_conversation: v.optional(v.id("conversations")),
    created_from_conversation: v.optional(v.id("conversations")),
    created_from_insight: v.optional(v.id("session_insights")),
    // The call this task was pulled from (a transcripts row). Set by `cast
    // task create --from-call`, `cast task update --call`, or the call page;
    // the call page lists its tasks through by_from_call.
    from_call: v.optional(v.id("transcripts")),
    last_session_summary: v.optional(v.string()),
    attempt_count: v.optional(v.number()),
    last_attempted_at: v.optional(v.number()),
    retry_count: v.optional(v.number()),
    max_retries: v.optional(v.number()),

    // Origin tracking. "agent" is the catch-all for a task an agent filed from
    // inside its own session; "meeting" is the narrower provenance for a task
    // an agent transcribed out of a human meeting, so the two can be told
    // apart in the UI (a meeting task represents something people agreed to do,
    // an agent task is usually machine bookkeeping). "template" and "fork" are
    // written by plans.instantiateTemplate / plans.fork — they were missing here,
    // so every insert on those two paths failed this validator at runtime.
    source: v.union(
      v.literal("human"),
      v.literal("agent"),
      v.literal("meeting"),
      v.literal("insight"),
      v.literal("import"),
      v.literal("plan_mode"),
      v.literal("todo_sync"),
      v.literal("template"),
      v.literal("fork"),
      // A cause the signal door opened (the-line-end-to-end.md LE4).
      v.literal("signal"),
      // Work toward a priority's result the priority pass found no task for (priorityPassLinkWrite writeLinks).
      v.literal("priority_pass"),
    ),
    confidence: v.optional(v.number()),
    promoted: v.optional(v.boolean()),
    triage_status: v.optional(v.union(
      v.literal("active"),
      v.literal("suggested"),
      v.literal("dismissed"),
    )),

    // Visibility (inherited from source conversation for mined tasks)
    is_private: v.optional(v.boolean()),
    team_visibility: v.optional(v.union(v.literal("summary"), v.literal("full"), v.literal("private"))),

    // Drive state (iterative polish)
    drive: v.optional(v.object({
      current_round: v.number(),
      total_rounds: v.number(),
      rounds: v.array(v.object({
        round: v.number(),
        findings: v.array(v.string()),
        fixed: v.array(v.string()),
        deferred: v.optional(v.array(v.string())),
      })),
    })),

    // Structured execution (superpowers-style orchestration)
    steps: v.optional(v.array(v.object({
      title: v.string(),
      done: v.optional(v.boolean()),
      verification: v.optional(v.string()),
    }))),
    acceptance_criteria: v.optional(v.array(v.string())),
    execution_status: v.optional(v.union(
      v.literal("done"),
      v.literal("done_with_concerns"),
      v.literal("blocked"),
      v.literal("needs_context"),
    )),
    execution_concerns: v.optional(v.string()),
    verification_evidence: v.optional(v.string()),
    files_changed: v.optional(v.array(v.string())),
    // The author's walkthrough of the change, written at handoff (ct-57527).
    change_guide: v.optional(changeGuideValidator),
    // The review station's verdict (docs/architecture/the-line.md L3).
    // Written by tasks.update alongside the status move; the independence
    // rule reads it when a role's session tries to close the task.
    review_verdict: v.optional(v.object({
      verdict: v.union(v.literal("approve"), v.literal("changes"), v.literal("reject")),
      by_conversation_id: v.optional(v.id("conversations")),
      at: v.number(),
      note: v.optional(v.string()),
      // An approve that did not close the task: its change was not on the default branch, or a run was still going.
      // The task closes when that change lands (lib/taskLanded). Gone once the task leaves review.
      waits: v.optional(v.boolean()),
    })),
    estimated_minutes: v.optional(v.number()),
    actual_minutes: v.optional(v.number()),
    started_at: v.optional(v.number()),
    agent_session_id: v.optional(v.string()),
    wave_number: v.optional(v.number()),
    priority_weight: v.optional(v.number()),
    last_heartbeat: v.optional(v.number()),
    progress_pct: v.optional(v.number()),

    // Workflow binding
    workflow_run_id: v.optional(v.id("workflow_runs")),
    workflow_node_id: v.optional(v.string()),

    project_path: v.optional(v.string()),

    created_at: v.number(),
    // Stamped by every task_comments insert (insertTaskComment): the one field
    // that tells a replica "a joined comment changed" — the sync log carries
    // task rows only, so this is the refetch trigger for cached comments.
    last_comment_at: v.optional(v.number()),
    updated_at: v.number(),
    closed_at: v.optional(v.number()),
    // The newest commit that names this task and landed on its repository's
    // default branch (a push webhook, lib/taskLanded): a fix merged by hand or
    // committed straight to main, which no run of the line recorded. `own_at` is when the task's own change last landed
    // (0 or absent: none is known to have), which a later commit that mentions the task leaves alone. `at` is when we
    // heard of it; `landed_at` its place in the branch's order (or when its pull request merged), kept when that differs.
    landed: v.optional(v.object({ sha: v.string(), at: v.number(), url: v.string(), repository: v.string(), branch: v.string(), own_at: v.optional(v.number()), landed_at: v.optional(v.number()) })),
    // Provider twin: a Linear issue or a GitHub issue backing this task.
    // Server authored only. docs/architecture/issue-sync.md S1.1.
    // Public sharing: "anyone with the link" (publicShare.ts).
    share_token: v.optional(v.string()),
    external: v.optional(taskExternalValidator),

    // The line, end to end (docs/architecture/the-line-end-to-end.md).
    // A cause is a task signals attach to (LE4): how many, when, and the
    // fingerprints that reach it. Written by signals.ts only.
    cause: v.optional(v.object({
      signal_count: v.number(),
      first_seen: v.number(),
      last_seen: v.number(),
      fingerprints: v.array(v.string()),
      // Bring findings (learning-loop.md LL3): the product's issue this
      // problem is. One key, one problem; a second key arrives only through
      // a merge, and is listed in merged_keys.
      issue_key: v.optional(v.string()),
      merged_keys: v.optional(v.array(v.string())),
      // Set on a problem folded into another by a merge (also dropped, with
      // duplicate_of naming the survivor).
      merged_into: v.optional(v.id("tasks")),
      // The issue key this one was split off from.
      split_from: v.optional(v.string()),
      // Set when a line closed it without a change (`cast line dissolve`):
      // when, and the reason a person reads; for a problem already fixed, when
      // the fix went live. Findings from before the fix (else the close) still
      // join it (findingGroups.absorbsFinding); one from after the fix reopens
      // it (findingGroups.recursAfterFix).
      // coaching: no code or prompt to change; the person on Union's side who
      // missed it is coached, by the role named here (or its name when no role).
      // `quiet`: closed by its live flow's bar for waiting with no new finding (liveFlowQuiet.ts); fixed_at is then the close.
      dissolved: v.optional(v.object({ at: v.number(), note: v.string(), fixed_at: v.optional(v.number()), quiet: v.optional(v.boolean()), coaching: v.optional(v.object({ owner: v.string(), role_id: v.optional(v.id("org_roles")) })) })),
      // When findings last joined it after it opened (a move, a merge, or a
      // finding attached to it): a trial problem regrouped since its last run
      // is due a new one (lineTrial.dispatch).
      joined_at: v.optional(v.number()),
      // How many findings it held when the ground step wrote its note
      // (lineGround.regroundWhenRegrouped): the note quotes what it read.
      grounded_count: v.optional(v.number()),
      // How its project was decided (lib/signalPlacement.ts, the-line-model.md
      // LM1): settled by the expectation its first signal breaks, the filer or
      // a single-purpose source; a default or nothing, which the ground step
      // replaces with its own placement ("ground"). Absent on problems opened
      // before it was kept, and on ones a person made.
      placed: v.optional(signalPlacedValidator),
      // The title and the findings on the problem when it was written
      // (lineRetitle.ts): once none of them is left, the problem is renamed
      // from the findings on it now.
      titled: v.optional(v.object({ title: v.string(), from: v.array(v.string()) })),
      // The problem's name in a list (lineRetitle.ts): one clause under 80
      // characters, no ids, written for `for`, the title it names. A title
      // short enough to list needs none; a new title is named again.
      named: v.optional(v.object({ name: v.string(), for: v.string() })),
      // The value of fixing it and the family of its cause (problemScores.ts,
      // learning-loop.md LL15): written by the scoring pass, read by the
      // line's ranking and the Problems view. `version` is the prompt's
      // SCORE_VERSION; the cluster is dropped when a new score is written.
      scored: v.optional(v.object({
        score: v.number(),
        harm: v.number(),
        reach: v.number(),
        fixability: v.number(),
        reason: v.string(),
        root_cause: v.string(),
        cluster_key: v.optional(v.string()),
        cluster_name: v.optional(v.string()),
        at: v.number(),
        version: v.string(),
      })),
    })),
    // The ground node's fields (LE5): the goal the cause threatens ("none"
    // parks it), what kind of change it needs, how much review it needs, and
    // whether it can be worked as it stands.
    goal_ref: v.optional(v.string()),
    // Derived from LINE_CATEGORIES, the ground prompt's own list, so the
    // stored field, the ground validator and the prompt cannot disagree.
    // `line` is a change to the project's line itself (line-map.md LX6).
    category: v.optional(v.union(...LINE_CATEGORIES.map((c) => v.literal(c)))),
    risk: v.optional(v.union(v.literal("low"), v.literal("review"), v.literal("plan"))),
    readiness: v.optional(v.union(
      v.literal("ready"),
      v.literal("needs_context"),
      v.literal("not_actionable"),
    )),
    readiness_note: v.optional(v.string()),
    // The watch after ship (LE12): a signal on one of the cause's
    // fingerprints before this time reopens it, when what it saw happened
    // after watch_from, the moment the fix went live (signals.ts watchReopens).
    watch_from: v.optional(v.number()),
    watch_until: v.optional(v.number()),
    // When a watch ended quiet and closed the cause as resolved (LE12).
    // Cleared by a reopen.
    resolved_at: v.optional(v.number()),
    // The change card's published page (LE10).
    card_slug: v.optional(v.string()),
    // The effect on a goal metric this change is expected to have, and what
    // the metric did after ship (shared/contracts/predictedEffect.ts). A goal
    // reads its predictions from here, by the goal each one serves
    // (by_workspace_prediction).
    predicted: v.optional(predictedValidator),
    realised: v.optional(realisedValidator),
  })
    .index("by_user_id", ["user_id"])
    .index("by_user_status", ["user_id", "status"])
    .index("by_user_updated", ["user_id", "updated_at"])
    .index("by_project_id", ["project_id"])
    .index("by_project_status", ["project_id", "status"])
    // A project's tasks in one status, newest touched first: `cast task ls
    // --project` stops at its limit instead of reading the project (10k
    // unfinished rows under one project timed the list out, 2026-11-10).
    .index("by_project_status_updated", ["project_id", "status", "updated_at"])
    // The same read over one triage state, so a list without mined rows
    // does not walk past thousands of suggested problems to find real work.
    .index("by_project_triage_status_updated", ["project_id", "triage_status", "status", "updated_at"])
    // A project's real work without its untriaged rows (org resolveScope): a
    // review files thousands of suggested problems under one project.
    .index("by_project_triage", ["project_id", "triage_status"])
    // Sparse: tasks filed under a plan. Powers the org scope feed (docs/
    // architecture/scopes-and-feed.md F2) reading a plan's tasks directly.
    .index("by_plan_id", ["plan_id"])
    .index("by_carrier_of", ["carrier_of"])
    .index("by_parent_id", ["parent_id"])
    .index("by_share_token", ["share_token"])
    .index("by_short_id", ["short_id"])
    // Sparse: only tasks with a wait still waiting (TG2).
    .index("by_waiting_since", ["waiting_since"])
    // Sparse: what was found while working on a task (TG5).
    .index("by_found_during", ["found_during"])
    .index("by_short_title", ["short_title"])
    // Sparse in practice: only causes in watch (LE12) carry watch_until;
    // signals.sweepWatches reads the ended ones.
    .index("by_watch_until", ["watch_until"])
    .index("by_prediction_due", ["predicted.due_at"])
    .index("by_workspace_prediction", ["workspace", "predicted.goal"])
    // Sparse in effect: a problem whose fix landed on its default branch (tasks.landed). The deploy stage reads a
    // workspace's landed fixes here beside the line runs' merges (deploys.md DP2).
    .index("by_workspace_landed", ["workspace", "landed.at"])
    .index("by_client_key", ["user_id", "client_key"])
    .index("by_team_id", ["team_id"])
    .index("by_team_status", ["team_id", "status"])
    .index("by_team_updated", ["team_id", "updated_at"])
    .index("by_workspace", ["workspace"])
    // A workspace's tasks touched in a trailing window (page data readers).
    .index("by_workspace_updated", ["workspace", "updated_at"])
    // Ordered by updated_at within a status: a live query tab reads the most
    // recently touched open tasks, not the newest created.
    .index("by_workspace_status", ["workspace", "status", "updated_at"])
    // LE6: the open causes in a whole workspace role's boundary.
    .index("by_workspace_source_status", ["workspace", "source", "status"])
    // LE5: the open causes no one has grounded yet (readiness unset), which
    // lineGround.sweep grounds before admission can rank them.
    .index("by_source_status_readiness", ["source", "status", "readiness"])
    // The line sweep's candidate reads (orgLine.linePool): open, ready causes of
    // one scope project, or of one workspace for a whole workspace role, oldest
    // first, so a pass reads only the window it ranks, however long the backlog.
    .index("by_project_source_status_readiness", ["project_id", "source", "status", "readiness"])
    .index("by_workspace_source_status_readiness", ["workspace", "source", "status", "readiness"])
    // A live flow's queue (liveFlows.ts): a workspace's open, ready causes by
    // their scored value, so the queue reads its head without the backlog.
    .index("by_workspace_source_status_readiness_score", ["workspace", "source", "status", "readiness", "cause.scored.score"])
    .index("by_created_from_conversation", ["created_from_conversation"])
    .index("by_first_linked_conversation", ["first_linked_conversation"])
    .index("by_from_call", ["from_call"])
    .index("by_assignee_status", ["assignee", "status"])
    .index("by_assignee_updated", ["assignee", "updated_at"])
    // The provider twin lookup: every inbound issue event resolves its task
    // through this one index. issue-sync.md S1.1.
    .index("by_external", ["external.provider", "external.id"])
    // Staged: it fills without holding up a deploy. A later change takes the flag off, then code may read it.
    .index("by_external_workspace", { fields: ["external.provider", "external.id", "workspace"], staged: true })
    // Staged: it fills without holding up a deploy. A later change takes the flag off, then code may read it.
    .index("by_external_in_source", { fields: ["external.provider", "external.id", "external.source_id"], staged: true })
    .index("by_external_source", ["external.source_id", "external.gone"])
    // `cast task ls -q` searches one workspace's titles here (tasks.listTasksCore):
    // filtering a whole open set in memory ran out of memory on a large team.
    .searchIndex("search_tasks_v2", {
      searchField: "title",
      filterFields: ["user_id", "project_id", "status", "workspace"],
    }),

  // One observation from the world, typed by the finder that saw it
  // (docs/architecture/the-line-end-to-end.md LE3). Written only through
  // signals.ingest, which attaches it to a cause task (LE4). workspace and
  // team_id are stamped from the same data context a task create uses.
  signals: defineTable({
    user_id: v.id("users"),
    team_id: v.optional(v.id("teams")),
    workspace: v.string(),
    short_id: v.string(),
    source: v.string(),
    kind: v.union(
      v.literal("bug"),
      v.literal("regression"),
      v.literal("prompt_miss"),
      v.literal("ux"),
      v.literal("cohesion"),
      v.literal("request"),
      v.literal("flowstop"),
    ),
    fingerprint: v.string(),
    title: v.string(),
    detail_md: v.optional(v.string()),
    evidence_url: v.optional(v.string()),
    subject: v.optional(v.string()),
    goal_hint: v.optional(v.string()),
    observed_at: v.number(),
    // The earliest the behavior it reports can have happened, when that is
    // earlier than observed_at: 0 for a review of a whole history, which
    // cannot date what it found. Whether it shows a fix failing reads this
    // (findingGroups.evidenceAt).
    happened_after: v.optional(v.number()),
    created_at: v.number(),
    // The cause it reached; absent while the signal is held: no open cause
    // holds its key and nothing converted it into one (LE4).
    task_id: v.optional(v.id("tasks")),
    // The project of the cause it reached, else the one it was filed into
    // (line-profile.md LP1).
    project_id: v.optional(v.id("projects")),
    // Set when the finder filed it for a project other than its cause's: a
    // fingerprint attaches across the workspace (the-line-end-to-end.md LE4).
    filed_for_project_id: v.optional(v.id("projects")),
    // How the project it was filed for was decided (lib/signalPlacement.ts);
    // a held signal placed later opens its problem with the same standing.
    placed: v.optional(signalPlacedValidator),
    // "similar": grouping put it on the problem whose findings read the same (learning-loop.md LL9).
    // "message": a problem already held its message under another expectation (signals.ts messageCause).
    attach: v.union(v.literal("fingerprint"), v.literal("message"), v.literal("judge"), v.literal("similar"), v.literal("new"), v.literal("person"), v.literal("held")),
    // The moment a codecast judge read when it made this finding (mo-N,
    // learning-loop.md LL8); judge, judge_version and severity name the rest.
    moment: v.optional(v.string()),
    // The moments whose newest run of this finding's judge files it (mo-N):
    // one message shows in several moments (a contact's conversation and each
    // match of it), so a finding leaves only when none of them files it any
    // more (judgeRetire.settleRun). Absent on rows from before it was kept.
    held_by: v.optional(v.array(v.string())),
    // Set when this signal reopened a cause in watch (LE12).
    reopened: v.optional(v.boolean()),
    // The role whose line run introduced the defect this signal names (the
    // fix-loop finder, fingerprint szz:<sha>); read by orgHealth per role.
    role_id: v.optional(v.id("org_roles")),
    // A finding a product's judge made (learning-loop.md LL3): which judge,
    // which version of it, and how bad it rated what it saw.
    judge: v.optional(v.string()),
    judge_version: v.optional(v.string()),
    severity: v.optional(v.number()),
    // Issue lineage (LL3): the issue key this row's issue was merged into, so
    // the old key resolves to the survivor's problem; and the key a split
    // moved it off (its fingerprint is then the new issue's key).
    merged_into: v.optional(v.string()),
    split_from: v.optional(v.string()),
    // The problem a merge moved this finding off (signals.foldProblem), so the
    // merge can be undone exactly (signals.unfoldProblem).
    folded_from: v.optional(v.id("tasks")),
    // A judge's finding marked wrong, and what diagnosing it found
    // (learning-loop.md LL11, convex/judgeReview.ts). The finding stays where
    // it was filed; the case it became is a signal of its own (case_of).
    judge_review: v.optional(v.object({
      // label: a person marked the decision wrong. dissolve: a line run's
      // proof found the judge had scored a good moment as a break.
      trigger: v.union(v.literal("label"), v.literal("dissolve")),
      by: v.optional(v.id("users")),
      run_id: v.optional(v.id("workflow_runs")),
      // The person's words, and what a correct judgment of the moment does.
      note: v.optional(v.string()),
      sentence: v.optional(v.string()),
      at: v.number(),
      state: v.union(v.literal("waiting"), v.literal("diagnosing"), v.literal("diagnosed"), v.literal("failed")),
      // Why it is still waiting, in words.
      waiting_on: v.optional(v.string()),
      attempts: v.number(),
      diagnosis_run_id: v.optional(v.id("workflow_runs")),
      // The one question: was the fact the judge needed missing from what
      // it saw, or there and misread; upheld when the records show the
      // finding was right after all.
      answer: v.optional(v.union(v.literal("missing"), v.literal("misread"), v.literal("upheld"))),
      fact: v.optional(v.string()),
      why: v.optional(v.string()),
      // What the case was filed against, and the case.
      against: v.optional(v.union(v.literal("judge"), v.literal("input"), v.literal("extractor"))),
      case_id: v.optional(v.id("signals")),
      diagnosed_at: v.optional(v.number()),
    })),
    // Held because grouping could not compare it when it came in (the budget refused, or the embedding failed), with
    // the words grouping reads; the sweep groups it once there is room, where filing it as new opened a problem each.
    awaiting_grouping: v.optional(v.object({ since: v.number(), text: v.string() })),
    // On a case against a judge (LL11): the finding it was made from.
    case_of: v.optional(v.id("signals")),
    // A judge's finding withdrawn because a newer judging of its moment
    // (a later judge version, or the same moment judged again) did not find
    // it (moments.ts rejudge). It leaves its problem; task_id there is the
    // problem it was on, kept so the record can say where it came from.
    retired: v.optional(v.object({
      at: v.number(),
      reason: v.string(),
      task_id: v.optional(v.id("tasks")),
      judge_version: v.optional(v.string()),
    })),
    // A finding that asks a person to act (an agent's escalation, personAsk.ts) that a person said is done: it
    // leaves For you (line-journeys.md LJ6.1 `ask`). The finding stays where it was filed.
    ask_done: v.optional(v.object({ at: v.number(), by: v.id("users") })),
  })
    // Wrong findings by where their diagnosis stands (LL11), for the sweep.
    .index("by_judge_review_state", ["judge_review.state"])
    .index("by_workspace_fingerprint", ["workspace", "fingerprint"])
    // The keys merged into an issue (LL3), for an issue with no finding of its own yet.
    .index("by_workspace_merged_into", ["workspace", "merged_into"])
    .index("by_project_created", ["project_id", "created_at"])
    .index("by_task", ["task_id", "created_at"])
    // A problem's withdrawn findings (judgeRetire), so a card on it can say where its evidence went.
    .index("by_retired_task", ["retired.task_id"])
    .index("by_workspace_created", ["workspace", "created_at"])
    // The line's feed (signals.webList): a workspace's live findings, newest first. A withdrawn finding (retired) is
    // read nowhere on the line, and a judge withdraws most of what it files when it judges a moment again, so
    // reading past them spent the feed's cap on rows every reader drops.
    .index("by_workspace_live_created", ["workspace", "retired", "created_at"])
    // A line's breaks (the-line-model.md LM5): a judge files the expectation
    // id it breaks as the subject, and the expectations page counts them.
    .index("by_workspace_subject", ["workspace", "subject", "created_at"])
    // One finder's findings, newest first (cast signal ls --source): a window of the whole workspace held a few
    // hours of them once a judge filed 60 an hour (Oct 26).
    .index("by_workspace_source_created", ["workspace", "source", "created_at"])
    // Findings held because grouping could not compare them, oldest first, for the sweep (findingRegroup.groupAwaiting).
    .index("by_awaiting_grouping", ["awaiting_grouping.since"])
    .index("by_short_id", ["short_id"]),

  orchestration_events: defineTable({
    user_id: v.id("users"),
    plan_id: v.optional(v.id("plans")),
    plan_short_id: v.optional(v.string()),
    task_short_id: v.optional(v.string()),
    event_type: v.union(
      v.literal("agent_spawned"),
      v.literal("agent_completed"),
      v.literal("agent_failed"),
      v.literal("agent_timeout"),
      v.literal("task_completed"),
      v.literal("task_blocked"),
      v.literal("task_needs_context"),
      v.literal("merge_succeeded"),
      v.literal("merge_failed"),
      v.literal("wave_started"),
      v.literal("drive_round_started"),
      v.literal("drive_round_completed"),
      v.literal("plan_completed"),
      v.literal("retro_generated"),
      v.literal("verification_spawned"),
    ),
    detail: v.optional(v.string()),
    metadata: v.optional(v.any()),
    created_at: v.number(),
  })
    .index("by_plan_id", ["plan_id", "created_at"])
    .index("by_plan_short_id", ["plan_short_id", "created_at"])
    .index("by_user_id", ["user_id", "created_at"]),

  progress_events: defineTable({
    user_id: v.id("users"),
    plan_id: v.optional(v.id("plans")),
    plan_short_id: v.optional(v.string()),
    task_short_id: v.optional(v.string()),
    event_type: v.string(),
    detail: v.optional(v.string()),
    metadata: v.optional(v.any()),
    sequence: v.number(),
    created_at: v.number(),
  })
    .index("by_plan_short_id", ["plan_short_id", "sequence"])
    .index("by_plan_id", ["plan_id", "sequence"])
    .index("by_user_id", ["user_id", "created_at"]),

  task_comments: defineTable({
    task_id: v.id("tasks"),
    author: v.string(),
    // The writer when a person wrote it. Absent on agent and system rows, so
    // the Threads unread rule counts them as someone else's.
    author_user_id: v.optional(v.id("users")),
    text: v.string(),
    conversation_id: v.optional(v.id("conversations")),
    comment_type: v.union(
      v.literal("progress"),
      v.literal("blocker"),
      v.literal("review"),
      v.literal("note")
    ),
    image_storage_ids: v.optional(v.array(v.string())),
    // Provider twin of this comment (Linear comment / GitHub issue comment).
    // Set when pulled from the provider or once a pushed comment gets its id
    // back. docs/architecture/issue-sync.md S1.2, S4.
    external: v.optional(taskCommentExternalValidator),
    // A person's comment reached the session that owns the task while it was
    // working (tasks.ts deliverCommentToOwner): the thread says so under it.
    delivered_to_conversation_id: v.optional(v.id("conversations")),
    created_at: v.number(),
  })
    .index("by_task_id", ["task_id"])
    .index("by_task_created", ["task_id", "created_at"])
    .index("by_external", ["external.provider", "external.id"])
    // Staged: it fills without holding up a deploy. A later change takes the flag off, then code may read it.
    .index("by_external_task", { fields: ["external.provider", "external.id", "task_id"], staged: true }),

  // What happened to a session and who did it (lifecycleEvents.ts): one row
  // per CHANGE of a lifecycle fact, written by the mutation wrapper. `cause`
  // is the surface a mutation named (web:<action>, cli:<verb>, cron:<name>);
  // without one, `stack` keeps the top frames of the writer. Pruned after 60
  // days (lifecycleEvents.prune).
  conversation_events: defineTable({
    conversation_id: v.string(),
    ts: v.number(),
    kind: v.string(),
    changes: v.record(v.string(), v.array(v.union(v.string(), v.null()))),
    cause: v.optional(v.string()),
    stack: v.optional(v.string()),
  })
    .index("by_conversation_ts", ["conversation_id", "ts"])
    .index("by_ts", ["ts"]),

  task_history: defineTable({
    task_id: v.id("tasks"),
    user_id: v.optional(v.id("users")),
    actor_type: v.union(v.literal("user"), v.literal("agent"), v.literal("system")),
    action: v.string(),
    field: v.optional(v.string()),
    old_value: v.optional(v.string()),
    new_value: v.optional(v.string()),
    conversation_id: v.optional(v.id("conversations")),
    created_at: v.number(),
  })
    .index("by_task_id", ["task_id"])
    // A task's edits to one field, newest last: the priority pass reads its priority edits (lib/priorityTaskTier).
    .index("by_task_field", ["task_id", "field"]),

  // What a limit on a role's brief took out of sight, for opening it to put back (docLimits.ts): a row for its session
  // and one for its role's goal dates. No query sends these. While a session's row stands, the earlier words of its pin
  // are closed as they are read (lib/roleDocs.ts pinsAsRead); they stay stored as they were.
  limited_briefs: defineTable({
    doc_id: v.id("docs"),
    owner: v.id("users"),
    at: v.number(),
    conversation_id: v.optional(v.id("conversations")),
    // The pinned words, when they were not the brief's own line.
    thread_state: v.optional(v.string()),
    idle_summary: v.optional(v.string()),
    settle_ask: v.optional(settleAskValidator),
    message_count: v.optional(v.number()),
    role_id: v.optional(v.id("org_roles")),
    goal_first_seen: v.optional(v.record(v.string(), v.number())),
  })
    .index("by_doc", ["doc_id"])
    .index("by_conversation", ["conversation_id"]),

  docs: defineTable({
    user_id: v.id("users"),
    team_id: v.optional(v.id("teams")),
    // The id a client painted the doc under before the server made it (a board opened at once from a
    // placeholder): the synced row supersedes that placeholder through the docs altKey.
    client_key: v.optional(v.string()),
    // ACCESS axis — see tasks.workspace.
    workspace: v.optional(v.string()),
    readers: v.optional(v.array(v.id("users"))), // read grants beyond the workspace (a private huddle's board: callStage.grantRoomBoard)
    // Set while the owner limits the doc to themselves (docLimits.ts): the key and readers opening writes back.
    // For writers only (lib/docLimit.ts); access is `workspace`, which holds the owner's key meanwhile.
    owner_limit: v.optional(v.object({ workspace: v.string(), readers: v.optional(v.array(v.id("users"))), pages: v.optional(v.array(v.id("artifacts"))) })),
    title: v.string(),
    content: v.string(),
    // Derived from @codecast/shared/docs DOC_TYPES so the schema and every
    // client's type list cannot drift.
    doc_type: v.union(...DOC_TYPES.map((t) => v.literal(t))),

    // Hierarchy: parent doc for nesting (Notion-like pages-within-pages)
    parent_id: v.optional(v.id("docs")),
    sort_order: v.optional(v.number()),
    // Explicit doc-to-doc links (wiki-style [[links]])
    linked_doc_ids: v.optional(v.array(v.id("docs"))),

    project_id: v.optional(v.id("projects")),
    task_ids: v.optional(v.array(v.id("tasks"))),
    conversation_id: v.optional(v.id("conversations")),
    related_conversation_ids: v.optional(v.array(v.id("conversations"))),
    // related_conversation_ids[0], indexed (lib/accessKeys.ts firstLinkedConversationStamp).
    first_linked_conversation: v.optional(v.id("conversations")),

    source: v.union(
      v.literal("agent"),
      v.literal("human"),
      v.literal("plan_mode"),
      v.literal("file_sync"),
      v.literal("inline_extract"),
      v.literal("import")
    ),
    source_file: v.optional(v.string()),
    plan_id: v.optional(v.id("plans")),

    project_path: v.optional(v.string()),
    labels: v.optional(v.array(v.string())),
    pinned: v.optional(v.boolean()),

    // Visibility (inherited from source conversation for mined docs)
    is_private: v.optional(v.boolean()),
    team_visibility: v.optional(v.union(v.literal("summary"), v.literal("full"), v.literal("private"))),

    embedding: v.optional(v.array(v.float64())),

    cli_edited_at: v.optional(v.number()),
    // Who made the last whole-body write outside the editor (a CLI, API or
    // agent write), named when a write from an older read is refused
    // (docs.writeDocBody).
    content_writer: v.optional(v.object({ name: v.string(), session: v.optional(v.string()), at: v.number() })),

    // The Overflow: loose writing kept beside the doc rather than in it
    // (stashed cuts, notes, words to use later). Plain text, edited from the
    // doc page's side panel and `cast doc overflow`.
    overflow: v.optional(v.string()),

    // Public sharing
    share_token: v.optional(v.string()),

    // Unified comment/entry timeline (symmetric with plans and tasks)
    entries: v.optional(v.array(v.object({
      type: v.union(
        v.literal("progress"),
        v.literal("decision"),
        v.literal("discovery"),
        v.literal("reference"),
        v.literal("blocker"),
        v.literal("note"),
      ),
      timestamp: v.number(),
      session_id: v.optional(v.string()),
      content: v.string(),
      author: v.optional(v.string()),
      rationale: v.optional(v.string()),
      path_or_url: v.optional(v.string()),
    }))),

    created_at: v.number(),
    updated_at: v.number(),
    archived_at: v.optional(v.number()),
  })
    .index("by_user_id", ["user_id"])
    .index("by_user_updated", ["user_id", "updated_at"])
    // A doc-level write a client made under the placeholder id (a rename before the create answered).
    .index("by_client_key", ["client_key"])
    .index("by_parent_id", ["parent_id"])
    .index("by_project_id", ["project_id"])
    // A project's memory is its pinned docs (session-projects.md SP6).
    .index("by_project_pinned", ["project_id", "pinned"])
    // Sparse: docs attached to a plan, for the org scope feed (F2).
    .index("by_plan_id", ["plan_id"])
    .index("by_team_id", ["team_id"])
    .index("by_team_updated", ["team_id", "updated_at"])
    .index("by_workspace", ["workspace"]).index("by_workspace_updated", ["workspace", "updated_at"]).index("by_type_updated", ["doc_type", "updated_at"])
    .index("by_source_file", ["source_file"])
    .index("by_conversation_id", ["conversation_id"])
    .index("by_first_linked_conversation", ["first_linked_conversation"])
    .index("by_share_token", ["share_token"])
    .searchIndex("search_docs_v2", {
      searchField: "title",
      filterFields: ["user_id", "doc_type", "project_id"],
    }),

  // Published HTML artifacts (`cast publish` → codecast.sh/a/<slug>). The HTML
  // body lives in file storage, not the row; the unguessable slug is the only
  // access gate (same model as doc share links). See artifacts.ts.
  artifacts: defineTable({
    slug: v.string(),
    user_id: v.id("users"),
    title: v.string(),
    // Publish identity: re-publishing the same absolute path updates the same
    // artifact (stable URL). Absent for artifacts minted with --new.
    source_path: v.optional(v.string()),
    storage_id: v.id("_storage"),
    size: v.number(),
    version: v.number(),
    // sha-256 of the current content — republishing identical bytes is a no-op
    // instead of a junk history entry. Absent on rows from before history.
    content_hash: v.optional(v.string()),
    // "html" (default when absent) | "markdown" (source_storage_id holds the raw
    // md; storage_id holds the rendered reading-theme HTML) | "bundle" (assets in
    // artifact_assets, storage_id holds the entry HTML).
    kind: v.optional(v.string()),
    source_storage_id: v.optional(v.id("_storage")),
    // Provenance: the session that published this artifact.
    session_short_id: v.optional(v.string()),
    session_conversation_id: v.optional(v.id("conversations")),
    // Owner choice: keep the publishing session off the public page (bar chip
    // and ?meta=1). Absent = the session link is shown.
    hide_session: v.optional(v.boolean()),
    // Owner choice: no viewer discussion on this page. Absent = comments on.
    comments_disabled: v.optional(v.boolean()),
    // Secrets. owner_key grants in-page management (travels only in the URL
    // fragment, #o=). edit_key grants collaborative editing when edit_mode is
    // "link". Both are unguessable random strings, like the slug itself.
    owner_key: v.optional(v.string()),
    edit_key: v.optional(v.string()),
    // Who may publish new versions: absent/"owner" (api_token or owner_key),
    // "link" (edit_key holders too), "team" (owner's team members via web).
    edit_mode: v.optional(v.string()),
    // Access gates, all optional: password (sha256(password + ":" + slug)),
    // email capture wall, expiry.
    password_hash: v.optional(v.string()),
    email_gate: v.optional(v.boolean()),
    expires_at: v.optional(v.number()),
    // Team gate: the page belongs to a team whose policy marks its data as
    // regulated (regulated_data), so only that team's signed-in members may
    // open it. Set by the server whenever the page's workspace or publishing
    // device answers to such a team; never cleared while the team is regulated.
    team_gate: v.optional(v.id("teams")),
    // Card gate: the page was published with a decision card, so only its owner
    // and the team of one of these cards may open it (lib/cardPages). Empty
    // until the card is posted. Cleared when the owner opens the page on purpose.
    card_gate: v.optional(v.array(v.id("session_decisions"))),
    // Its owner opened it to anyone with the link on purpose: a decision that takes the page up leaves it open
    // (lib/cardPageClose). Set whenever the page is opened by choice, cleared when it is closed by choice.
    opened_on_purpose: v.optional(v.boolean()),
    thumb_storage_id: v.optional(v.id("_storage")),
    // Who created the CURRENT version when it came from a link/team editor
    // (absent for owner publishes). Carried into artifact_versions when the
    // next bump snapshots this version.
    last_edited_by: v.optional(v.string()),
    // Evidence (the-line.md L6): the task and station this page was produced
    // for. Set by cast publish --task/--plan, by a publish from a session
    // bound to a task, or by cast task handoff --page.
    task_id: v.optional(v.id("tasks")),
    plan_id: v.optional(v.id("plans")),
    change_id: v.optional(v.id("code_changes")),
    station: v.optional(v.string()),
    // The current version's installed-app manifest, parsed from the "app"
    // block of its declaration (docs/architecture/installed-apps.md). Absent:
    // the page declares none and installs with the defaults.
    app: v.optional(pageAppValidator),
    // A stored copy of the page's workspace (lib/pageWorkspace.ts), stamped on
    // every write that changes its links and when a linked session, task or
    // plan changes workspace. The gallery reads teammates' pages by it so
    // pages a viewer cannot see are never read; the live rule still decides.
    // Absent on rows from before the backfill (teamScopeSweep).
    workspace: v.optional(v.string()),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_slug", ["slug"])
    .index("by_user", ["user_id"])
    // The gallery reads each owner's newest pages first (artifacts.listForWeb).
    .index("by_user_updated", ["user_id", "updated_at"])
    .index("by_workspace_user_updated", ["workspace", "user_id", "updated_at"])
    .index("by_user_path", ["user_id", "source_path"])
    .index("by_task", ["task_id"])
    .index("by_plan", ["plan_id"])
    .index("by_change", ["change_id"])
    .index("by_session_conversation", ["session_conversation_id"]),

  // Superseded artifact versions: on republish the previous blob is snapshotted
  // here (instead of deleted) so past versions stay openable. Bounded — see
  // MAX_ARTIFACT_HISTORY in artifacts.ts. Invariant: every storage_id in the
  // artifact tables is referenced by exactly ONE row (rollback copies blobs).
  artifact_versions: defineTable({
    artifact_id: v.id("artifacts"),
    version: v.number(),
    title: v.string(),
    storage_id: v.id("_storage"),
    size: v.number(),
    published_at: v.number(),
    kind: v.optional(v.string()),
    source_storage_id: v.optional(v.id("_storage")),
    session_short_id: v.optional(v.string()),
    // Name of the link/team collaborator who published this version via the
    // in-browser editor; absent for owner publishes.
    edited_by: v.optional(v.string()),
    // This version's installed-app manifest, snapshotted from artifacts.app.
    app: v.optional(pageAppValidator),
  }).index("by_artifact", ["artifact_id", "version"]),

  // Files of a bundle artifact, one row per (version, path). Pruned with their
  // version. Paths are normalized relative ("img/chart.png", no leading slash).
  artifact_assets: defineTable({
    artifact_id: v.id("artifacts"),
    version: v.number(),
    path: v.string(),
    storage_id: v.id("_storage"),
    content_type: v.string(),
    size: v.number(),
  }).index("by_artifact_version", ["artifact_id", "version", "path"]),

  ...uploadTables,

  // Viewer comments. A batch_id groups the comments one viewer submitted
  // together (they arrive in the publishing session as ONE message).
  artifact_comments: defineTable({
    artifact_id: v.id("artifacts"),
    batch_id: v.string(),
    author_name: v.string(),
    author_email: v.optional(v.string()),
    // Verified identity: set when the comment arrived with a valid identity
    // token (artifact_identities), never from viewer-supplied text. The
    // avatar is snapshotted at comment time so the public ?meta=1 shape never
    // needs a user-table join.
    author_user_id: v.optional(v.id("users")),
    author_avatar: v.optional(v.string()),
    // Reply threading: top-level comments have no parent; replies point at a
    // top-level comment (one level deep, like the session comment threads).
    parent_comment_id: v.optional(v.id("artifact_comments")),
    text: v.string(),
    // Opaque anchor JSON from the viewer page (selector/snippet/position);
    // the server never interprets it.
    anchor: v.optional(v.string()),
    // Client-minted idempotency key: a retried submit with the same
    // (artifact, client_id) returns the existing row instead of a twin.
    client_id: v.optional(v.string()),
    version: v.number(),
    status: v.string(), // "open" | "resolved"
    // Sent into the publishing session (the page's agent), and when.
    delivered: v.boolean(),
    delivered_at: v.optional(v.number()),
    // The page's current version when it was delivered: the first version
    // above it answers the comment.
    delivered_version: v.optional(v.number()),
    // Who may steer the agent, stamped at write time: "owner" (owner_key or
    // the owning account) or "teammate" (a verified teammate who can see the
    // page). Absent = an anonymous or outside viewer, whose text never reaches
    // the session.
    author_role: v.optional(v.union(v.literal("owner"), v.literal("teammate"))),
    created_at: v.number(),
  })
    .index("by_artifact", ["artifact_id", "created_at"])
    // The gallery counts a page's open comments without reading the resolved ones.
    .index("by_artifact_status", ["artifact_id", "status"])
    .index("by_artifact_client_id", ["artifact_id", "client_id"]),

  // Live data on a published page (cast-data.json): one row per declared
  // query, run as the publisher inside one workspace, its last answer cached
  // here and refreshed on read once it is older than refresh_ms. A republish
  // replaces the page's whole set (pageData.ts, lib/pageReaders.ts).
  page_queries: defineTable({
    artifact_id: v.id("artifacts"),
    query_id: v.string(),
    position: v.number(),
    title: v.optional(v.string()),
    reader: v.string(),
    /** The validated args as JSON: product keys need not be Convex field names. */
    args_json: v.string(),
    query_text: v.string(),
    owner_user_id: v.id("users"),
    /** The access key every read runs inside (team:<id> | user:<id>). */
    workspace: v.string(),
    refresh_ms: v.number(),
    /** {columns, rows} as JSON, capped at PAGE_DATA_LIMITS.result_bytes. */
    result_json: v.optional(v.string()),
    truncated: v.optional(v.boolean()),
    refreshed_at: v.optional(v.number()),
    /** The last refresh attempt, kept so a failing query waits its interval too. */
    attempted_at: v.optional(v.number()),
    error: v.optional(v.string()),
    /** A refresh is running until then; viewers who arrive meanwhile start none. */
    lease_until: v.optional(v.number()),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_artifact", ["artifact_id", "query_id"])
    .index("by_workspace_reader", ["workspace", "reader"]), // the pages that show a sheet (docLimits.ts)

  // One row per answered decision: its question, answer, options and context in one searchable field, kept in step
  // with the decision by lib/decisionParkWake.ts. An index, never access: a hit is read back as its decision and
  // answers to userMayRead (decisionTeamList.searchAnswered).
  decision_search: defineTable({
    decision_id: v.id("session_decisions"),
    user_id: v.id("users"),
    team_id: v.optional(v.id("teams")),
    resolved_at: v.number(),
    text: v.string(),
  })
    .index("by_decision", ["decision_id"])
    .searchIndex("search_text", { searchField: "text", filterFields: ["team_id", "user_id"] }),

  // The server's own run of ct-119743's backfills, dry run only (decisionBackfillJob.ts): one row per run, with the step
  // it is on, where that step stopped, and the totals so far. Counts, no content.
  decision_backfill_runs: defineTable({
    name: v.string(),
    step: v.union(v.literal("team"), v.literal("search")),
    status: v.union(v.literal("running"), v.literal("done"), v.literal("failed")),
    cursor: v.optional(v.string()),
    // Tries at the page the cursor names: 0 once a page gets through; past MAX_ATTEMPTS the run stops as failed.
    attempts: v.optional(v.number()),
    team: v.record(v.string(), v.number()),
    search: v.record(v.string(), v.number()),
    started_at: v.number(),
    updated_at: v.number(),
    finished_at: v.optional(v.number()),
  }).index("by_name", ["name"]),

  // One small row per conversation for counting sessions over a window
  // (lib/sessionStarts.ts keeps it in step with every conversation write).
  // visible_team_id is the team that can see the session under the
  // visibility rule, absent when only its owner can: access, never routing.
  session_starts: defineTable({
    conversation_id: v.id("conversations"),
    user_id: v.id("users"),
    visible_team_id: v.optional(v.id("teams")),
    agent_type: v.string(),
    started_at: v.number(),
    subagent: v.boolean(),
    // What a list naming the session shows of it (notifications.list): fields
    // that change at a person's pace, so a reader of this row is not re-run by
    // every streamed message the way a reader of the conversation is (ct-92571).
    card: v.optional(v.object({
      title: v.optional(v.string()),
      project_path: v.optional(v.string()),
      character_avatar: v.optional(v.string()),
      character_name: v.optional(v.string()),
      drawn_icon: v.optional(roleIconValidator),
      org_role_id: v.optional(v.id("org_roles")),
      standing_role_id: v.optional(v.id("org_roles")),
    })),
    // Who may read the session, so a list that names it can ask without
    // reading the conversation. Absent on a row from before it existed.
    access: v.optional(v.object({
      user_id: v.id("users"),
      owner_user_id: v.optional(v.id("users")),
      team_id: v.optional(v.id("teams")),
      is_private: v.optional(v.boolean()),
      team_visibility: v.optional(v.string()),
      share_token: v.optional(v.string()),
      temporary_expired_at: v.optional(v.number()),
    })),
  })
    .index("by_conversation", ["conversation_id"])
    .index("by_visible_team_started", ["visible_team_id", "started_at"])
    .index("by_user_started", ["user_id", "started_at"]),

  // The query set each published version declared, so a rollback restores the
  // queries with the page. A version without a row (an in-browser edit, a page
  // from before live data) uses the latest set at or below it. `set_json` is
  // the validated {workspace, queries} exactly as the content hash saw it, or
  // "" for a version that declared none.
  page_query_sets: defineTable({
    artifact_id: v.id("artifacts"),
    version: v.number(),
    owner_user_id: v.id("users"),
    set_json: v.string(),
    created_at: v.number(),
  }).index("by_artifact_version", ["artifact_id", "version"]),

  // View counters, isolated from the artifacts row so beacon writes never churn
  // the row that queries/pages watch.
  artifact_stats: defineTable({
    artifact_id: v.id("artifacts"),
    view_count: v.number(),
    last_viewed_at: v.number(),
  }).index("by_artifact", ["artifact_id"]),

  // Signed-in commenter identity for the sandboxed artifact pages. The pages
  // are an opaque origin (CSP sandbox) and can never read codecast.sh auth, so
  // the web app mints an unguessable token per (user, artifact) that travels
  // back to the page in the #i= fragment — same transport as the owner key.
  // Holding the token lets its bearer comment AS that user on that one
  // artifact, nothing else; it grants no read access and no other writes.
  artifact_identities: defineTable({
    token: v.string(),
    user_id: v.id("users"),
    artifact_id: v.id("artifacts"),
    created_at: v.number(),
  })
    .index("by_token", ["token"])
    .index("by_user_artifact", ["user_id", "artifact_id"]),

  // Email-gate audit: who has seen a gated artifact, per email.
  artifact_viewers: defineTable({
    artifact_id: v.id("artifacts"),
    email: v.string(),
    first_seen: v.number(),
    last_seen: v.number(),
    view_count: v.number(),
  }).index("by_artifact_email", ["artifact_id", "email"]),

  // The reply Claude Code is writing right now, as its MessageDisplay hook
  // hands the daemon each finished line (convex/replyStreams.ts; the contract
  // is @codecast/shared/contracts/replyStream). One row per conversation,
  // reused, one writer, written only while someone has the conversation open.
  // Kept apart from `messages`: the web hides it once the real message lands.
  reply_streams: defineTable({
    conversation_id: v.id("conversations"),
    user_id: v.id("users"),
    message_id: v.string(),
    text: v.string(),
    seq: v.number(),
    started_at: v.number(),
    updated_at: v.number(),
    // Until when a page showing the conversation has asked for it
    // (replyStreamLease.watch); pushes are written only before then, and the
    // row is pruned an hour after.
    watch_until: v.optional(v.number()),
  }).index("by_conversation", ["conversation_id"]).index("by_watch_until", ["watch_until"]),

  // Live screen of one tmux pane on one machine — the transport that lets the
  // terminal split watch a pane the browser cannot reach on loopback (an agent
  // running on your Mac mini while you sit at a laptop). See
  // convex/terminalStream.ts for the lease protocol and why this is snapshots
  // rather than a byte stream.
  //
  // One row per (user, device, pane), reused forever: the daemon overwrites
  // `frame` in place while a viewer holds the lease, and nothing writes at all
  // once the lease lapses or the screen stops changing. A row is therefore hot
  // only while a human is looking at it, and has exactly one writer, so the
  // usual hot-document contention doesn't apply.
  terminal_frames: defineTable({
    user_id: v.id("users"),
    device_id: v.string(),
    // tmux target (a managed session name, e.g. "cc-abc123").
    target: v.string(),
    // Current screen as tmux printed it (`capture-pane -p -e`): text plus SGR
    // escapes, no scrollback. Absent until the first capture lands.
    frame: v.optional(v.string()),
    // Pane geometry, so the viewer can size its xterm to the real pane instead
    // of reflowing someone else's columns.
    cols: v.optional(v.number()),
    rows: v.optional(v.number()),
    // Where tmux has the cursor. capture-pane returns text only, so without
    // this the viewer's cursor parks at the end of the last line instead of in
    // the agent's input box.
    cursor_x: v.optional(v.number()),
    cursor_y: v.optional(v.number()),
    // Bumped on every pushed frame. The viewer repaints on change; an idle
    // pane pushes nothing, so this is also how "still connected" is told apart
    // from "nothing new" (that's `streamer_seen_at`).
    seq: v.number(),
    // Why the stream stopped producing (pane gone, tmux missing). Cleared by
    // the next good frame.
    error: v.optional(v.string()),
    // Viewer lease. The daemon keeps capturing while now < watch_until and
    // stops on its own the moment it lapses — a closed tab, a killed browser
    // and a lost network all converge on "stop" with no teardown message.
    watch_until: v.number(),
    // Last time the daemon pushed anything for this pane (frame or heartbeat).
    // The viewer shows "connecting" until this moves.
    streamer_seen_at: v.optional(v.number()),
    // Last time a stream_pane command was queued for the device. A viewer
    // renews its lease every few seconds; without this stamp a machine that is
    // asleep or offline would collect one command row per renewal forever.
    requested_at: v.optional(v.number()),
    // While this is in the future a viewer has the pane FOCUSED, so the daemon
    // polls fast enough that the first keystroke of a sentence isn't swallowed
    // by the idle heartbeat. Only pushed forward, never cleared on blur: two
    // tabs on one pane must not switch each other's keyboard off.
    interactive_until: v.optional(v.number()),
    // Keystrokes waiting to reach the pane, as lowercase hex. The viewer
    // appends; the next frame push carries them back and clears this in the
    // same transaction, which is what makes delivery exactly-once. Small and
    // short-lived by construction — the daemon drains it a few times a second
    // while typing, and sendPaneInput refuses to let it grow past a few KB.
    pending_input: v.optional(v.string()),
    updated_at: v.number(),
  }).index("by_user_device_target", ["user_id", "device_id", "target"]),

  // The clipboard offer for one relayed pane: the newest tmux paste buffer the
  // daemon saw appear while the viewer typed, redacted (paneStream.ts
  // clipboardWatch). Its own table, keyed like terminal_frames, so a frame
  // patch (several a second while typing) neither rewrites the text nor
  // re-runs the viewer's clipboard query. Read back only inside
  // PANE_CLIPBOARD_TTL_MS; pruneStaleFrames deletes what outlives it.
  terminal_clipboards: defineTable({
    user_id: v.id("users"),
    device_id: v.string(),
    target: v.string(),
    text: v.string(),
    at: v.number(),
  }).index("by_user_device_target", ["user_id", "device_id", "target"]),

  // Live picture of the browser tab one session drives on one machine: the
  // relay that lets a viewer on ANOTHER machine watch it (the loopback watch
  // socket only reaches the machine the viewer sits at). Same lease protocol
  // as terminal_frames; see convex/browserStream.ts.
  //
  // One row per (user, device, session key), reused: the daemon overwrites the
  // frame in place while a lease is live and writes nothing once it lapses.
  browser_frames: defineTable({
    user_id: v.id("users"),
    device_id: v.string(),
    // The session uuid when known, else its tmux session name.
    key: v.string(),
    // Newest JPEG the tab painted, base64, with its pixel size.
    frame: v.optional(v.string()),
    frame_w: v.optional(v.number()),
    frame_h: v.optional(v.number()),
    // Bumped on every stored frame; the viewer repaints on change.
    seq: v.number(),
    // The tab being streamed. Set when the daemon attaches (the socket's
    // `ready`) and kept current as the session moves between tabs.
    tab_id: v.optional(v.string()),
    tab_title: v.optional(v.string()),
    tab_url: v.optional(v.string()),
    // The daemon can dispatch the viewer's input into this tab.
    control: v.optional(v.boolean()),
    // The agent's recent actions (WatchAction frames, JSON array), newest
    // last, for the cursor overlay. The viewer applies those it has not seen.
    actions: v.optional(v.string()),
    // How the last stream ended (BrowserRelayEnd, JSON). Cleared when a new
    // stream is requested, so a viewer never reads a previous stream's end.
    end: v.optional(v.string()),
    watch_until: v.number(),
    // While in the future a viewer is driving: the daemon pushes fast so their
    // input is collected promptly.
    interactive_until: v.optional(v.number()),
    streamer_seen_at: v.optional(v.number()),
    requested_at: v.optional(v.number()),
    // Viewer input events (WatchInput, JSON array) waiting for the next push.
    pending_input: v.optional(v.string()),
    updated_at: v.number(),
  }).index("by_user_device_key", ["user_id", "device_id", "key"]),

  // The browser tabs each session has open right now, as its machine's daemon
  // sees them (convex/browserTabs.ts): `cast browser` tabs read from the
  // browser itself, Claude in Chrome tabs from the transcript. One row per
  // (user, device, session) that has a tab; the daemon's report is that
  // device's whole set, so a session that closed its last tab loses its row.
  session_browser_tabs: defineTable({
    user_id: v.id("users"),
    device_id: v.string(),
    session_id: v.string(),
    conversation_id: v.optional(v.id("conversations")),
    tabs: v.array(v.object({
      id: v.string(),
      title: v.string(),
      url: v.string(),
      // "chrome": a cast tab in the person's own Chrome; "agent": the agent
      // Chrome cast manages; "pane": the desktop app's pane; "claude": a
      // Claude in Chrome tab.
      where: v.string(),
    })),
    last_used_at: v.number(),
    // When the daemon last vouched for the row. A row whose daemon stopped
    // reporting reads as gone after BROWSER_TABS_STALE_MS.
    reported_at: v.number(),
  }).index("by_user", ["user_id"]).index("by_user_device", ["user_id", "device_id"]).index("by_conversation", ["conversation_id"]),

  // Remote mirror of a local markdown vault: one row per registered vault the
  // user turned mirroring on for (`cast vault mirror <dir> --on`). The daemon on
  // the owning device is the only writer; the browser reads. Mirroring is opt-in
  // and off by default, so a row existing here IS the user's consent. See
  // convex/vaultMirror.ts and shared/contracts/vaultMirror.ts.
  vault_mirrors: defineTable({
    user_id: v.id("users"),
    // Which machine's disk this mirror projects. A vault id is derived from the
    // absolute root path, so two machines with ~/notes produce the SAME vault_id
    // — the device is what tells the two mirrors apart.
    device_id: v.string(),
    vault_id: v.string(),
    name: v.string(),
    root: v.string(),
    note_count: v.number(),
    last_synced_at: v.number(),
    // Reserved for the later sharing tier (directory_team_mappings). Nothing
    // reads it yet: this phase is strictly owner-only.
    is_public: v.optional(v.boolean()),
  })
    .index("by_user", ["user_id"])
    .index("by_user_vault", ["user_id", "vault_id", "device_id"]),

  // One-shot tickets for a vault note body upload (vaultMirror.cliBodyUploadUrl).
  // The daemon POSTs the body to a URL carrying the token; the upload consumes
  // the ticket and records the blob in artifact_uploads under the ticket's
  // user, which is the proof cliUpsertNotes requires before a row may hold it.
  vault_upload_tickets: defineTable({
    token: v.string(),
    user_id: v.id("users"),
    expires_at: v.number(),
  })
    .index("by_token", ["token"])
    .index("by_expires_at", ["expires_at"]),

  // Note METADATA only. A body is never a field here: the docs table's 12-per-
  // page clamp exists because Convex materializes whole bodies into a 64MB
  // isolate heap before a handler can strip them, and a vault would hit that
  // harder. Bodies live in ctx.storage; body_storage_id points at one.
  vault_notes: defineTable({
    user_id: v.id("users"),
    device_id: v.string(),
    vault_id: v.string(),
    // Denormalized so a note row renders its vault's name without a join.
    vault_name: v.string(),
    // Vault-relative, "/"-separated.
    path: v.string(),
    title: v.string(),
    mtime: v.number(),
    size: v.number(),
    // 16-hex sha256 prefix — the same digest the loopback /vault/file route
    // serves as its ETag, so local and remote agree on file identity.
    content_hash: v.string(),
    tags: v.array(v.string()),
    // Wiki-link targets as written; the reader resolves them against its own
    // file list (it needs the whole vault to do that, and it has it).
    links: v.array(v.string()),
    heading_count: v.number(),
    is_dir: v.optional(v.boolean()),
    body_storage_id: v.optional(v.id("_storage")),
    // Stamp of the full scan that last touched this row. A `complete` push
    // sweeps rows carrying an older stamp — that is how deletions the daemon
    // never observed as events still reach the mirror.
    scan_id: v.optional(v.string()),
    updated_at: v.number(),
  })
    // A row's identity is (user, vault, DEVICE, path). The device belongs in the
    // key because a vault id is derived from the absolute root path, so two
    // machines that both keep ~/notes produce the same vault_id — without the
    // device in the key their daemons would overwrite each other's rows forever.
    .index("by_user_vault_device", ["user_id", "vault_id", "device_id", "path"])
    // Reader index: one vault across every device the user mirrors it from.
    .index("by_user_vault", ["user_id", "vault_id", "path"])
    .index("by_user", ["user_id"]),

  doc_snapshots: defineTable({
    id: v.string(),
    version: v.number(),
    // The full ProseMirror doc serialized as JSON. Stored gzip-compressed in
    // `content_gz` (text compresses ~5-10x) so large docs stay under Convex's
    // 1 MiB per-document limit. `content` is the legacy uncompressed form —
    // still read for rows written before compression; never written anymore.
    content: v.optional(v.string()),
    content_gz: v.optional(v.bytes()),
  }).index("id_version", ["id", "version"]),

  doc_deltas: defineTable({
    id: v.string(),
    version: v.number(),
    clientId: v.union(v.string(), v.number()),
    steps: v.array(v.string()),
    // The person whose editor sent the steps, named when an agent's write is
    // refused because of them.
    user_id: v.optional(v.id("users")),
  }).index("id_version", ["id", "version"]),

  doc_presence: defineTable({
    doc_id: v.string(),
    user_id: v.id("users"),
    user_name: v.string(),
    user_color: v.string(),
    cursor_pos: v.optional(v.number()),
    anchor_pos: v.optional(v.number()),
    // Live draft text for composer co-presence (doc_id "compose:<conversationId>").
    // Lets each side watch the words the other is forming without a full OT buffer.
    // Unused by the document editor, which only sends cursor/anchor positions.
    draft_text: v.optional(v.string()),
    // Composer co-presence in a session (doc_id "compose:<id>"), written only
    // while someone else is present. user_image: the face others draw.
    // can_send: whether this person may send into the session (server
    // computed); a draft from someone who may not reads as a suggestion.
    // anchor: where they are reading in the transcript (the same anchor follow
    // mode reports). claims: drafts of others this person sent as part of a
    // joint turn, so each named author's composer clears. anchor_at: when the
    // anchor last moved (the heartbeat refreshes updated_at, not this), so a
    // reader can tell a face that is reading from one left parked.
    user_image: v.optional(v.string()),
    can_send: v.optional(v.boolean()),
    anchor: v.optional(v.object({ message_id: v.string(), offset: v.number() })),
    anchor_at: v.optional(v.number()),
    claims: v.optional(v.array(v.object({ user_id: v.id("users"), text: v.string(), at: v.number(), how: v.optional(v.string()) }))),
    // compose: rows only. This person's box has joined the shared draft, focused
    // or not; cursor_pos is set only while it is focused.
    in_draft: v.optional(v.boolean()),
    updated_at: v.number(),
  })
    .index("by_doc", ["doc_id"])
    .index("by_user_doc", ["user_id", "doc_id"]),

  // Media can connect before joinRoom, and stay connected past a seat lease.
  // This is a revocation index only. It never grants entry or counts as presence.
  call_media_grants: defineTable({
    user_id: v.id("users"),
    room_key: v.string(),
    team_id: v.id("teams"),
  }).index("by_user_room", ["user_id", "room_key"])
    .index("by_team", ["team_id"]),

  // Huddle roster: one row per (room, member), each member writing ONLY their
  // own row — never a shared room document, so a full room has no hot-document
  // writer pileup. A room is a KEY, not an entity: "dm:<id>:<id>[:<id>…]" (a
  // sorted set of people — a chat DM or group thread huddles in the room of
  // its members), "channel:<chat_channel id>", "session:<conversation id>". It exists
  // while occupied and vanishes when the last row goes stale. Lifetime is a
  // lease (terminal-streaming philosophy): the client heartbeats last_seen
  // in-call, readers filter rows older than CALL_MEMBER_STALE_MS, so a crashed
  // client, killed tab and lost network all converge on "left" with no
  // teardown message. Media itself never touches Convex — this table is the
  // control-plane roster (who is in the room, muted/camera/sharing flags for
  // occupancy chips); audio/video flows through LiveKit.
  call_members: defineTable({
    room_key: v.string(),
    team_id: v.id("teams"),
    user_id: v.id("users"),
    // Denormalized for cheap occupancy-chip paint (no user join per row).
    user_name: v.string(),
    user_image: v.optional(v.string()),
    joined_at: v.number(),
    last_seen: v.number(),
    muted: v.boolean(),
    camera: v.boolean(),
    sharing: v.boolean(),
    // THIS PERSON STEPPED INTO A WALKIE BURST ON PURPOSE, and when.
    //
    // A burst puts everyone who hears it in the room, so being seated says
    // nothing about whether a conversation started. The mic used to answer
    // that — an open mic meant somebody had joined — and it stopped being an
    // answer when auto-listen went hot: every listener's mic is open now, so
    // every listener would read as a conversation.
    //
    // So the intent is stamped rather than inferred. The client sets it only
    // for the deliberate "Join live" gesture, and both sides read it off the
    // roster they already subscribe to: another person's stamp on my walkie
    // room is what turns the strip into the call dock, on their screen and on
    // mine. Absent on every ordinary join, which is why it is optional.
    walkie_joined_at: v.optional(v.number()),
    // NOBODY IS HERE. This row is a media connection held open ahead of a
    // burst, so the first word is audible instead of recorded: opening a DM or
    // resting on a face connects to the SFU early, publishes nothing, and
    // waits. The person has not walked in, cannot hear anyone and cannot be
    // heard.
    //
    // So a prewarm row is not a member, and `liveMembers` drops it — that one
    // helper is what every reader of this table already asks, which is why the
    // rule lives there rather than in each of them. Occupancy chips, "X hears
    // you", the live-rooms list, invite grants and the room's own lease all
    // inherit it. A real join clears the flag on the same row and the seat
    // becomes ordinary.
    prewarm: v.optional(v.boolean()),
    // Languages this seat's device is set to (ISO-639-1). The huddle's
    // transcriber unions every live seat so a Japanese speaker in a room the
    // English client is scribing is still heard in Japanese. Optional: older
    // clients never send it, and it never leaves this table into occupancy.
    languages: v.optional(v.array(v.string())),
  })
    .index("by_room", ["room_key"])
    .index("by_user", ["user_id"])
    .index("by_user_room", ["user_id", "room_key"])
    // Every live huddle in one of my teams (calls.getLiveRooms). A team-wide
    // subscription, so that query bucket-rounds every timestamp it returns and
    // sorts its rooms — a heartbeat writing last_seen must not re-push the
    // whole list to everyone on the team.
    .index("by_team", ["team_id"]),

  ...callRoomTables,

  // A huddle transcription session ("scribe"). One row per recording run,
  // owned by whoever toggled Transcribe on — that client holds every audio
  // track (its own mic + each subscribed remote track), transcribes each
  // track separately, and writes attributed segments below. Attribution is
  // therefore STRUCTURAL: one LiveKit track = one participant, no diarization.
  // Routes say where the words go: an agent session (delivered like `cast
  // send`, so the agent replies in its own thread), a doc (appended), or a
  // linked Slack channel. mode "live" ships accumulated segments every time
  // the room goes quiet (server VAD gap) — which is exactly the beat where an
  // agent should speak up; "after" ships one transcript at stop.
  transcripts: defineTable({
    room_key: v.string(),
    team_id: v.id("teams"),
    started_by: v.id("users"),
    status: v.union(v.literal("live"), v.literal("ended")),
    started_at: v.number(),
    ended_at: v.optional(v.number()),
    title: v.optional(v.string()),
    // The call's board: a board doc made when the first agent joined (or a
    // person pressed Board on the stage), pinned on the stage and kept up by
    // the agents in the room (callStage.ensureCallBoard). Outlives the pins.
    board_doc_id: v.optional(v.id("docs")),
    // A transcript IS the durable call object (the calls page, cast calls).
    // Who spoke — accumulated from segment speaker ids as they append, so it
    // reflects actual voices, not seat leases.
    participants: v.optional(
      v.array(v.object({ id: v.string(), name: v.string() })),
    ),
    // Generated when the transcript ends (internal.transcripts.generateSummary):
    // a few sentences of what happened, plus extracted action items.
    summary: v.optional(v.string()),
    action_items: v.optional(v.array(v.string())),
    summary_status: v.optional(
      v.union(
        v.literal("pending"),
        v.literal("done"),
        v.literal("failed"),
        // Too little was said to summarize.
        v.literal("skipped"),
      ),
    ),
    // The rolling recap while the call is live (transcripts.flush claims a
    // run, generateSummary { rolling: true } writes it): when the last run
    // was claimed and the segment seq it covered. The throttle reads both;
    // summary_status stays untouched until the call ends.
    summary_at: v.optional(v.number()),
    summary_seq: v.optional(v.number()),
    notes: v.optional(callNotesValidator), // the full notes under the summary: callNotesRun
    notes_status: v.optional(v.union(v.literal("pending"), v.literal("done"), v.literal("failed"), v.literal("skipped"))),
    routes: v.array(
      v.object({
        kind: v.union(v.literal("session"), v.literal("doc"), v.literal("slack")),
        // session: conversation short id or id (sendSessionMessage resolves);
        // doc: docs._id; slack: channel id of a linked channel.
        target: v.string(),
        mode: v.union(v.literal("live"), v.literal("after")),
        // Watermark: segments with seq <= this have been delivered.
        sent_seq: v.number(),
        // Who pointed this route at the call. Delivery acts as this user (a
        // participant feeding an agent speaks as themselves); absent on routes
        // the scribe configured before this field existed → started_by.
        added_by: v.optional(v.id("users")),
        // Session routes: false when the person who added the agent left its
        // video avatar out (callFace.ts). Absent: the team's default, a face.
        face: v.optional(v.boolean()),
        // A hold the fed agent asked for (`cast call hold`): live delivery to
        // this session waits until then, except for words that name it. The
        // hold's expiry schedules the catch up delivery.
        hold_until: v.optional(v.number()),
        // Session routes: chunks delivered since the last one that carried
        // the full huddle framing (needsFullBrief). Absent → none yet.
        briefed_chunks: v.optional(v.number()),
        // Session routes: when the last context lane chunk went out; the next
        // waits CONTEXT_MIN_GAP_MS unless a line names the agent.
        context_at: v.optional(v.number()),
        // Session routes: screen events (call_share_frames) at or before this
        // have been delivered. Set by the share feed when it first has
        // something for this agent (callShareFeed); absent, none are owed.
        frames_at: v.optional(v.number()),
        // Session routes: "scribe" marks the call's Scribe, the silent agent
        // keeping its board (transcriptsScribe.inviteScribe). At most one per call.
        role: v.optional(v.literal("scribe")),
      }),
    ),
    // A claim on the call's one Scribe slot while its inviter starts the
    // agent (transcriptsScribe.inviteScribe). Cleared when the agent's route lands
    // (addRoute with role "scribe") or Scribe is removed; a claim older than
    // SCRIBE_CLAIM_TTL_MS no longer holds the slot, judged when read.
    // `removed`: somebody showed Scribe out (removeScribe) at `at`, by `by`;
    // an automatic invite is refused until a person invites Scribe again.
    scribe_claim: v.optional(v.object({ by: v.id("users"), at: v.number(), removed: v.optional(v.literal(true)) })),
    // Monotonic per-transcript segment counter (writer-owned; the scribe is
    // the only appender, so no contention).
    last_seq: v.number(),
    // A RECORDING'S LEASE. A huddle's transcript is kept alive by the room's
    // seat leases (call_members), and the orphan sweep ends it when they go
    // stale. A recording has no room and therefore no seats, so it carries the
    // lease itself: the engine beats this field while it records, and a
    // transcript whose beat went stale is a browser tab that died mid-sentence.
    // Same window, same reason, one less table.
    last_beat: v.optional(v.number()),
    // A HUDDLE'S GRACE. A transcript is the record of one huddle: it lives
    // from the first seat to the room standing empty, and transcription
    // switched off and on inside that span is a gap in it, never a new call.
    // When the last person leaves this stamps the moment the room emptied;
    // somebody back within HUDDLE_GRACE_MS clears it and the same record goes
    // on, and otherwise the record ends at this moment (endIdleTranscript).
    idle_since: v.optional(v.number()),
    // The room's own session route is owed, not yet given. A press of Record
    // in a session huddle with transcription off begins the record without
    // it, because that route makes the session's agent a participant and
    // recording a room must never invite anyone into it. Transcription coming
    // back on pays it (transcripts.ensureOwnRoute) and clears this. A mark
    // rather than a check of the routes, so a route somebody removed on
    // purpose is never put back.
    own_route_owed: v.optional(v.boolean()),
    ...recordingFileFields,
    // A SCREEN RECORDING: a video somebody recorded on their own screen while
    // talking and sent to a session (screenRecordings.ts). The file is its
    // call_recordings row (kind "screen") once uploaded; until then this
    // holds the object key the client is uploading to. `no_audio` marks a
    // video with no sound track (the microphone was off), so the surfaces
    // can say that instead of "no words".
    // `conversation_id` is the session it was sent to: who can read that
    // session can read the recording (canReadRoomlessCall), and it stays out
    // of everyone's call history, triggers and pushes (a message in a
    // session, not a call anybody held).
    screen_recording: v.optional(v.object({
      conversation_id: v.optional(v.id("conversations")),
      r2_key: v.string(),
      requested_at: v.number(),
      mime: v.string(),
      width: v.optional(v.number()),
      height: v.optional(v.number()),
      no_audio: v.optional(v.boolean()),
      // When its one transcription was scheduled (screenRecordings.startProcessing).
      processing_at: v.optional(v.number()),
      // When a message carrying its tag was queued into its session: the
      // unsent sweep keeps it from then on.
      sent_at: v.optional(v.number()),
    })),
    // Reading the words back OUT of that audio, for a recorder that had no
    // recognizer of its own. A phone cannot stream microphone audio to the live
    // recognizer — React Native has no AudioContext — so its recording arrives
    // as a finished file with an empty transcript, and the server transcribes
    // it once the upload lands. Absent on every transcript that got its words
    // live, which is most huddles and every desktop recording that worked.
    transcribe_status: v.optional(
      v.union(
        v.literal("pending"),
        v.literal("done"),
        // The audio is there and playable; the words could not be read out of
        // it. Said plainly in the UI rather than left spinning.
        v.literal("failed"),
      ),
    ),
    // Why it failed, in a sentence, for a huddle read from its video.
    transcribe_error: v.optional(v.string()),
    // That reading while it runs (recordedWords.ts): which step it is on, how
    // often this one failed, the last line it wrote, and its place, as the
    // press time of the last video read through and a frame of the next.
    recorded_words: v.optional(v.object({
      turn: v.number(),
      tries: v.number(),
      seq: v.number(),
      frame: v.number(),
      read_through: v.optional(v.number()),
    })),
    // A recording (`rec:` room key) or a meeting bot's call (`meet:`) its
    // creator shared into a team. Absent, a recording's birth state: its
    // creator reads it, and so do the teammates it identifies (recorded_people).
    // False: the creator chose "Only you", so identifying adds nobody. team_id
    // never grants a read (canReadCall does). Meaningless on huddles, which have the room's own rules.
    rec_shared: v.optional(v.boolean()),
    // A huddle started private (call_room_state.private). Its record belongs
    // to the people who were in it: whoever spoke, was filmed or started it,
    // and for a people room the people its key names. Room membership that
    // reaches further (a team-visible session, a channel) grants nothing here.
    private: v.optional(v.boolean()),
    // Public sharing: "anyone with the link" (publicShare.ts). A grant to
    // read this one call's record, never to join its room.
    share_token: v.optional(v.string()),
    // The share link whose holders may also watch the call's video: the
    // share_token at the moment somebody chose to include it
    // (callRecordings.setCallShareVideo). A link made for the transcript
    // never shows faces and screens by itself, and a link turned off and on
    // again is a new token, so it never inherits the choice.
    share_video_token: v.optional(v.string()),
    // The moment the video was chosen for that link: room videos pressed for
    // up to then are on it, and a run recorded later waits for a fresh choice
    // (lib/callRecordingRuns.sharedVideoRuns). Absent on links shared before
    // the cutoff existed, which show every finished room video.
    share_video_through: v.optional(v.number()),
    // Everyone a recording of this huddle showed: seated when a run started,
    // or seated while one ran (lib/callRecordingRuns.noteRecordedPeople).
    // canReadCall admits them like speakers, so a person who was filmed but
    // never spoke (or pressed Record with transcription off) can watch it.
    recorded_people: v.optional(v.array(v.id("users"))),
    // How many of this call's recording files are not failed
    // (lib/callRecordingRuns.syncCallVideo): the call's own video fact,
    // apart from recorded_people, which is who may watch and outlives the
    // video. callFilmed reads it. Absent means none.
    video_runs: v.optional(v.number()),
    // A live record a Record press made (callRecordings.startRecording) that
    // no client has scribed yet: started_by is the presser and owns it, but
    // transcripts.start hands the scribe seat to the first client that asks
    // and clears this. getLive reports no scribe while it is set.
    scribe_open: v.optional(v.boolean()),
    scribe_beat_at: v.optional(v.number()), // the scribe's last beat: lib/scribeLease
    // "cl-N" from counters.nextShortId: the handle a call is quoted by in
    // prose (`cl-42`, `cl-42:15-25` for turns 15 to 25), like ct-/pl-.
    // Optional only for rows older than the backfill.
    short_id: v.optional(v.string()),
    // Who each voice cluster of a diarized voice note is, one entry per
    // `spk:<n>` its lines carry (docs/architecture/speaker-attribution.md):
    // a teammate, a typed name, or unknown; suggested by a voice match or said
    // by a person. The one home of a speaker's identity: lines keep their key
    // and every surface names them through resolveLineSpeaker. Absent on
    // huddles (structural attribution) and on recordings not yet diarized.
    speakers: v.optional(v.array(callSpeakerValidator)),
  })
    .index("by_short_id", ["short_id"])
    .index("by_share_token", ["share_token"])
    .index("by_room", ["room_key"])
    .index("by_status", ["status"])
    // The calls page / cast calls: a team's call history, newest first.
    .index("by_team_started", ["team_id", "started_at"])
    // The same page's personal shelf: everything I started, newest first —
    // how a recording is found regardless of which team it was filed under.
    .index("by_creator_started", ["started_by", "started_at"]),

  transcript_segments: defineTable({
    transcript_id: v.id("transcripts"),
    seq: v.number(),
    speaker_id: v.string(),
    speaker_name: v.string(),
    text: v.string(),
    // Milliseconds since transcript start (scribe's clock, one clock for all
    // tracks, so cross-speaker ordering is honest).
    t0: v.number(),
    t1: v.number(),
  })
    .index("by_transcript_seq", ["transcript_id", "seq"])
    // Search over what was said, one call at a time (transcripts.webSearchCalls
    // filters by the calls the viewer may read, so access never rides on it).
    .searchIndex("search_text", { searchField: "text", filterFields: ["transcript_id"] }),

  // A person's voice, one row per sample, for recognizing them in voice notes
  // (docs/architecture/speaker-attribution.md, voiceprints.ts). Stored only
  // for a person who turned recognition on (users.voice_id_enabled); turning
  // it off deletes every row. Readable by its owner alone, and then only the
  // count and dates (voiceprints.myVoiceprint): the samples themselves are
  // read server-side, as match candidates, and never sent to any client.
  // `engine` names the speaker engine whose embedding space `vector` (or the
  // engine-side handle `ref`) belongs to, so a later engine never compares
  // against another's samples.
  voiceprints: defineTable({
    user_id: v.id("users"),
    engine: v.string(),
    vector: v.optional(v.array(v.float64())),
    ref: v.optional(v.string()),
    seconds: v.number(),
    source: v.object({
      transcript_id: v.id("transcripts"),
      key: v.string(),
      kind: v.union(v.literal("assigned"), v.literal("self")),
    }),
    created_at: v.number(),
  })
    .index("by_user", ["user_id"])
    .index("by_user_engine", ["user_id", "engine"]),

  ...callTables,

  // A repository's own flows (`.codecast/flows`), as the viewer's checkouts of
  // it report them (repoFlows.ts, shared/contracts/repoFlows.ts): the flows
  // `cast flow run` takes there ahead of the shipped and published ones. One
  // row per person and checkout (`root`, its git top level): a repository's
  // worktrees hold different flows. The owner alone reads it. `flows` holds
  // each graph parsed, its nodes the parser's FlowNodeIn, which grows with
  // the parser, so they are not pinned field by field here.
  checkout_flows: defineTable({
    user_id: v.id("users"),
    root: v.string(),
    repository: v.string(),
    hash: v.string(),
    flows: v.array(v.object({
      slug: v.string(),
      name: v.string(),
      kind: v.union(v.literal("line"), v.literal("segment")),
      label: v.string(),
      description: v.union(v.string(), v.null()),
      takes: v.array(v.string()),
      nodes: v.array(v.any()),
      edges: v.array(v.object({ from: v.string(), to: v.string(), label: v.optional(v.string()), condition: v.optional(v.string()) })),
      decided_from: v.optional(v.string()),
      facts: v.optional(v.record(v.string(), v.string())),
    })),
    updated_at: v.number(),
  })
    .index("by_user_root", ["user_id", "root"])
    // A session in a checkout that never reported reads its repository's newest report.
    .index("by_user_repository_updated", ["user_id", "repository", "updated_at"]),

  // The own flows a repository's default branch holds (repoFlows.ts reportDefaultBranch), one row per workspace key
  // that may read them and repository: the team's when the reporter's folder rule shares the checkout, else the
  // person's own. `root` is the checkout that read it: the person's folder rules are asked about it again on every
  // read, so a repository they stop sharing leaves the team at once. `committed_at` is the commit's time and
  // `position` how many commits lead to it: the newest stands. `flows` is shaped as checkout_flows', checked by the mutation's validator.
  repository_flows: defineTable({
    user_id: v.id("users"),
    workspace: v.string(),
    root: v.string(),
    repository: v.string(),
    hash: v.string(),
    flows: v.array(v.any()),
    committed_at: v.number(),
    position: v.number(),
    updated_at: v.number(),
  })
    .index("by_user", ["user_id", "repository"])
    .index("by_workspace_repository", ["workspace", "repository"]),

  workflows: defineTable({
    user_id: v.id("users"),
    team_id: v.optional(v.id("teams")),
    name: v.string(),
    slug: v.string(),
    // What a person reads as the flow's name (the graph's `label`), when it
    // has one. `name` and `slug` stay its key: run creation finds a workflow
    // by name and a line run by its slug, and each run's worktree is named
    // after the graph's name.
    label: v.optional(v.string()),
    goal: v.optional(v.string()),
    source: v.optional(v.string()),
    nodes: v.array(workflowNodeValidator),
    edges: v.array(workflowEdgeValidator),
    model_stylesheet: v.optional(v.string()),
    is_private: v.optional(v.boolean()),
    // ACCESS (computeWorkspaceKey through createDataContext): `team:<id>` for
    // a flow published to the team's pool (flows.md FL2), else `user:<owner>`.
    // team_id is routing only.
    workspace: v.optional(v.string()),
    // Where the graph lives (line-workspace.md LW4): the machine that pushed
    // it from a file, the checkout, the .cast and each station's file
    // (repo-relative), and the hash of the graph as pushed. The app edits and
    // tries a step through that machine; a graph pushed from no file has none.
    origin: v.optional(v.object({
      device_id: v.string(),
      root: v.string(),
      file: v.string(),
      files: v.array(v.object({ node: v.string(), prompt: v.optional(v.string()), script: v.optional(v.string()) })),
      graph_hash: v.string(),
      nodes: v.array(v.object({ id: v.string(), h: v.string() })),
    })),
    // The repository a library flow belongs to (`github.com/owner/name`, shared flowRepositoryOf), as its save's checkout
    // named it: its runs start only on machines offering that checkout, whatever folder their role sits in
    // (lib/flowRoute.flowRepository). Beside `origin`, which a save rewrites whole: a save that names no repository
    // leaves this one. Unset: its runs go where their role's session sits.
    repository: v.optional(v.string()),
    // A line version's scenario (the graph's `serves`): the finding sources
    // whose problems it runs. workflows.lineRouteFor picks by them when a
    // line run starts on a problem; written only by a push from a file.
    serves: v.optional(v.array(v.string())),
    // The library flow this one is a variant of, by slug, when it was saved
    // from a session (flowLibrary.save): its graph is whole, so its base is
    // named here rather than by `extends` (shared flowPool.flowBase reads both).
    variant_of: v.optional(v.string()),
    // Where its runs read the graph (ct-70169): "library" = this row, the
    // current version, on every machine; "repo" = the checkout's file (pinned).
    // Unset: the resolution from before the library (daemonGraph.ts).
    runs_from: v.optional(v.union(v.literal("library"), v.literal("repo"))),
    // The version the row stands at now (ct-98653): the one its last push or save left, which a run started with no
    // version named pins. A place that pushes a graph again keeps its old version, so the newest version by time can
    // be another checkout's.
    version_id: v.optional(v.id("workflow_versions")),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_user_id", ["user_id"])
    .index("by_team_id", ["team_id"])
    .index("by_workspace", ["workspace"])
    // A workspace's flows of one slug: the team's library flow a teammate's run reads (flowVersions.teamLibraryFlowFor).
    .index("by_workspace_slug", ["workspace", "slug"])
    .index("by_user_slug", ["user_id", "slug"]),

  // Every version of a pushed graph (line-workspace.md LW4: every save is a
  // version of the step): one row per new graph_hash, or per new place that
  // pushed it, with each station's hash and the stations that moved, so a
  // step's history reads its saves whether or not a run has read them yet.
  workflow_versions: defineTable({
    workflow_id: v.id("workflows"),
    graph_hash: v.string(),
    nodes: v.array(v.object({ id: v.string(), h: v.string() })),
    // Stations whose hash differs from the version before (all of them on the first).
    changed: v.array(v.string()),
    by: v.id("users"),
    at: v.number(),
    // The version itself (ct-70169): a run in the library runs it, and a restore writes it back.
    snapshot: v.optional(workflowSnapshotValidator),
    // A flow outside the library keeps its graph apart (ct-98653), so a list of versions never loads it: a run
    // reads the version it started on (workflow_runs.graph_version_id, convex lib/runGraph.ts).
    graph_id: v.optional(v.id("workflow_version_graphs")),
    // The checkout on a machine the push read its file from; absent for a push from no file.
    pushed_from: v.optional(v.object({ device_id: v.string(), root: v.string() })),
    // The versions a run pinned to this one resumes with (lib/runGraph.ts): "place:<device>:<root>" for a push from
    // a file, "library" for a library flow. Only a later version of its line supersedes a pinned run. A push from no
    // file has none: its run resumes with its own pinned graph. Unset too on versions from before ct-98653.
    line: v.optional(v.string()),
    // Its number in the row's history (`v<seq>`), from ct-98653 on.
    seq: v.optional(v.number()),
    // A library version's segments (`flow="<slug>"`) the workspace keeps in its library, each at the version that was
    // current when this one was saved (flowVersions.ts segmentPins): a run on it records them and its runner reads
    // each segment from there, never a host's index or checkout. Unset on versions saved before, and on a flow none of
    // whose segments the library holds: those resolve their segments on the host, as before.
    segments: v.optional(v.array(v.object({ slug: v.string(), workflow_id: v.id("workflows"), version_id: v.id("workflow_versions") }))),
  })
    .index("by_workflow_at", ["workflow_id", "at"])
    .index("by_workflow_line", ["workflow_id", "line", "at"]),

  // A pushed graph's content, once per row per content (`key`, a hash of the
  // whole snapshot): the versions that pushed the same graph share it.
  workflow_version_graphs: defineTable({
    workflow_id: v.id("workflows"),
    key: v.string(),
    snapshot: workflowSnapshotValidator,
  })
    .index("by_workflow_key", ["workflow_id", "key"]),

  // A person's verdict on one decision a line step made (line-workspace.md
  // LW4): the step at `node_id` in run `run_id` decided right or wrong, with
  // a note. A step's labels are its test set. One row per person per
  // decision (`key` = run:node:user); access is the run's workspace key, so
  // whoever reads the run reads its labels.
  line_labels: defineTable({
    key: v.string(),
    workspace: v.string(),
    team_id: v.optional(v.id("teams")),
    project_id: v.optional(v.id("projects")),
    // The decision's subject: a run's step, or a judge's finding (judgeReview.labelFinding).
    run_id: v.optional(v.id("workflow_runs")),
    signal_id: v.optional(v.id("signals")),
    node_id: v.string(),
    verdict: v.union(v.literal("right"), v.literal("wrong")),
    note: v.optional(v.string()),
    by: v.id("users"),
    at: v.number(),
  })
    .index("by_key", ["key"])
    .index("by_workspace_at", ["workspace", "at"]),

  // A person's conversation with a project's line (line-workspace.md LW4,
  // convex/lineChat.ts): what they said, each ask naming the session it went
  // to; the replies are read back from those sessions' transcripts. One row
  // per person per project, readable by that person only. line_conversation_id
  // is the session spawned to answer when the project had no lead to ask.
  line_chats: defineTable({
    project_id: v.id("projects"),
    user_id: v.id("users"),
    line_conversation_id: v.optional(v.id("conversations")),
    asks: v.array(v.object({
      client_id: v.string(),
      text: v.string(),
      at: v.number(),
      user_id: v.id("users"),
      conversation_id: v.id("conversations"),
      graph: v.optional(v.string()),
    })),
    created_at: v.number(),
    updated_at: v.number(),
  }).index("by_project_user", ["project_id", "user_id"]),

  // One case of a Try (line-workspace.md LW4): a step's edited prompt run on
  // a past case through the dry-run harness with writes refused, on the
  // machine that pushed the graph. `old` is what the step decided when the
  // case ran, `new` what it decided with the edit; nothing ships from a try.
  // Access is the case's run's workspace key, like its labels.
  line_tries: defineTable({
    key: v.string(), // `${try_id}:${run_id}`
    try_id: v.string(),
    workspace: v.string(),
    team_id: v.optional(v.id("teams")),
    project_id: v.optional(v.id("projects")),
    workflow_id: v.id("workflows"),
    node_id: v.string(),
    run_id: v.id("workflow_runs"),
    case_id: v.optional(v.id("tasks")),
    by: v.id("users"),
    at: v.number(),
    updated_at: v.number(),
    status: v.union(v.literal("queued"), v.literal("running"), v.literal("done"), v.literal("not_tryable"), v.literal("failed")),
    reason: v.optional(v.string()),
    // The template the case ran with differed from the one the edit starts from.
    older_text: v.optional(v.boolean()),
    model: v.string(),
    // The step's hash the edit starts from, and a hash of the edited text.
    base_hash: v.optional(v.string()),
    text_hash: v.string(),
    via: v.optional(v.union(v.literal("patch"), v.literal("checkpoint"))),
    old: v.object({ outcome: v.optional(v.string()), words: v.optional(v.string()), result: v.optional(v.any()) }),
    new: v.optional(v.object({ status: v.optional(v.string()), words: v.optional(v.string()), result: v.optional(v.any()) })),
    reply: v.optional(v.string()),
    cost_usd: v.optional(v.number()),
    turns: v.optional(v.number()),
    refused: v.optional(v.array(v.string())),
    took_ms: v.optional(v.number()),
    device_id: v.string(),
    // The daemon command that carries the try: a machine that never picks it up lets it expire.
    command_id: v.optional(v.id("daemon_commands")),
  })
    .index("by_try", ["try_id"])
    .index("by_project_at", ["project_id", "at"]),

  // One Ship control (docs/architecture/ship.md): every press of Ship, from
  // a task, a session, a pull request, a change card or `cast ship run`. The
  // plan is what the popover said at the press; the ship session (or the line
  // run whose card it answered) carries the progress.
  ship_runs: defineTable({
    target_key: v.string(),
    target_kind: v.union(v.literal("task"), v.literal("conversation"), v.literal("pull_request")),
    user_id: v.id("users"),
    plan: v.any(),
    conversation_id: v.optional(v.id("conversations")),
    decision_id: v.optional(v.id("session_decisions")),
    workflow_run_id: v.optional(v.id("workflow_runs")),
    // The web's optimistic press: the row the server writes supersedes it.
    client_key: v.optional(v.string()),
    created_at: v.number(),
  })
    .index("by_target", ["target_key", "created_at"])
    .index("by_conversation", ["conversation_id"]),

  // What one trial run cost: its station sessions priced from their token
  // totals, the one home of that fact (lineTrial.priceRunsTick writes it,
  // trialSpend sums it). Its own small table so a trial's spend reads ~200
  // bytes a run, never the runs or their sessions. Opened when the run is
  // created (lib/trialRunPrices.ts), so the row count is the trial's run
  // count. `settled`: the run ended long enough ago that its sessions are
  // done, so it is not priced again until the run moves.
  // sessions/usd/tokens/unpriced_tokens cover every session (usd at API list
  // price); `key` is the part on a metered provider key, which bills money.
  // The rest ran on subscription accounts (`providers`): quota, not a bill.
  // `device`: the machine the run ran on, whose accounts the quota reads.
  trial_run_prices: defineTable({
    project_id: v.id("projects"),
    run_id: v.id("workflow_runs"),
    run_created_at: v.number(),
    sessions: v.number(),
    usd: v.number(),
    tokens: v.number(),
    unpriced_tokens: v.number(),
    key: v.optional(v.object({ sessions: v.number(), tokens: v.number(), usd: v.number() })),
    providers: v.optional(v.array(v.string())),
    device: v.optional(v.string()),
    at: v.number(),
    settled: v.boolean(),
  })
    .index("by_project_created", ["project_id", "run_created_at"])
    .index("by_run", ["run_id"]),

  // A failed run whose session is still to be told, until it is (runStopTell.tellOwed). Normally empty.
  run_failed_tells: defineTable({ user_id: v.id("users"), run: v.id("workflow_runs"), at: v.number() })
    .index("by_user_at", ["user_id", "at"])
    .index("by_run", ["run"]),

  workflow_runs: defineTable({
    user_id: v.id("users"),
    workflow_id: v.optional(v.id("workflows")),
    task_id: v.optional(v.id("tasks")),
    plan_id: v.optional(v.id("plans")),
    // The change it ships, from its creation or never (changes.md CH7).
    change_id: v.optional(v.id("code_changes")),
    // When the last question before its push was answered yes: a Drop waits while it is live (changes.md CH10).
    landing_asked_at: v.optional(v.number()),
    // That yes outlives the run's own station: the landing that carries it in line, someone else's merge or a merge on GitHub had it, or the run was resumed on it.
    landing_carried: v.optional(v.boolean()),
    status: v.union(v.literal("pending"), v.literal("running"), v.literal("paused"), v.literal("completed"), v.literal("failed")),
    current_node_id: v.optional(v.string()),
    node_statuses: v.array(v.object({
      node_id: v.string(),
      status: v.union(v.literal("pending"), v.literal("running"), v.literal("completed"), v.literal("failed")),
      outcome: v.optional(v.string()),
      session_id: v.optional(v.string()),
      started_at: v.optional(v.number()),
      completed_at: v.optional(v.number()),
      // Dynamic-workflow agents carry their own label/phase/tokens (no stored graph to look them up in)
      label: v.optional(v.string()),
      phase: v.optional(v.string()),
      tokens: v.optional(v.number()),
      result_preview: v.optional(v.string()),
      // Live "what it's doing" line for a running agent (runtime's last tool-call summary)
      activity: v.optional(v.string()),
      // What a call node's model calls cost, summed over its visits (learning-loop.md LL1).
      cost_usd: v.optional(v.number()),
      // How many times the run has entered this station; the graph's max_visits is its limit.
      visits: v.optional(v.number()),
      // How many times this stay asked the station, when the run asked it again without leaving (a free re-ask after
      // a wait ran out); its started_at is the first ask's (updateProgress).
      asks: v.optional(v.number()),
    })),
    goal_override: v.optional(v.string()),
    project_path: v.optional(v.string()),
    // The repository the run works in (`owner/name`), from what the person's sessions recorded in its folder: whose
    // own flow of a shared name it ran (web flowOfRun). Unset when no session there saw a remote.
    repository: v.optional(v.string()),
    // The branch the run was given to judge or land, from its runner: a merge of it is the task's own change, whatever
    // the branch is called (lib/unlandedChange). A line run makes its own later, named for its task.
    branch: v.optional(v.string()),
    primary_session_id: v.optional(v.string()),
    primary_conversation_id: v.optional(v.id("conversations")),
    // The session that ran `cast workflow run`: session nodes spawn under it
    // (spawned_by, and so its org role) whichever process executes the run.
    spawner_conversation_id: v.optional(v.id("conversations")),
    // The session whose change the run carries (flows.md FL4), as its runner reports it when it takes the run: often
    // the spawner, but not when one session ships another's work. Its briefs go there, so it is not retired meanwhile.
    subject_conversation_id: v.optional(v.id("conversations")),
    // The spawner is only the project lead's standing session, given to a run no session started (createFromCli):
    // the intent check (flows.md FL11) reads such a run as one no session started.
    spawner_stand_in: v.optional(v.boolean()),
    // The run is nobody's (`cast workflow run --no-subject`, or started by a subagent, ct-101911): its gates never
    // ask the session the task's change came from in place of a spawner.
    no_subject: v.optional(v.boolean()),
    // The run is waiting on the session its change came from (flows.md FL4): the station that sent it work, since
    // when, and what it sent, cut short. Cleared when the session settles and when the run ends. `blocked`: the session
    // pinned blocked and the run waits for a person, the note then its pin.
    waiting_on_session: v.optional(v.object({ node_id: v.string(), conversation_id: v.string(), since: v.number(), note: v.string(), blocked: v.optional(v.boolean()) })),
    // The role whose line started the run (the sweep, LE6). Its open cards
    // count by this, so a role with no standing session, or one whose
    // standing session changed, still holds its slots (learning-loop.md LL5).
    org_role_id: v.optional(v.id("org_roles")),
    tmux_session: v.optional(v.string()),
    gate_prompt: v.optional(v.string()),
    gate_choices: v.optional(v.array(v.object({
      key: v.string(),
      label: v.string(),
      target: v.string(),
    }))),
    gate_response: v.optional(v.string()),
    // the-line.md L4: the decision row the open gate is; gate_prompt and
    // gate_choices above stay as a mirror for old readers.
    gate_decision_id: v.optional(v.id("session_decisions")),
    gate_node_id: v.optional(v.string()),
    // the-line.md L8: workspace is ACCESS (one equality per read), team_id is
    // ROUTING. Written at create; older rows are backfilled from user_id.
    workspace: v.optional(v.string()),
    team_id: v.optional(v.id("teams")),
    fail_reason: v.optional(v.string()),
    // "routine" = our DOT-graph runs (default/legacy); "workflow" = Anthropic dynamic workflows
    run_kind: v.optional(v.union(v.literal("routine"), v.literal("workflow"))),
    external_run_id: v.optional(v.string()), // the runtime's wf_<id>; idempotent upsert key for snapshot ingest
    workflow_name: v.optional(v.string()),
    phases: v.optional(v.array(v.object({ title: v.string(), detail: v.optional(v.string()) }))),
    total_tokens: v.optional(v.number()),
    agent_count: v.optional(v.number()),
    created_at: v.number(),
    updated_at: v.number(),
    // Public sharing: "anyone with the link" (publicShare.ts).
    share_token: v.optional(v.string()),
    // The line's merge step landed (the-line.md L12): what went where, when.
    // `authorized`: on a merge no role is behind, the person whose word allowed it and why (orgLineMerge.personAuthorized).
    // `outside`: the run ended before its own merge and someone else merged its pull request (`by`, their GitHub login,
    // when GitHub said); deployCarries.recordOutsideMerge.
    merge: v.optional(v.object({ sha: v.string(), branch: v.string(), into: v.string(), at: v.number(), pr_url: v.optional(v.string()), authorized: v.optional(v.object({ user_id: v.id("users"), why: v.string() })), outside: v.optional(v.boolean()), by: v.optional(v.string()) })),
    // The run's own graph cleared it to land with no card (orgLineMerge.clearForMerge): when, the script station that
    // wrote it and its words, the runner's account, and the attempt (runAttempt). Valid only in that attempt; every
    // resume, reask and land-again drops it.
    merge_cleared: v.optional(v.object({ at: v.number(), node_id: v.string(), why: v.string(), by: v.id("users"), attempt: v.number(), head_sha: v.optional(v.string()) })),
    // Where the run stands in its repository's lease line (repoLeases.ts): holding it since `since`, or `position` in
    // line (the holder 1st) since it joined. Written from the run's own takes only when it changes; cleared when the
    // run leaves the line. The run page and the phone read it from the synced row, never from repoLeases.runPlace.
    lease_place: v.optional(v.object({ holds: v.boolean(), since: v.number(), position: v.optional(v.number()) })),
    // The CI station's verdict as it reported it from its own running node (orgLineMerge.recordCiVerdict): green or
    // not on which pull-request head, in which attempt. A clearance to land needs a green one on the head it merges.
    // `ci_changed`: the pull request edits CI's own config, so a clearance also needs a person's approval that holds for
    // it (lib/ciApproval.ts); `ci_files`: the CI files it edits, absent when the station could not read them.
    ci_verdict: v.optional(v.object({ node_id: v.string(), green: v.boolean(), head_sha: v.string(), ci_changed: v.optional(v.boolean()), ci_files: v.optional(v.array(v.string())), at: v.number(), attempt: v.number() })),
    // The reviewer's verdict as its own session reported it (orgLineMerge.recordReviewVerdict): on which head, in which round.
    // `mechanism`: the reviewer's answer to whether the change is a mechanism (UL5); absent is not said.
    review_verdict: v.optional(v.object({ node_id: v.string(), verdict: v.string(), head_sha: v.string(), round: v.optional(v.string()), mechanism: v.optional(v.boolean()), at: v.number(), attempt: v.number(), note_id: v.optional(v.id("change_notes")) })),
    // The pull request the run's PR station opened (orgLineMerge.recordRunPr) and the first head it pushed: a Ship
    // press is tied to the judged diff at that head (changeApprovals.ts).
    pr: v.optional(v.object({ repository: v.string(), number: v.number(), first_head_sha: v.string(), head_sha: v.string(), at: v.number() })),
    // The landing commit the run pushed for CI and fast-forwards main to, with no pull request (orgLineMerge.recordRunLanding):
    // the first sha it pushed, which a Ship press is tied to, and the sha now, moved by each re-push and by a recorded
    // rebase from it (a carry onto a newer main). `approval` is the status codecast last worked out for `sha`.
    landing: v.optional(v.object({ repository: v.string(), first_sha: v.string(), sha: v.string(), at: v.number(), approval: v.optional(changeApprovalRecordValidator) })),
    // The Ship press that started the run, when a person's press in codecast did (changeApprovals.recordPress).
    pressed_approval_id: v.optional(v.id("change_approvals")),
    // The Merge station's own rebases of a reviewed head, pushed to be tested again (orgLineMerge.recordStationRebase):
    // a review of `from` covers `to`, which differs only by the default branch it sits on. The newest few.
    station_rebases: v.optional(v.array(v.object({ from: v.string(), to: v.string(), at: v.number(), attempt: v.number() }))),
    graph_hash: v.optional(v.string()), // LE14: content hash of the graph the runner executed (parser.graphHash)
    graph_nodes: v.optional(v.array(v.object({ id: v.string(), h: v.string() }))), // LE14: each station's hash in that graph (parser.graphNodeHashes)
    // The machine whose runner drives the run (its device id): where the run
    // is resumed when that runner dies (cli workflow/runResume.ts).
    runner_device: v.optional(v.string()),
    // A run placed on another of its owner's machines (`cast flow run --device`): the change it works on, pushed to
    // origin, which that machine fetches and freezes in its own checkout before the run starts (cli workflow/placedChange.ts).
    placed_change: v.optional(v.any()),
    // Codecast chose the run's machine (lib/anyMachine.ts), so a start that fails there moves on: what the next machine
    // must have, the ones already tried, the one that said it is preparing the run, and since when it waits for room.
    anywhere: v.optional(v.object({ origin: v.string(), needs: v.array(v.string()), tried: v.array(v.string()), bound: v.optional(v.string()), waiting: v.optional(v.number()) })),
    // The last time a person asked for the run to be resumed (the trace's Resume).
    resume_requested_at: v.optional(v.number()),
    // A rerun from the trial page: its runner sets the earlier run's branch
    // aside and starts from origin/main (cli lineTrialBranch.ts).
    fresh_branch: v.optional(v.boolean()),
    // The version of its workflows row the run started on, or the one its runner reported loading since
    // (lib/runGraph.ts, ct-98653). The row is one per (user, slug), rewritten by every checkout and team that
    // pushes the slug, so the run's stations, agents and supersession read this, never the row. Unset on a run
    // from before pins, which reads the row.
    graph_version_id: v.optional(v.id("workflow_versions")),
    // The repository its library flow named when the run started (workflows.repository): where it was placed, and where
    // a queued resume goes on, whatever the flow names by then (orgLine.planSweep). Unset when the flow named none.
    flow_repository: v.optional(v.string()),
    // The library versions the run executes, its flow and the base it extends (flowVersions.ts).
    flow_versions: v.optional(v.array(v.object({ workflow_id: v.id("workflows"), version_id: v.id("workflow_versions") }))),
    // When a failed run was last resumed at a station as a new attempt: its
    // runner counts each station's visits again from then (cli runResume.ts).
    visits_reset_at: v.optional(v.number()),
    // A failed run waiting for a free slot on its own machine to resume at `at`
    // (cast workflow resume --queue): the line's sweep resumes it there, ahead
    // of new starts (orgLine.planSweep), onto the current flow when asked.
    resume_queued: v.optional(v.object({ at: v.string(), current_flow: v.optional(v.boolean()), by: v.id("users"), since: v.number() })),
    // The run's resumes after its machine killed it (machineDeaths.ts): the station, how many times in a row it resumed
    // there, when, the failure last read (its updated_at then), and whether the run gave up after the last try.
    machine_tries: v.optional(v.object({ station: v.string(), tries: v.number(), at: v.number(), failed_at: v.number(), gave_up: v.optional(v.boolean()) })),
    // The run's last stop at a stop exit (flowStops.ts): the station to resume it at, the key a shared exit's stop files
    // under, and the incident that holds it (its task waits on it; the run resumes at stop_station when it closes).
    stop_station: v.optional(v.string()),
    stop_fingerprint: v.optional(v.string()),
    incident_task_id: v.optional(v.id("tasks")),
    // When a re-pin moved the live run onto newer flow versions (flowVersions.repinLiveRuns). Its runner holds the
    // graph it loaded at start, so the run's machine restarts the runner once the run waits at a gate (daemon
    // resumeOrphanedWorkflowRuns); the new runner's first report clears it.
    restart_runner_at: v.optional(v.number()),
    // When the machine that took the pending run last said it is still making the run's worktree (reportPreparing).
    preparing_at: v.optional(v.number()),
    start_order: v.optional(v.id("daemon_commands")), // its newest run_workflow order (lib/runMachine.ts)
    // A place at a station that takes only so many runs at once (the line profile's caps.stations), held from
    // admission (admitToStation) until the run reports another station or ends.
    station_place: v.optional(v.object({ node_id: v.string(), at: v.number() })),
    // What whoever cancelled the run said happens to its change (lib/owedRules CancelThen).
    cancel_then: v.optional(v.union(v.literal("requeue"), v.literal("replaced"), v.literal("unsaid"), v.literal("person"))),
    // A failed change run whose change is still owed (owedChanges.ts): since when, when it last stopped, what it waits
    // for in words, how often it restarted itself, which session was told of
    // the stop or took the change over and when, when the person was told it is
    // not live, and when, at this stop, that it is theirs to decide.
    // Looked at again at `owed_look_at`, which is set only while it is owed.
    owed: v.optional(v.object({
      since: v.number(), stopped_at: v.number(), step: v.union(v.literal("restart"), v.literal("blocked"), v.literal("session"), v.literal("takeover")),
      why: v.string(), restarts: v.number(), asked_at: v.optional(v.number()), asked: v.optional(v.id("conversations")), took_over: v.optional(v.boolean()), told_at: v.optional(v.number()), handed_at: v.optional(v.number()),
    })),
    owed_look_at: v.optional(v.number()),
    // Put first in its machine's line for a check round (`cast slot first`, runPlacement.putFirst): by whom.
    // Its runner reads it while it waits (pollGateResponse) and moves up its own ticket.
    round_first: v.optional(v.object({ at: v.number(), by: v.id("users") })),
  })
    .index("by_share_token", ["share_token"])
    // A daemon's sweep for its own live runs whose runner is gone.
    .index("by_runner_device_status", ["runner_device", "status"])
    .index("by_branch", ["branch"])
    // The live runs of a repository's branch, in any workspace (changes.md CH10), and a change's own runs.
    .index("by_repository_branch_status", ["repository", "branch", "status"])
    .index("by_change", ["change_id"])
    // A task's live runs, without the ended ones.
    .index("by_task_status", ["task_id", "status"])
    .index("by_user_id", ["user_id"])
    // One person's live runs (sessionMigrations.movabilityFacts), without reading everyone's.
    .index("by_user_status", ["user_id", "status"])
    .index("by_workflow_id", ["workflow_id"])
    .index("by_external_run", ["external_run_id"])
    .index("by_status", ["status"])
    // the-line.md L8: one equality per read for the workspace, and the
    // task page / scope feed lookups.
    .index("by_workspace_updated", ["workspace", "updated_at"])
    // A status asked of a workspace reads that status's runs, never the newest few filtered.
    .index("by_workspace_status_updated", ["workspace", "status", "updated_at"])
    // A flow's runs standing at given stations, all of them (workflow_runs.runsAtStations): a line's queue reads who waits.
    .index("by_workspace_status_node", ["workspace", "status", "current_node_id"])
    // Sparse in effect: the runs holding a place at a capped station (workflow_runs.admitToStation counts them).
    .index("by_workspace_status_place", ["workspace", "status", "station_place.node_id"])
    .index("by_task", ["task_id"])
    .index("by_plan", ["plan_id"])
    // LE6: a role's line runs still in flight hold its card slots.
    .index("by_spawner_status", ["spawner_conversation_id", "status"])
    // The live runs carrying a session's change (dormancy.retireRefusal).
    .index("by_subject_status", ["subject_conversation_id", "status"])
    // A session's runs newest first, up to a moment: the priorities pass reads what a session started (priorityPassInputs.startedRuns).
    .index("by_spawner", ["spawner_conversation_id"])
    // A session's own runs by status: a session that launched several holds a pointer to its newest alone, and the
    // stations of each live one are nested under it (sessionMigrations.movabilityFacts, orgLineMerge's reviewer).
    .index("by_primary_status", ["primary_conversation_id", "status"])
    .index("by_org_role_status", ["org_role_id", "status"])
    // Sparse in effect: only runs whose fix merged carry merge.at. The deploy
    // stage's waiting set and a marker's carries read a workspace's merges
    // here, never its runs whole (deploys.md DP2).
    .index("by_workspace_merged", ["workspace", "merge.at"])
    // Sparse in effect: a live deploy finds the runs that merged the commits it carries by their full merge sha, in
    // whichever workspace each run sits (deployCarries.completeLiveRuns).
    .index("by_merge_sha", ["merge.sha"])
    // Read by nothing: kept one deploy so the merge's non-interactive convex push deletes no large index.
    .index("by_workspace_merge_sha", ["workspace", "merge.sha"])
    // A session flow's runs (session_flows): the runs on one graph in one workspace, newest first.
    .index("by_workspace_graph", ["workspace", "graph_hash", "updated_at"])
    // Sparse in effect: only runs queued to resume carry resume_queued, read oldest first by the sweep.
    .index("by_resume_queued", ["resume_queued.since"])
    // Sparse in effect: the runs an incident holds, resumed when it closes (flowStops.settleIncidentRuns).
    .index("by_incident_status", ["incident_task_id", "status"])
    .index("by_owed_look", ["owed_look_at"])
    // The run behind a pull request (changeApprovals.ts).
    .index("by_pr", ["pr.repository", "pr.number"])
    // Sparse in effect: a repository's runs with a landing commit by status, read live by the approval sweep
    // (changeApprovals.sweepLandings).
    .index("by_landing", ["landing.repository", "status"]),

  client_state: defineTable({
    user_id: v.id("users"),
    current_conversation_id: v.optional(v.string()),
    show_dismissed: v.optional(v.boolean()),
    dismissed_ids: v.optional(v.array(v.string())),

    // Client preference bags — typed on the client via ClientUI/ClientLayouts/etc.
    // Using v.any() so new prefs don't require schema migrations.
    ui: v.optional(v.any()),
    layouts: v.optional(v.any()),
    dismissed: v.optional(v.any()),
    tips: v.optional(v.any()),

    drafts: v.optional(v.any()),
    tabs: v.optional(v.any()),
    activeTabId: v.optional(v.string()),

    // deprecated: kept for backward compat during migration
    sidebar_collapsed: v.optional(v.boolean()),
    zen_mode: v.optional(v.boolean()),
    layout: v.optional(v.object({
      sidebar: v.number(),
      main: v.number(),
    })),

    updated_at: v.number(),
  })
    .index("by_user_id", ["user_id"]),

  // Strict server revisions for named local materialized-view contracts. These
  // are deliberately independent from change_log: a revision is advanced in
  // the same Convex transaction as every write that can affect the complete
  // view, whereas change_log is a best-effort repair signal ordered by wall
  // clock time. Clients compare revisions only within one exact
  // principal+contract+view domain.
  local_view_heads: defineTable({
    principal_id: v.id("users"),
    contract_id: v.string(),
    view_key: v.string(),
    revision: v.number(),
    updated_at: v.number(),
  })
    .index("by_principal_contract_view", ["principal_id", "contract_id", "view_key"]),

  // Durable, principal-scoped idempotency receipts for the v2 local command
  // protocol. Receipts are retained indefinitely in the initial protocol; a
  // future compactor must first negotiate a retry horizon with supported
  // clients. A SHA-256 fingerprint of canonical validated arguments prevents a
  // command id from being reused for different intent without retaining user
  // payload content in this long-lived table.
  local_command_receipts: defineTable({
    principal_id: v.id("users"),
    command_id: v.string(),
    command_name: v.string(),
    receipt_version: v.number(),
    argument_fingerprint: v.string(),
    status: v.union(v.literal("acknowledged"), v.literal("rejected")),
    result: v.optional(v.any()),
    rejection_code: v.optional(v.string()),
    rejection_message: v.optional(v.string()),
    correction: v.optional(v.any()),
    coverage: v.array(v.union(
      // Existing complete-view revision coverage (shape retained verbatim).
      v.object({
        contract_id: v.string(),
        view_key: v.string(),
        revision: v.number(),
      }),
      // Payload-free proof required by append/echo views such as messages.
      v.object({
        kind: v.literal("command-id"),
        contract_id: v.string(),
        view_key: v.string(),
        command_id: v.string(),
      }),
    )),
    created_at: v.number(),
  })
    .index("by_principal_command", ["principal_id", "command_id"])
    .index("by_principal_created", ["principal_id", "created_at"]),

  daemon_logs: defineTable({
    user_id: v.id("users"),
    level: v.union(
      v.literal("debug"),
      v.literal("info"),
      v.literal("warn"),
      v.literal("error")
    ),
    message: v.string(),
    metadata: v.optional(v.object({
      session_id: v.optional(v.string()),
      error_code: v.optional(v.string()),
      stack: v.optional(v.string()),
      command: v.optional(v.string()),
      args: v.optional(v.string()),
      error: v.optional(v.string()),
    })),
    daemon_version: v.optional(v.string()),
    platform: v.optional(v.string()),
    timestamp: v.number(),
  })
    // Deliberately the ONLY index: this is the highest-row-count table in the
    // DB (telemetry), and every index multiplies both its footprint in the
    // Convex `indexes` table and the tombstone cost of pruning it. user_id
    // lookups use this index's prefix; there is no by-level query path.
    .index("by_user_timestamp", ["user_id", "timestamp"]),

  plan_templates: defineTable({
    user_id: v.id("users"),
    team_id: v.optional(v.id("teams")),
    name: v.string(),
    description: v.optional(v.string()),
    goal_template: v.optional(v.string()),
    task_templates: v.array(
      v.object({
        title: v.string(),
        description: v.optional(v.string()),
        task_type: v.optional(v.string()),
        priority: v.optional(v.string()),
        blocked_by_indices: v.optional(v.array(v.number())),
        estimated_minutes: v.optional(v.number()),
      }),
    ),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_user_id", ["user_id"])
    .index("by_team_id", ["team_id"]),

  entity_subscriptions: defineTable({
    user_id: v.id("users"),
    // The notification entity union (lib/notificationTypes.ts), so the two
    // stay one shape. Only task, doc, plan, conversation and artifact rows are
    // subscribed to; the rest name their recipients directly.
    entity_type: ENTITY_TYPE,
    entity_id: v.string(),
    reason: v.union(
      v.literal("creator"),
      v.literal("assignee"),
      v.literal("mentioned"),
      v.literal("commenter"),
      v.literal("watching")
    ),
    // Who performed the act that enrolled this user. "human": a person typed
    // it (web, manual CLI, meeting, human board origin). "agent": an agent
    // acting under the owner's token. Absent = legacy row, classified by the
    // retroactive sweep. Membership rules (thread inbox) read this; identity
    // alone never implies attention.
    via: v.optional(v.union(v.literal("human"), v.literal("agent"))),
    // A conversation only: how loudly this person hears the session
    // (lib/sessionWatch.ts). Separate from `muted`, which is thread following.
    notify: v.optional(v.union(v.literal("all"), v.literal("needs_input"), v.literal("muted"))),
    notify_at: v.optional(v.number()),
    // The row exists only for the setting, so clearing it deletes the row.
    notify_created: v.optional(v.boolean()),
    muted: v.boolean(),
    created_at: v.number(),
  })
    .index("by_entity", ["entity_type", "entity_id"])
    .index("by_user", ["user_id", "entity_type"])
    .index("by_user_entity", ["user_id", "entity_type", "entity_id"]),

  counters: defineTable({
    name: v.string(),
    value: v.number(),
  })
    .index("by_name", ["name"]),

  // Cross-entity change feed — the per-user "what changed" log that lets a
  // client returning online catch up on EVERY change (including deletes) across
  // conversations, tasks, docs and plans, without re-reading whole lists and
  // diffing. One row PER ENTITY (not per change): every write upserts the row's
  // `seq` to now, so the table is bounded by entity count, not change volume.
  // The write interceptor in functions.ts is the sole writer (see changeLog.ts).
  //  - entity_id      the entity's _id as a string (entity_type says which table)
  //  - op             "upsert" (created/changed) | "delete" (hard-deleted)
  //  - owner_user_id  the entity's user_id — owner-scope catch-up (the inbox)
  //  - team_id        the entity's team_id when shared — team-scope catch-up
  //  - seq            Date.now() at write time; the monotonic cursor clients track
  change_log: defineTable({
    entity_type: v.union(
      v.literal("conversations"),
      v.literal("tasks"),
      v.literal("docs"),
      v.literal("plans"),
      v.literal("projects"),
    ),
    entity_id: v.string(),
    op: v.union(v.literal("upsert"), v.literal("delete")),
    owner_user_id: v.id("users"),
    team_id: v.optional(v.id("teams")),
    seq: v.number(),
  })
    .index("by_entity", ["entity_id"])
    .index("by_owner_seq", ["owner_user_id", "seq"])
    .index("by_team_seq", ["team_id", "seq"]),

  // ── Sync log ────────────────────────────────────────────────────────────────
  // Append-only per-scope sync action log (docs/architecture/sync-log-migration.md).
  // Supersedes change_log's Date.now() heuristic for NEW clients; change_log stays
  // dual-written for deployed bundles.
  sync_actions: defineTable({
    // "user:<userId>" | "team:<teamId>" — same vocabulary as the workspace key.
    scope_key: v.string(),
    position: v.number(),
    entity_type: v.union(
      v.literal("conversations"),
      v.literal("tasks"),
      v.literal("docs"),
      v.literal("plans"),
      v.literal("projects"),
      // Scope membership lifecycle: entity_id is the team id, op is
      // scope_added | scope_removed, emitted in the affected USER's scope.
      v.literal("scope"),
      // Member lifecycle: entity_id is the departed USER id, op is
      // scope_removed, emitted in the TEAM's scope, so every remaining
      // member's client drops that user's rows from its team caches.
      v.literal("member"),
    ),
    entity_id: v.string(),
    op: v.union(
      v.literal("upsert"),
      v.literal("delete"),
      v.literal("scope_added"),
      v.literal("scope_removed"),
    ),
    ts: v.number(),
    // ── Cargo (docs/architecture/sync-log-cargo.md E1–E3) ──
    // The changed TOP-LEVEL fields as a merge patch ({ field: value }); `unset`
    // lists removed fields; `full` marks a whole-document patch (insert/replace,
    // self-heal) that needs no base row; `partial` marks a payload dropped by
    // the size guard or the cargo kill switch — the client applies what is here
    // and refetches the row. Denylisted (OMIT-class) fields are dropped silently
    // and only their NAMES ride in `omitted`; they never mark partial (E3).
    // Absent `patch` with op upsert means "no cargo": the client falls back to
    // the authorized byIds fetch (old rows, kill switch).
    patch: v.optional(v.any()),
    unset: v.optional(v.array(v.string())),
    full: v.optional(v.boolean()),
    partial: v.optional(v.boolean()),
    omitted: v.optional(v.array(v.string())),
    // ── Access stamp (E4) — enforced at READ by getRange, never by scope_key ──
    // scope_key stays ROUTING (which scopes the row fans to). These three say
    // who may read the cargo: the owner, explicit grants (a task's assignee),
    // and holders of the workspace access key. getRange projects a row the
    // caller may not read to a bare delete. Stamped from the post-write
    // document; a write that changes access is itself an action, so readers
    // who lose access see the delete on their next range.
    access_owner: v.optional(v.string()),
    access_key: v.optional(v.string()),
    access_grants: v.optional(v.array(v.string())),
  })
    .index("by_scope_position", ["scope_key", "position"])
    // Coalescing lookup: is this entity's latest action already at the head?
    .index("by_scope_entity", ["scope_key", "entity_id"])
    .index("by_ts", ["ts"]),

  // One row per scope: the head position (highest allocated) and the floor
  // (highest position retired by retention; a client whose cursor is below the
  // floor must resync via full backfill). Heads are never deleted.
  ...syncOutboxTables,
  ...pushReceiptTables,
  ...projectRepoLinkTables,
  ...conversationPageTables,
  ...temporarySessionTables,
  sync_heads: defineTable({
    scope_key: v.string(),
    position: v.number(),
    floor: v.number(),
    updated_at: v.number(),
  })
    .index("by_scope", ["scope_key"]),

  // ── Team chat ───────────────────────────────────────────────────────────────
  // A Slack-shaped chat inside codecast: channels, private channels, DMs, flat
  // threads, mentions, reactions, read state. Five tables, all routed to ONE
  // team.
  //
  // Scope notes:
  //  - A public channel (kind absent) is visible to every member of its team.
  //    Private channels and DMs gate on `chat_channel_members` rows on top of
  //    the team check — `canAccessChannel` (chatAccess.ts) is the one gate for all
  //    three kinds, and every read and write goes through it.
  //  - Nothing here denormalizes a counter onto a shared row. `last_message_at`
  //    and `message_count` on the channel would make EVERY member a writer of the
  //    same document on every send — the hot-document pattern that has cost this
  //    database three incidents, and that terminal_frames is explicitly allowed to
  //    skip only because it "has exactly one writer". The channel rail instead
  //    reads one row per channel off `by_channel_created` descending, which gives
  //    the sort key and the preview text together.
  //  - Thread rollups ("3 replies", participant faces) are derived the same way,
  //    from `by_thread_created`, so a reply never re-versions the fattest row in
  //    the table and a tombstoned reply cannot leave a stale count behind.
  //
  // The three PATCHED tables — channels, messages, reads — carry `updated_at`
  // and EVERY patch must bump it. The web store's sync layer keeps the previous
  // object identity when no *scalar* field changed
  // (syncProtocol.scalarFieldsEqual deliberately skips arrays and objects), so a
  // patch that only touches `mentions` or `attachments` would be silently
  // dropped on the way to the UI. chat.ts funnels all writes through `patchChat`
  // so this cannot be forgotten, and its signature admits exactly those three
  // table ids. `chat_reactions` is insert-or-delete only and carries no
  // `updated_at`: there is no patch to bump.

  chat_channels: defineTable({
    // ROUTING only — which team's chat surface this room appears in. Access is
    // decided by `kind` + membership, never by this field (the locked contract:
    // team_id routes, a separate access answer gates).
    team_id: v.id("teams"),
    // Slug, lowercase, unique per team on a best-effort basis only. Routing is by
    // _id — two concurrent creates can both pass the uniqueness read, so a name
    // must never be the thing that resolves to a channel row.
    // For a DM the name is "" — identity is the member set, and the client
    // renders the other side's names instead.
    name: v.string(),
    // Absent = "public" (every pre-membership channel). "private" and "dm" are
    // readable/writable only by their chat_channel_members rows. A DM is a
    // private room whose member set IS its identity: no name, no rename, no
    // invite affordance beyond group-DM creation.
    // "agents" is a public room whose expected posters are roles and sessions
    // (docs/architecture/agent-channels.md C1): same access as "public", the
    // people in it default to notify level "mentions", agents are capped per
    // day (chat_agent_quota).
    // "community" is the public face of the product: readable by anyone,
    // signed in or not, and writable by every signed-in codecast user, member
    // of the routing team or not. Only the one team flagged `community` may
    // hold one (createChannel), and only its admins may open, rename or
    // archive one — every other member of the public is a poster, never a
    // manager. Listed by `by_kind_name` because the audience has no team.
    kind: v.optional(v.union(v.literal("public"), v.literal("private"), v.literal("dm"), v.literal("agents"), v.literal("community"))),
    // ACCESS, workspaceKey-shaped: "team:<id>" for public, "restricted:<own id>"
    // for private/dm, "public" for community. Stamped so the workspace
    // redesign's predicate can adopt chat without a migration; chat's own gate
    // is canAccessChannel.
    workspace: v.optional(v.string()),
    // Sorted member ids joined with ":" — the openDm idempotency key, so opening
    // the same conversation twice finds the same room. Set only when kind="dm".
    dm_key: v.optional(v.string()),
    topic: v.optional(v.string()),
    // The channel a new team member lands in. Team admins only.
    is_default: v.optional(v.boolean()),
    created_by: v.id("users"),
    created_at: v.number(),
    updated_at: v.number(),
    // null, not field-removal, when restored: a client's delta sync cannot see
    // an ABSENT field (absence means "no information" in an overlay), so a
    // restore that deletes the field leaves every client archived forever.
    archived_at: v.optional(v.union(v.number(), v.null())),
    // Optimistic-create altKey: the store writes a `chatstub-…` row carrying this
    // and the server row supersedes it when it syncs back.
    client_id: v.optional(v.string()),
  })
    // Prefix-matches serve "every channel in this team", so no separate by_team.
    .index("by_team_name", ["team_id", "name"])
    .index("by_client_id", ["client_id"])
    .index("by_dm_key", ["dm_key"])
    // A team's named rooms without its DMs (chatAccess.teamRooms): by name
    // alone every DM ("") sorts first and fills any cap.
    .index("by_team_kind_name", ["team_id", "kind", "name"])
    // The community rail: every channel the public can read, with no team to
    // key on.
    .index("by_kind_name", ["kind", "name"]),

  // Who is inside a private channel or DM — the session_owners shape: one row
  // per (channel, member), provenance on the row, membership checked on
  // by_channel_user. Public channels have NO rows here; their audience is the
  // team, and writing rows for them would create a second membership model that
  // could disagree with the first.
  chat_channel_members: defineTable({
    channel_id: v.id("chat_channels"),
    user_id: v.id("users"),
    added_by: v.id("users"),
    added_at: v.number(),
  })
    // "Which private rooms am I in" — the rail merge for private/dm channels.
    .index("by_user", ["user_id"])
    // Roster of one room (member list, DM name derivation, notification fan-out).
    .index("by_channel", ["channel_id"])
    // The membership check and the add/remove dedupe.
    .index("by_channel_user", ["channel_id", "user_id"]),

  // The roles and sessions inside a room (agent-channels.md C5), on any kind
  // but a DM. Membership is delivery: every line a PERSON posts reaches each
  // member as one pending line; agents' lines reach members only through
  // mentions, so two members cannot wake each other in a loop. Exactly one of
  // role_id / conversation_id is set. `short_id` is the role's or-N or the
  // session's short id, copied at add time so the rail can name the member
  // without reading the churning conversation row.
  chat_channel_agents: defineTable({
    channel_id: v.id("chat_channels"),
    role_id: v.optional(v.id("org_roles")),
    conversation_id: v.optional(v.id("conversations")),
    short_id: v.string(),
    added_by: v.id("users"),
    added_at: v.number(),
  })
    .index("by_channel", ["channel_id"])
    .index("by_role", ["role_id"])
    .index("by_conversation", ["conversation_id"]),

  // The DMs (or one thread of a DM) a session, or a role for its standing
  // session and hands, was brought into by chat: a person's mention, a
  // relayed reply, a hand-off.
  // What lets a session read a DM with its person's token (chatAccess
  // sessionChatScope); written only for kind "dm" rooms.
  chat_session_rooms: defineTable({
    channel_id: v.id("chat_channels"),
    conversation_id: v.optional(v.id("conversations")),
    role_id: v.optional(v.id("org_roles")),
    // Set when the grant is one thread's (a reply relayed into the session
    // that started it); absent for the whole room (a person's @mention, a
    // hand-off).
    thread_root_id: v.optional(v.id("chat_messages")),
    via: v.union(v.literal("wake"), v.literal("mention"), v.literal("relay"), v.literal("backfill")),
    created_at: v.number(),
  })
    .index("by_conversation_channel", ["conversation_id", "channel_id", "thread_root_id"])
    .index("by_role_channel", ["role_id", "channel_id", "thread_root_id"])
    .index("by_channel", ["channel_id"]),

  chat_messages: defineTable({
    // Denormalized from the channel so scope checks and the search index don't
    // need a second read. Derived on insert, never a mutation argument.
    team_id: v.id("teams"),
    channel_id: v.id("chat_channels"),
    // Threads are FLAT, like Slack's: a reply points at the ROOT message and a
    // root leaves this absent. Never set it to the row's own id — the thread view
    // reads the root by id and the replies by index, and a self-reference would
    // put the root in both halves.
    thread_root_id: v.optional(v.id("chat_messages")),
    // Slack's "also send to #channel": a thread reply that ALSO shows in the
    // channel timeline. Only meaningful with thread_root_id set — the channel
    // list includes replies carrying this flag, and nothing else changes: the
    // row still lives in its thread, still counts in the rollup.
    broadcast: v.optional(v.boolean()),
    // The author. For an anchor's reply this is the anchor's `bot_user_id`.
    user_id: v.id("users"),
    author_kind: v.optional(v.union(v.literal("user"), v.literal("agent"))),
    content: v.string(),
    // Resolved SERVER-side by parsing `content` against the team roster. Never a
    // caller argument: a client-supplied id array is a notification cannon.
    // Three shapes in one array (@codecast/shared/chat ChatMentionRef): a bare
    // user id is a person (every row written before roles and sessions could be
    // named is this shape alone), an object is a role (`@<handle>`, org_roles),
    // a session (`@<7-char short id>`, conversations), or a person who exists
    // only in the mirrored Slack workspace (`@<Slack handle>`, slack_users):
    // paged in Slack by the line's mirror, named here by the snapshot.
    mentions: v.optional(v.array(v.union(
      v.id("users"),
      v.object({
        kind: v.literal("role"),
        role_id: v.id("org_roles"),
        short_id: v.string(),
        handle: v.string(),
      }),
      v.object({
        kind: v.literal("session"),
        conversation_id: v.id("conversations"),
        short_id: v.string(),
      }),
      v.object({
        kind: v.literal("slack"),
        user: v.string(),
        handle: v.string(),
        name: v.string(),
      }),
    ))),
    // A role or session this line named was NOT woken: the sender or the target
    // was over its hourly mention cap (agent-channels.md C2). The mention still
    // renders as a pill and the line stays in the thread; nothing redelivers it.
    mention_folded: v.optional(v.boolean()),
    // "here" notifies the members who are actually present (user_presence).
    // `@channel` is deliberately absent in v1 — on a team small enough to share
    // one codecast workspace it is the same blast radius with worse manners.
    mention_scope: v.optional(v.literal("here")),
    attachments: v.optional(v.array(chatAttachmentValidator)),
    // Push-to-talk. Present only on a walkie burst, which is an ordinary chat
    // message written in three steps: created "live" while the sender holds the
    // key, transcript streaming into `content`, then finalized with the audio.
    // The audio is a NORMAL attachment above (mime audio/webm) — a voice message
    // is a message with a recording, not a second kind of row, so playback,
    // search, permalinks and threads need nothing new. See
    // @codecast/shared/chat isLiveVoiceRow: a live row renders but has not
    // notified, so it counts for nothing until it is done.
    voice: v.optional(v.object({
      status: v.union(v.literal("live"), v.literal("done"), v.literal("canceled")),
      duration_ms: v.optional(v.number()),
      // The call room the burst was spoken into, so a teammate who sees it can
      // join the conversation. A join still runs through authorizeRoom, so this
      // string grants nothing on its own.
      room_key: v.optional(v.string()),
      // The words are being recovered from the recording right now. Set when a
      // burst lands carrying audio and no transcript — the live recognizer was
      // down, or heard nothing — and cleared by the action that transcribes it.
      // The bubble reads it to say "getting the words" instead of showing a
      // finished voice note that looks like it was said in silence.
      transcribing: v.optional(v.boolean()),
    })),
    // A huddle digest: the row a finished huddle leaves in the room it was held
    // in (transcripts.setSummary → chat.postCallDigest). `content` holds the
    // summary markdown so every client paints it from the row; this names the
    // transcript so the web can unfold the whole speaker-attributed transcript
    // inline. Written by the server only, as the scribe, once per transcript.
    call: v.optional(v.object({
      transcript_id: v.id("transcripts"),
    })),
    // Optimistic altKey AND the server's send-dedupe key: a retried send with the
    // same client_id returns the existing row instead of inserting a twin (and,
    // critically, does not wake the anchor a second time).
    client_id: v.optional(v.string()),
    // "agent" = this line was typed by a codecast session running as its human
    // host, not by the human. The author is still that human (`user_id`), so it
    // is not `author_kind` — that word is reserved for the anchor's own replies.
    // It exists so the anchor wake path can refuse to run a billed turn on
    // somebody's laptop because a machine asked for one. Self-declared by the
    // CLI, so it is an honest downgrade rather than a boundary: a caller who
    // omits it is treated exactly as a human, which is what it already was.
    origin: v.optional(v.literal("agent")),
    // Which session typed it, when `origin` is "agent" — so the line renders as
    // that session (agent logo + session title) instead of wearing the human's
    // face for words a machine wrote. Title/agent_type are a send-time snapshot,
    // taken server-side only when the sender OWNS the session (a caller-supplied
    // id must not leak someone else's private title into a channel). A viewer
    // who can see the session live shows its current title instead; the
    // snapshot is the fallback for everyone else.
    origin_session_id: v.optional(v.string()),
    origin_session_title: v.optional(v.string()),
    origin_agent_type: v.optional(v.string()),
    // The session the sender had open when they wrote the line (the chat
    // beside a conversation), so the room reads which thread it is about.
    // Kept only when the sender can read that session; readers resolve it
    // through their own access, so it names nothing they could not open.
    context_session_id: v.optional(v.id("conversations")),
    created_at: v.number(),
    updated_at: v.number(),
    edited_at: v.optional(v.number()),
    // Tombstone rather than a delete, so replies keep their root and a thread
    // count stays honest.
    deleted_at: v.optional(v.number()),
    // Anchor reply lifecycle. thinking/streaming/done/error are the visible
    // states the comment thread already uses. "listening" is a SILENT
    // placeholder: a reply in a thread the anchor follows woke it without
    // addressing it, and the anchor decides whether to speak; "passed" is its
    // decision to stay quiet. Neither renders anywhere and neither counts as a
    // reply — see @codecast/shared/chat isSilentAgentRow. A session handed a
    // chat line gets a "thinking" row of its own (chatSessionReplies), closed
    // as a "passed" tombstone when it answers elsewhere or not at all.
    agent_status: v.optional(v.union(
      v.literal("thinking"),
      v.literal("streaming"),
      v.literal("done"),
      v.literal("error"),
      v.literal("listening"),
      v.literal("passed"),
    )),
    // Which anchor owns this placeholder. `chat.replyAsAnchor` requires the row to
    // name an anchor, the row's author to BE that anchor's bot identity, and the
    // caller to be authorized for that anchor — otherwise any api_token holder
    // could overwrite any message and author content under the bot's face.
    agent_anchor_id: v.optional(v.id("anchors")),
    // When the wake's deadline will declare the answer missing. Lets the client
    // show an honest countdown on the thinking row instead of a bare shimmer.
    agent_deadline_at: v.optional(v.number()),
    // Thread-level switch for the anchor, set on the thread ROOT only. Absent
    // means the default: the anchor answers a plain reply in a thread it is
    // already part of, so asking a follow-up does not mean re-typing its name.
    // `false` is a member saying stop — nothing but an explicit @mention wakes it
    // in that thread again (and that mention flips this back to true).
    anchor_follow: v.optional(v.boolean()),
    // A room's agent members taking turns on this thread (chatRounds.ts), set
    // on the thread ROOT only. One member holds the floor at a time and is
    // handed the whole thread so far; the next is woken when it answers,
    // passes (its turn ends without a reply here), or is skipped.
    round: v.optional(chatRoundValidator),
    fork_conversation_id: v.optional(v.id("conversations")),
    // The session a person handed this thread to (chatHandoff.ts), set on the
    // thread ROOT only. Replies route to it ahead of origin_session_id, and the
    // thread shows it live. A later hand replaces it.
    bound_session_id: v.optional(v.string()),
    // Slack provenance (slackSync). "inbound": the line was written in Slack and
    // mirrored here; `client_id` is then the derived `slack:<workspace>:<channel>:<ts>`
    // key, so the existing by_channel_client_id index is the lookup for the edit,
    // delete and reaction events that follow. "outbound": a codecast line the
    // bridge posted into Slack; `ts` is stamped after the post and is what stops
    // the echo (the event Slack sends for our own post is dropped by bot identity,
    // and a replay maps to a row we already hold).
    external: v.optional(v.object({
      provider: v.literal("slack"),
      direction: v.union(v.literal("inbound"), v.literal("outbound")),
      workspace: v.string(),
      channel: v.string(),
      ts: v.string(),
      thread_ts: v.optional(v.string()),
      user: v.optional(v.string()),
      permalink: v.optional(v.string()),
      synced_at: v.number(),
    })),
    // Who really wrote an inbound Slack line, when the author could not be matched
    // to a codecast account and `user_id` is the workspace's bridge identity. A
    // snapshot at sync time: the UI shows this name and face, never the bridge's.
    external_author: v.optional(externalAuthorValidator),
    // The author kept this line out of the channel's Slack mirror (composer
    // toggle). Absent means "follow the link's rules".
    sync_local_only: v.optional(v.boolean()),
  })
    .index("by_channel_created", ["channel_id", "created_at"])
    // A sender's newest lines across the team: chat search's "from:@person"
    // with no words.
    .index("by_team_user_created", ["team_id", "user_id", "created_at"])
    .index("by_thread_created", ["thread_root_id", "created_at"])
    .index("by_channel_client_id", ["channel_id", "client_id"])
    // A session's open "thinking" rows (chatSessionReplies): found when its
    // reply lands or its turn ends, without scanning the channel.
    .index("by_origin_session_status", ["origin_session_id", "agent_status"])
    .index("by_bound_session", ["bound_session_id"])
    // The open round whose floor a session holds: found when its turn ends.
    .index("by_round_floor_session", ["round.floor_session_id"])
    // A Slack event about a line WE posted (a reply under it, a reaction, an
    // edit) names our stamped ts, not the derived inbound client id, so the
    // outbound stamp needs its own lookup (slackSync.findMirroredRow).
    .index("by_channel_external_ts", ["channel_id", "external.ts"])
    // Team-scoped full-text search backs `chat.searchMessages`. A chat nobody can
    // search is a write-only log. The team filter keeps one team's results out of
    // another's; the caller's membership is still checked before the query runs.
    .searchIndex("search_content", {
      searchField: "content",
      filterFields: ["team_id", "channel_id"],
    }),

  // Windowed counters behind the agent noise rules (agent-channels.md C2/C3):
  // how many lines a role or session posted in a channel today, how many thread
  // roots it started, how many mention wakes a sender caused or a target took
  // this hour. `key` names what is counted ("post:<channel>:<poster>",
  // "root:<channel>:<poster>", "mention_from:<user>", "mention_from:<user>:<session>"
  // for a mention reply charged to the replying session, "mention_to:<target>")
  // and `bucket` is the window it counts in (a UTC day "2026-09-12", an hour
  // "2026-09-12T14", or in a DM the person's latest line "since:<created_at>"). One row per (key, bucket); old buckets are simply never
  // read again. Separate from `rate_limits`, whose window is one minute.
  chat_agent_quota: defineTable({
    key: v.string(),
    bucket: v.string(),
    count: v.number(),
    updated_at: v.number(),
  })
    .index("by_key_bucket", ["key", "bucket"]),

  // Reactions are their own rows, NOT an array on the message.
  //
  // An inline array cannot survive the optimistic store: a pending field override
  // clears only when the echoed value is `===` the pending one, and Convex resends
  // arrays as fresh references, so the local value would mask the server's
  // forever. Worse, the patch collector reads the field name from the path and the
  // value from the patch, so a nested toggle would record the INNER array under
  // the outer field name and corrupt the row's shape locally.
  //
  // One row per (message, user, emoji) makes a toggle an insert or a delete, which
  // the pending machinery reconciles on presence, not on identity. It also takes
  // reactions off the message document entirely, so a popular message is not a
  // contended row.
  chat_reactions: defineTable({
    message_id: v.id("chat_messages"),
    // Denormalized so a reaction can be scoped/pruned with the channel without
    // re-reading its message.
    channel_id: v.id("chat_channels"),
    user_id: v.id("users"),
    emoji: v.string(),
    created_at: v.number(),
    // A reaction mirrored from Slack: the Slack person who made it. With no
    // codecast match, `user_id` is the workspace bridge and `external_author`
    // names the person, so two unmatched people are two reactions, not one.
    slack_user: v.optional(v.string()),
    external_author: v.optional(externalAuthorValidator),
  })
    .index("by_message", ["message_id"])
    // The toggle's own lookup: exactly one row may exist per (message, user,
    // emoji), and the server splices the CALLER's id in or out — a client can
    // never write another user's reaction.
    .index("by_message_user_emoji", ["message_id", "user_id", "emoji"])
    .index("by_channel", ["channel_id"]),

  // Per (user, channel): where they have read to, and how loudly the channel may
  // interrupt them. One writer per row — the owner — so no contention, and every
  // mutation derives the user from the authenticated caller rather than an
  // argument (a `user_id` argument would let anyone clear someone else's badge or
  // silently mute them).
  //
  // A missing row is meaningful: it means the member has never opened the channel,
  // which reads as notify level "mentions". The row appears the first time they
  // read or post, and that is also the signal the toast layer uses for "a channel
  // I am actually in".
  chat_reads: defineTable({
    user_id: v.id("users"),
    channel_id: v.id("chat_channels"),
    team_id: v.id("teams"),
    last_read_at: v.number(),
    last_read_message_id: v.optional(v.id("chat_messages")),
    notify_level: v.union(v.literal("all"), v.literal("mentions"), v.literal("none")),
    // Thread roots in this channel whose replies this member silenced
    // (@codecast/shared/chat threadMute). Mentions still notify.
    muted_threads: v.optional(v.array(v.string())),
    joined_at: v.optional(v.number()),
    updated_at: v.number(),
  })
    // Prefix-matches serve "all of my read state", so no separate by_user. There
    // is deliberately no by_channel index: a query over everyone's read state in a
    // channel is a read-receipt surface nobody asked for.
    .index("by_user_channel", ["user_id", "channel_id"]),

  // One row per (user, thread) across every threaded system: chat threads,
  // session comment threads, task comment streams and published page
  // discussions. Unread is one comparison: last_activity_at > last_read_at.
  // team_id is the entity's routing team; undefined is the personal inbox
  // (personal is a value, not a missing pointer). Bots never get a row.
  thread_reads: defineTable({
    user_id: v.id("users"),
    kind: v.union(v.literal("chat"), v.literal("comment"), v.literal("task"), v.literal("page"), v.literal("code"), v.literal("decision")),
    // chat: root chat_messages id. comment: `${conversation_id}:${anchorKey}`
    // where anchorKey is `msg:<message_id>` | `file:<path>:<line>` | `global`
    // (commentAnchorKey in @codecast/shared/comments). task: task id.
    // page: artifact id (one card per page discussion). code:
    // `${repository}@${ref}#${anchorKey}` (codeThreadRootKey), one thread of
    // review_comments on a commit, a pull request head or a line of either.
    // decision: `decision:<session_decisions id>`, one thread per decision.
    root_key: v.string(),
    team_id: v.optional(v.id("teams")),
    last_activity_at: v.number(),
    last_read_at: v.number(),
    updated_at: v.number(),
    // Typed refs for access checks, payload loads and cleanup.
    channel_id: v.optional(v.id("chat_channels")),
    conversation_id: v.optional(v.id("conversations")),
    task_id: v.optional(v.id("tasks")),
    artifact_id: v.optional(v.id("artifacts")),
    // Comment anchor (comment kind only).
    message_id: v.optional(v.id("messages")),
    file_path: v.optional(v.string()),
    line_number: v.optional(v.number()),
    // Code comment anchor (code kind only).
    repository: v.optional(v.string()),
    ref: v.optional(v.string()),
    pull_request_id: v.optional(v.id("pull_requests")),
    // Decision kind only.
    decision_id: v.optional(v.id("session_decisions")),
  })
    .index("by_user_team_activity", ["user_id", "team_id", "last_activity_at"])
    // The Threads inbox: one list across every workspace (threads.listMine).
    .index("by_user_activity", ["user_id", "last_activity_at"])
    .index("by_user_kind_root", ["user_id", "kind", "root_key"])
    .index("by_kind_root", ["kind", "root_key"])
    .index("by_channel", ["channel_id"]),

  // How far a person has read each chat thread they opened, follower or not:
  // the stamp of the newest reply that was on their screen. Apart from
  // thread_reads because a row there IS a follow (it files the thread in the
  // Threads inbox), and reading a thread must not subscribe anyone to it.
  chat_thread_views: defineTable({
    user_id: v.id("users"),
    root_id: v.id("chat_messages"),
    channel_id: v.id("chat_channels"),
    team_id: v.id("teams"),
    last_read_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_user_root", ["user_id", "root_id"])
    // Leaving a team or a room, and a channel purge. Never a read receipt.
    .index("by_user_channel", ["user_id", "channel_id"])
    .index("by_channel", ["channel_id"]),

  // Who is typing where, right now. ONE row per (channel, user) — a person
  // types in one box at a time, so the row's thread_key just moves with them,
  // and the table stays bounded at members × channels rather than growing a
  // row per thread ever touched. Rows are refreshed while typing and deleted
  // on send/blur; readers treat anything older than a few seconds as gone, so
  // a leaked row (tab closed mid-word) misleads for one TTL and never again.
  // Deliberately NOT in the store/sync pipeline: this is presence, not state —
  // nothing persists it, and the only reader is the open channel's surface.
  // Follow mode (Figma style). A follower's lease on a leader: upserted to
  // start, renewed every few seconds while following, dead after
  // FOLLOW_LEASE_MS (follow.ts). No row means nobody follows, which is what
  // gates the leader's view writes below.
  view_follows: defineTable({
    follower_id: v.id("users"),
    leader_id: v.id("users"),
    updated_at: v.number(),
    // The leader stopped sharing with this follower: renewals are refused
    // until the follower starts a follow again on purpose.
    dropped_at: v.optional(v.number()),
  })
    .index("by_leader", ["leader_id", "updated_at"])
    .index("by_follower", ["follower_id"]),
  // Where a leader is right now, written only while someone follows them,
  // about four times a second at most. Readers get it only while their own
  // lease is live, and never a conversation they could not open themselves.
  view_states: defineTable({
    user_id: v.id("users"),
    path: v.string(),
    conversation_id: v.optional(v.id("conversations")),
    anchor: v.optional(v.object({ message_id: v.string(), offset: v.number() })),
    // Inside the page: open panel, diff file and line, a scroll region's offset.
    view: v.optional(followViewValidator),
    updated_at: v.number(),
  }).index("by_user", ["user_id"]),
  chat_typing: defineTable({
    channel_id: v.id("chat_channels"),
    user_id: v.id("users"),
    // "" = the channel's main composer; a thread root id scopes the signal to
    // that thread's panel.
    thread_key: v.string(),
    updated_at: v.number(),
  })
    .index("by_channel_user", ["channel_id", "user_id"])
    .index("by_channel_updated", ["channel_id", "updated_at"]),

  // One row ("global"): how many cost-weighted tokens one percentage point of a
  // 5h session window is worth. The provider publishes utilization as a percent
  // and never a size, so this rate is FITTED from our own traffic against our own
  // meters (usageCalibration.ts) and refreshed on a cron. `recent` holds the last
  // samples so one odd window cannot move the published median.
  usage_calibration: defineTable({
    key: v.literal("global"),
    tokens_per_percent: v.optional(v.number()),
    samples: v.optional(v.number()),
    recent: v.optional(v.array(v.number())),
    updated_at: v.number(),
    // Why the last run kept or dropped each user, so a rate that never moves can
    // be diagnosed from the row instead of by instrumenting the job again.
    last_run: v.optional(v.object({
      users: v.number(),
      added: v.number(),
      unpaired: v.number(),
      below_floor: v.number(),
      no_tokens: v.number(),
      best_rise: v.number(),
    })),
    // The previous reading, which the next run diffs against: when it was taken
    // and, per user, the utilization of every window their devices reported.
    last_sample: v.optional(v.object({
      at: v.number(),
      slot: v.number(),
      users: v.array(v.object({
        user_id: v.id("users"),
        windows: v.array(v.object({
          key: v.string(),
          percent: v.number(),
          resets_at: v.optional(v.number()),
          // When that account was last polled: a window nobody re-read between
          // two runs cannot testify about the traffic between them.
          fetched_at: v.optional(v.number()),
        })),
      })),
    })),
  }).index("by_key", ["key"]),

  // What a web page says about itself (Open Graph, Twitter card, <title>),
  // read once and shared by every message that links it, so a link standing
  // alone on its line renders as a preview card. Keyed by the URL as
  // parseLinkPreviewUrl normalizes it. `status` "pending" while the fetch
  // runs; "failed" keeps a dead or tagless page from being refetched on
  // every view until the row ages out (linkPreviews.ts).
  link_previews: defineTable({
    url: v.string(),
    status: v.union(v.literal("pending"), v.literal("ok"), v.literal("failed")),
    title: v.optional(v.string()),
    description: v.optional(v.string()),
    image: v.optional(v.string()),
    site_name: v.optional(v.string()),
    favicon: v.optional(v.string()),
    requested_at: v.number(),
    fetched_at: v.optional(v.number()),
  }).index("by_url", ["url"]),

  // One row per mail of accountNotice.ts, so nobody gets it twice. Holds the address's hash, never the address.
  // A deleted account leaves it (accountDelete.ts).
  account_notice_mails: defineTable({
    kind: v.union(v.literal("test"), v.literal("send"), v.literal("named")), // the two sends of accountNotice.ts
    user_id: v.id("users"),
    address_hash: v.string(),
    sum: v.string(), // which text
    state: v.union(v.literal("queued"), v.literal("claimed"), v.literal("sent"), v.literal("failed"), v.literal("stopped"), v.literal("changed")),
    same_address: v.optional(v.array(v.id("users"))), // other accounts with this address
    groups: v.optional(v.array(v.string())), // the groups the send was started for
    scope: v.optional(v.union(v.literal("used"), v.literal("everyone"))), // and its scope
    per_day: v.optional(v.number()), // the send's daily limit
    pass_no: v.optional(v.number()), // the one pass that may take it
    updated_at: v.number(),
  }).index("by_kind_state", ["kind", "state"]),

  // When each mail of the last 24 hours was taken, for the send's daily limit. Names nobody, so it outlives an account.
  account_notice_slots: defineTable({ taken_at: v.number() }).index("by_taken", ["taken_at"]),

  // Which of the two sends was started. Names nobody, so it outlives every account the send went to.
  account_notice_starts: defineTable({ kind: v.union(v.literal("send"), v.literal("named")), started_at: v.number() }).index("by_kind", ["kind"]),

  // One row per count of accountNotice.ts: numbers, and the sum of the list of test accounts it left out.
  account_notice_counts: defineTable({
    test_list_sum: v.string(),
    everyone: v.object({ normal: v.number(), opted_out: v.number(), deleted: v.number(), never_signed_in: v.number() }),
    used: v.object({ normal: v.number(), opted_out: v.number(), deleted: v.number(), never_signed_in: v.number() }),
    tests: v.number(),
    no_address: v.number(),
    counted_at: v.number(),
  }),

  ...issueSyncTables,
  ...planVersionTables,
  ...agentTables,
  ...expectationTables,
  ...assistantTables,
  ...castMachineTables,
  ...daemonCommandClaimTables,
  ...dataSyncTables,

}, {
  // The `messages` table is in the millions of rows, and the default
  // `schemaValidation: true` re-scans every document on every `convex deploy` —
  // turning a one-field function change into a multi-minute full-table walk.
  // Disable the runtime/push-time scan: writes still flow through mutations with
  // `v.*` arg validators and the schema continues to generate the TypeScript
  // types, so the validators above remain the source of truth for shape — they
  // just aren't re-checked against the whole DB on each push.
  schemaValidation: false,
});
