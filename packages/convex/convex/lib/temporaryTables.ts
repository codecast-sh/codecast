// What a temporary session's delete does about every table that names a
// session. temporaryTables.guard.test.ts walks the schema for every field that
// holds a conversation id (inside arrays and objects too) or names a session
// or conversation (a string field at any depth), and fails on a table that is
// in none of these four lists:
//
//   purged   deleted with the session (the plan in temporaryPurge.ts). A generic `entity_id` string beside an `entity_type` that can
//            be a conversation is walked too (entity_subscriptions, notifications, the sync log)
//   scrubbed rows that outlive the session, with its id and words taken out (lib/temporaryScrub.ts)
//   TRACES   a row here is something outside the session that points at it,
//            so the session is permanent instead and the delete never runs
//   KEPT     left alone, with the reason
//
// A leaf: types and data only.
import type { PermanentReason } from "./accessKeys";

/** A pointer at a session from outside it. `index`: traceOf finds it at the sweep and in the delete's last check.
 *  `write`: no index can find it (an array field, or no index at all), so the write path that creates it calls
 *  makePermanent itself. A trace is never deleted with the session: its existing makes the session permanent. */
export type TraceEntry = { reason: PermanentReason; index: boolean; write: boolean; note: string };

export const TEMPORARY_TRACES: Record<string, TraceEntry> = {
  conversations: { reason: "child_session", index: true, write: false, note: "a child, spawned, handed-off, forked or restored session, or a subagent" },
  workflow_runs: { reason: "child_session", index: true, write: false, note: "a workflow run the session spawned" },
  tasks: { reason: "task", index: true, write: true, note: "a task made from or linked to the session (created_from, first link, or any later entry of conversation_ids: the delete's check reads the owner's tasks, and a teammate's task that lists the session is found through entity_conversations, whoever wrote the entry), and a verdict given with tasks.update is read on the team's tasks written since the session began" },
  task_comments: { reason: "task", index: false, write: true, note: "a task comment written from the session" },
  agent_tasks: { reason: "task", index: true, write: true, note: "a schedule or trigger the session made or that injects into it (armed ones: reason schedule), or whose last run it was (patchTask, and the delete's check pages the owner's schedules)" },
  plans: { reason: "plan", index: true, write: true, note: "a plan made from the session or listing it in session_ids" },
  docs: { reason: "doc", index: true, write: true, note: "a doc made from the session (conversation_id) or whose first link it is (first_linked_conversation); any later entry of related_conversation_ids has no index, so the link, writer and entry writes call makePermanent (dispatchHelpers, cliDocWriter, addComment) and the delete's check pages the owner's docs and the team's written since the session began" },
  artifacts: { reason: "page", index: true, write: false, note: "a page published from the session" },
  collab_grants: { reason: "share", index: true, write: false, note: "a collaborator granted access to the session" },
  commits: { reason: "commit", index: true, write: true, note: "a commit linked to the session" },
  pull_request_sessions: { reason: "pull_request", index: true, write: false, note: "a pull request that lists the session" },
  pull_requests: { reason: "pull_request", index: true, write: false, note: "a pull request the session shepherds" },
  task_shepherds: { reason: "task", index: true, write: true, note: "a task the session shepherds (turning it on calls makePermanent, by_conversation finds it)" },
  entity_conversations: { reason: "task", index: true, write: true, note: "a link from a task or plan to the session" },
  projects: { reason: "project", index: true, write: false, note: "a project whose default session this is" },
  decisions: { reason: "decision", index: false, write: true, note: "a decision recorded from the session" },
  code_changes: { reason: "workflow", index: true, write: true, note: "a code change the session ships (by_writer) or asked for (no index: lib/codeChangeWrite calls makePermanent)" },
  code_change_writers: { reason: "commit", index: true, write: true, note: "a code change the session wrote part of" },
  change_notes: { reason: "workflow", index: false, write: true, note: "a note the session left on a code change (lib/changeNotes calls makePermanent)" },
  session_decisions: { reason: "decision", index: true, write: true, note: "a `cast decide` card the session asked, or a card posted on it (approval, priority, areas): decision_inbox, stacks, trial cards, re-explains, grants and teams.decision_areas hold its id. Old rows of the retired status suggested are no trace: they have no inbox row and are purged with the session" },
  chat_messages: { reason: "chat", index: true, write: true, note: "a chat message the session wrote (origin_session_id), or one that mentions, forks or binds it" },
  message_shares: { reason: "share", index: false, write: true, note: "a link that shares one of the session's messages" },
  event_groups: { reason: "task", index: true, write: true, note: "an event group the session was sent to fix (fix_conversation_id: setGroupFix calls makePermanent, by_fix_conversation finds it for a group that went quiet earlier)" },
  project_updates: { reason: "project", index: false, write: true, note: "a project update written from the session" },
  project_update_comments: { reason: "project", index: false, write: true, note: "a comment on a project update written from the session" },
  session_owners: { reason: "teammate", index: true, write: true, note: "an owner row for anyone but the runner: a handoff, a claim, a role seat" },
  session_team_owners: { reason: "teammate", index: true, write: false, note: "a team that owns the session as a whole" },
  conversation_read_grants: { reason: "teammate", index: true, write: true, note: "a person brought in or @mentioned, who can read the session" },
  session_guests: { reason: "teammate", index: true, write: true, note: "a guest of the session's share link" },
  pending_messages: { reason: "message", index: true, write: false, note: "a message the session sent to another session (from_conversation_id), or one queued for it that has not landed" },
};

/** Tables whose rows outlive the session, with the session's id and words taken out of them. */
export const TEMPORARY_SCRUBBED: Record<string, string> = {
  recovery_passes: "Remove the session’s turn and account email while keeping the machine’s other turns.",
  project_memory: "a correction or decision learned across sessions: the id leaves conversation_ids, and a row this session alone supported goes (every row of the workspace, a page at a time)",
  day_timelines: "a day's timeline of events: only this session's events go, and a day that held only this session goes whole. The prose of a shared day stays as written",
  digests: "a day, week or month digest: only this session's events go, and a digest that held only this session goes whole. The prose of a shared digest stays as written",
  view_states: "a person's saved route state for the session (indexed by person first): the row goes",
  patterns: "a pattern extracted from the session (source_conversation_id): the row goes, it is the session's content in other words",
  user_presence: "who has the session open: the pointer (viewing_conversation_id) is cleared, the row and its last_seen stay",
  client_state: "a person's UI state: current_conversation_id is cleared when it names the session, the rest stays",
};

/** Tables with a conversation or session id that the delete leaves alone, and why. */
export const TEMPORARY_KEPT: Record<string, string> = {
  github_push_progress: "how far a large push is recorded: gone with its last page, and a session it names has a commit, which keeps it",
  daemon_logs: "a device's own log lines: metadata.session_id is an id beside a line the daemon wrote, no session content",
  checkouts: "where a checkout stands, as its daemon reported it: asks[].conversation_id is an id and counts, no session content, overwritten by the next report",
  main_reds: "a red main's culprit: payload.culprit_session is a short id inside a CI record of a commit, no session content (a commit is a trace)",
  devices: "a device's auto-switch state: the limit probe's conversation_id is an id beside a status, overwritten by the next probe",
  refresh_secrets: "a person's sign-in: session_id is an authSessions row, no coding session",
  temporary_sessions: "the session's own state row; the delete removes it last, once everything else is gone",
  deleted_sessions: "the tombstone that keeps the session from coming back",
  left_session_ids: "the ids a conversation left, the history the tombstone rule reads: the temporary purge removes its own session's rows (dropLeftIds) and every other conversation's stay",
  anchors: "a role seat: its session is persistent, with anchor_id and standing_role_id set. traceOf counts all three as a trace (reason seat), markTemporary refuses such a session, and adopting one as a seat makes a temporary session permanent (announceSeating)",
  org_roles: "a role's standing session: it carries standing_role_id, a trace like a seat's. A role's previous standing session is a record of a seat that has moved on",
  priorities: "a priority's own session (priorities.session_id): traceOf counts it as a trace (reason priority), markTemporary refuses it, and adopting a session as one makes it permanent (prioritySessions adoptPrioritySession)",
  public_conversations: "directory publishing needs the session's share token (publishToDirectory), and a share token makes it permanent first",
  user_usage_daily: "spend and usage per person, no content: usage_pending is folded into it before the delete",
  account_usage_daily: "spend and usage per account, no content",
  wallet_ledger: "the hosted assistant's spend, no content: billing must still add up",
  permission_rules: "a person's saved approval or deny pattern, kept by person; source_conversation_id only records which session saved it",
  channel_messages: "a person's own texts with codecast's line, kept like their phone's history; conversation_id only records which session a text went to",
  secret_events: "the audit log of a secret's use; it must outlive the session",
  secret_approvals: "a person's approval of a secret for a session: ids and times, no content, and the secret's own audit trail",
  vault_closings: "how far a team's Vault got in closing to its admins: `at.approvals` is an id marking the next approval to look at, no content, and the row goes when the closing is done",
  secret_access_asks: "a request for a secret names the asking session: ids and times, no content",
  secret_uses: "a secret's read count names the session that last used it: ids and times, no content",
  secrets: "a secret's metadata names the session that last used or requested it: ids, no content, and the secret belongs to a person or workspace",
  machine_resources: "what a machine held at its last report: session ids and sizes, overwritten on every report",
  cast_machines: "sessions held until a cloud machine signs in; cleared then",
  users: "phone_handoff: a one-shot pointer that the next handoff overwrites",
  move_rehearsals: "short-lived move scratch (lib/deletionPlans LEFT_OUT)",
  migration_batches: "a batch of session moves between machines: ids and counts, no content",
  live_presence: "who has an artifact open right now: ephemeral",
  env_attempts: "an evaluation run's label: the session id names the run, no session content",
  env_heldout: "an evaluation set's label: the session id names the run, no session content",
  env_heldout_reads: "an evaluation read's label: the session id names the run, no session content",
  app_calls: "a call an app made on a session's behalf: ids, status and sizes, no content",
  thread_reads: "a person's read marker in a thread: ids and times, no content",
  call_stage_pins: "a call's stage pin: ids, and it dies with the huddle",
  call_chat_messages: "a call's own chat, owned by the call, not by the session that spoke in it",
  meeting_bots: "a meeting bot's feed session: the meeting link and status, no session content",
  transcripts: "a call's screen recording names the session it came from: the call owns the recording",
  line_chats: "the team line's chat: a session id inside a message the team wrote",
  org_proposals: "an org proposal's discussion thread: a team record that names the session in the thread",
  initiative_updates: "an initiative update's author session: a team record, written from a team-visible session",
  expectation_proposals: "a proposed expectation names the session it was seen in: a team record, no session content",
  landed_changes: "what landed on a repository: written from a commit that carries the session trailer, and a trailer makes the session permanent",
  ship_passes: "a ship pass lists the commits it landed with their sessions: a commit trace",
  deploys: "a deploy lists the commits it shipped with their sessions: a commit trace",
  team_activity_events: "an event on a team's feed: written only for a commit or a team-visible session",
  change_stories: "a team's change story: names only sessions the team can read (changes.ts teamVisibleInputs), never a private one",
  task_history: "a task's change history: a session that changed a task is in its conversation_ids, a trace",
  page_state: "a published page's state: the page is a trace (artifacts)",
  change_log: "a catch-up record per entity (entity_type conversations): the delete itself writes its delete op, which is what a returning client reads, and the row holds an id and a counter, no content",
  sync_actions: "the sync log's action row (entity_type conversations): ids, an op and a scope key, no content, and the log is the means by which clients learn of the delete",
};
