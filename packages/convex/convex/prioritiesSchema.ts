// Priorities (shared/contracts/priorities.ts): what one person is driving at,
// inferred from their own sessions by a pass that runs after their activity, the
// pass's own record of each run, and the trail of pinned states it reads.
//
// A priority carries `workspace` (the access key) and never spans
// workspaces. Pass runs, pin events and corrections are their owner's alone
// (lib/accessKeys OWNER_ONLY_TABLES).

import { defineTable } from "convex/server";
import { v, type Infer } from "convex/values";
import type { ThreadStateStatus } from "@codecast/shared/contracts";

export const threadStateStatus = v.union(v.literal("working"), v.literal("blocked"), v.literal("done"), v.literal("dormant"));
// The validator and the contract's status list are the same set.
const _statusMatchesContract: ThreadStateStatus = "" as Infer<typeof threadStateStatus>;
const _contractMatchesStatus: Infer<typeof threadStateStatus> = "" as ThreadStateStatus;
void _statusMatchesContract;
void _contractMatchesStatus;

// "session": the priority's own session (shared/contracts/priorities PrioritySetBy), held like the person's.
const setBy = v.union(v.literal("pass"), v.literal("person"), v.literal("session"));

const priorityRef = v.object({
  kind: v.union(v.literal("task"), v.literal("session"), v.literal("pr"), v.literal("commit")),
  id: v.string(),
});

/** A task or plan a priority links, by short id, and who linked it (shared/contracts/priorities PriorityLinkRef). */
export const priorityLinkRef = v.object({
  kind: v.union(v.literal("task"), v.literal("plan")),
  id: v.string(),
  by: v.union(v.literal("pass"), v.literal("person"), v.literal("link")),
});

// A milestone, from before milestones went (pl-1199): nothing writes one, and
// only the priorityStepsToRefs backfill reads it, moving its task refs into
// `refs` and unsetting `steps`. Delete with the field once the backfill has run.
export const priorityStep = v.object({
  key: v.string(),
  title: v.string(),
  title_set_by: v.optional(setBy),
  tier: v.union(v.literal("critical"), v.literal("polish")),
  tier_set_by: setBy,
  refs: v.array(priorityRef),
  done: v.boolean(),
  done_at: v.optional(v.number()),
  // "evidence": a done pin naming it closed it (lib/priorityLinks). The pass keeps it as it keeps the person's.
  done_set_by: v.optional(v.union(v.literal("pass"), v.literal("person"), v.literal("evidence"))),
  /** The person dropped it: kept as a tombstone the pass reads, never shown. */
  dropped: v.optional(v.boolean()),
});

// users.priority_focus (shared/contracts/priorityFocus PriorityFocus).
// The object branch is the one row written before lines were per workspace;
// every reader takes it as All (focusLines), and the first write replaces it.
// Delete that branch once no row holds it.
export const priorityFocusValidator = v.union(
  v.array(v.object({ workspace: v.string(), top: v.number() })),
  v.object({ on: v.boolean(), top: v.number(), always: v.optional(v.array(v.id("priorities"))), never: v.optional(v.array(v.id("priorities"))), unfiled: v.optional(v.boolean()) }),
);

export const priorityTables = {
  priorities: defineTable({
    user_id: v.id("users"),
    workspace: v.string(),
    short_id: v.string(), // "pri-N"
    title: v.string(),
    /** "person" when the person renamed it: the pass never changes its title. */
    title_set_by: v.optional(setBy),
    summary: v.string(),
    /** "evaluating": a session-run priority whose work stopped (shared workStopped), waiting on its session's check of its done condition (shared pathStatus). Open like active, but out of ranking and the active list. */
    status: v.union(v.literal("active"), v.literal("evaluating"), v.literal("done"), v.literal("quiet"), v.literal("set_aside"), v.literal("merged")),
    merged_into: v.optional(v.id("priorities")),
    /** "person" when the person marked it done or merged it, "session" when its priority session marked it done: the pass and its path never change its status. */
    status_set_by: v.optional(setBy),
    /**
     * Rank is relative (shared/contracts/priorities effectivePriorityOrder):
     * `person_pos` is where the person placed it, set only by their move;
     * `ai_rank` is where the pass slotted it, on the same scale, between the
     * placed ones. The pass never writes `person_pos`.
     */
    person_pos: v.optional(v.number()),
    ai_rank: v.optional(v.number()),
    /** The initiative short id ("in-5") it serves, if any. */
    serves: v.optional(v.string()),
    /** The tasks and plans it links. Its sessions are conversations.priority_id. */
    refs: v.optional(v.array(priorityLinkRef)),
    /** Its critical tasks (shared/contracts/priorities criticalPath), a display mark, as lib/priorityLinks settleStatus last read them from its linked tasks. */
    critical_done: v.optional(v.number()),
    critical_total: v.optional(v.number()),
    /** Its work path (shared workPath) as settleStatus last read it: items finished, and items in flight, the baseline a done one reopens against (shared pathStatus). Unset until its first settle under that rule. */
    finished: v.optional(v.number()),
    in_flight: v.optional(v.number()),
    /** Its finished count when the person last restored it (priorityWrite doRestore): only work finished after that finishes it (shared pathStatus). */
    reopened_total: v.optional(v.number()),
    /** Unset by the priorityStepsToRefs backfill; the field goes once it has run (pl-1199). */
    steps: v.optional(v.array(priorityStep)),
    first_seen_at: v.number(),
    last_active_at: v.number(),
    done_at: v.optional(v.number()),
    /** The person closed it without finishing it: done, drawn with an ✕ in the Completed timeline. */
    abandoned: v.optional(v.boolean()),
    /** The person snoozed it: an active priority that keeps its rank and sleeps until then (read-time; the pass leaves its status alone meanwhile). */
    snoozed_until: v.optional(v.number()),
    /** The person hid it from the Completed timeline. */
    archived: v.optional(v.boolean()),
    /** The last write of its words by the pass or its priority session; 0 for one a person created that neither has written yet. Read through priorityWrittenAt, which falls back to `pass_at`. */
    written_at: v.optional(v.number()),
    /** `written_at` under its old name, on rows written before the rename: read only as its fallback. */
    pass_at: v.optional(v.number()),
    /** Its priority session (a conversation): the long-running session that owns it. Unset until one is started. */
    session_id: v.optional(v.id("conversations")),
    /** When its person deleted its session (sessionDelete): the migration never starts it another; its next note does. Cleared when one starts. */
    session_deleted_at: v.optional(v.number()),
    /** Its spine plan: the plan whose goal is its done condition and whose steps are its critical path. */
    plan_id: v.optional(v.id("plans")),
    /** Its done condition, one line, written by its owner or its priority session (`cast priorities set --done-when`). */
    done_when: v.optional(v.string()),
    /** A one-line brief of its goal (`cast priorities set --goal`), at most GOAL_BRIEF_MAX characters: display only; `done_when` is the goal its session judges. */
    goal_brief: v.optional(v.string()),
    /** While evaluating: when its session next checks its done condition (`cast priorities check`); a scheduled wake fires then (prioritySessions.wakeForCheck). Cleared on leaving evaluating. */
    check_at: v.optional(v.number()),
    /** The newest note its priority session has read in `cast priorities show`: `show` lists the notes after it. */
    notes_seen_at: v.optional(v.number()),
    /** How many sessions it holds (conversations.priority_id), kept by the pass as it maps them. */
    session_count: v.optional(v.number()),
    /** The count passed SESSION_COUNT_CAP: it is kept by the moves, not counted. */
    session_count_capped: v.optional(v.boolean()),
    /**
     * It lost a session that left its workspace or was deleted, so its title
     * and summary may tell of work a teammate may no longer see: hidden from
     * teammates until the pass writes them again (priorityPassRun applyPlan).
     */
    needs_rewrite: v.optional(v.boolean()),
    /** No longer written; unset by the priorityStepsToRefs backfill, and the field goes once it has run (pl-1199). */
    step_key_max: v.optional(v.number()),
    // The call this priority was pulled from (a transcripts row). Set by `cast
    // priorities create --from-call`.
    from_call: v.optional(v.id("transcripts")),
    // The call action items the pass said this priority takes up, oldest
    // first: the item's words as the call's summary wrote them. Appended by
    // each pass that cites one, carried over on a merge, capped at
    // CALL_ITEMS_MAX (priorityPassRun writePlan). The calls page reads them to
    // show what each call became on whose list.
    call_items: v.optional(v.array(v.object({ call: v.id("transcripts"), item: v.string(), at: v.number() }))),
    // The web's key for a priority a person made there (priorities.create): its
    // optimistic row carries it until the real row supersedes it, and a retried
    // create finds the row it already made.
    client_key: v.optional(v.string()),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_user_workspace_status", ["user_id", "workspace", "status"])
    // One person's active priorities in a workspace, the group every rank read orders (lib/priorityGroup).
    .index("by_user_workspace_status_active", ["user_id", "workspace", "status", "last_active_at"])
    .index("by_workspace_status", ["workspace", "status"])
    .index("by_status", ["status", "done_at"])
    // Newest first where recency decides what is read: one person's priorities
    // (the pass, the sweep's stray probe) and a workspace's by status (lists).
    .index("by_user_workspace_active", ["user_id", "workspace", "last_active_at"])
    .index("by_workspace_status_active", ["workspace", "status", "last_active_at"])
    .index("by_user_workspace_rewrite", ["user_id", "workspace", "needs_rewrite"])
    .index("by_short_id", ["short_id"]),

  // One run of the pass for one (person, workspace). A run reserves its row as
  // "running" before it asks the model (one at a time per pair; a reservation
  // older than 15 minutes is dead) and settles it when it ends. `cursor_at` is
  // the newest input it read, so the next run reads only what came after.
  priority_pass_runs: defineTable({
    user_id: v.id("users"),
    workspace: v.string(),
    started_at: v.number(),
    finished_at: v.number(),
    status: v.union(v.literal("ok"), v.literal("error"), v.literal("skipped"), v.literal("running")),
    cursor_at: v.number(),
    model: v.string(),
    cost_usd: v.optional(v.number()),
    counts: v.object({ created: v.number(), updated: v.number(), merged: v.number(), mapped_sessions: v.number(), new_tasks: v.optional(v.number()) }),
    error: v.optional(v.string()),
    /** An error that will happen again on the same input (an unreadable reply, a prompt the call refuses): enough of them step the cursor past it. */
    repeats: v.optional(v.boolean()),
    /** A run of the pair's first catch-up: spent from PRIORITY_PASS_FIRST_USD, never from the daily ceiling. */
    catch_up: v.optional(v.boolean()),
    /** A call listener's run: the call it listened to. One per call and person, however often the call's summary lands. */
    transcript_id: v.optional(v.id("transcripts")),
    /** A call listener's run: what of its reply was not written, and why (lib/priorityListener parseListenerOutput, applyListen). */
    dropped: v.optional(v.array(v.string())),
    /** A call listener's ok run: the priorities it noted the call on and the ones it started, by short id (the /priorities live line). */
    listened: v.optional(v.object({ noted: v.array(v.string()), started: v.array(v.string()) })),
  })
    .index("by_user_workspace_started", ["user_id", "workspace", "started_at"])
    // Whether the listener already ran on a call for a person (priorityListener reserveListen).
    .index("by_transcript_user", ["transcript_id", "user_id"])
    // A pair's ok runs, newest first (priorityCardPost).
    .index("by_user_workspace_status", ["user_id", "workspace", "status"])
    // Whether a pair has finished an ok pass (priorityPassRun hasOkRun): one indexed read past any number of listener runs (transcript_id set).
    .index("by_user_workspace_status_transcript", ["user_id", "workspace", "status", "transcript_id"]),

  // A session a pass read and left with no priority (priorityPassRun
  // applyPlan), for the next passes' list of recent unfiled sessions
  // (priorityPassInputs): one row per session, as of the last pass that read
  // it, dropped once it is filed and pruned past PRIORITY_PASS_CAPS.unfiled_days.
  priority_unfiled: defineTable({
    user_id: v.id("users"),
    workspace: v.string(),
    conversation_id: v.id("conversations"),
    /** The session's last activity the pass read. */
    at: v.number(),
    title: v.string(),
    /** Its pin, else the last thing the person typed, else its opening prompt, as that pass read it. */
    gist: v.string(),
  })
    .index("by_user_workspace_at", ["user_id", "workspace", "at"])
    .index("by_conversation", ["conversation_id"]),

  // The one pending pass of a (person, workspace) that the daily pass or a
  // correction asked for (lib/priorityPassSchedule.ts). `token` names the job that owns it (a
  // fire holding another stands down) and is cleared when the pass starts;
  // `since` is when the burst it waits on began.
  priority_pass_schedules: defineTable({
    user_id: v.id("users"),
    workspace: v.string(),
    due_at: v.number(),
    since: v.optional(v.number()),
    token: v.optional(v.number()),
  }).index("by_user_workspace", ["user_id", "workspace"]),

  // One ask of the per-session classifier (priorityClassifier.ts): written
  // "pending" when it is asked (the person's first message in a session, then
  // a message, title or pin while it is unfiled, or a re-run after a new
  // priority), settled with what it chose. No
  // content: the choice, its cost and, while pending, the worst case it holds
  // against the pair's daily cap.
  priority_classifications: defineTable({
    user_id: v.id("users"),
    workspace: v.string(),
    conversation_id: v.id("conversations"),
    at: v.number(),
    /** What asked: a message the person typed, its title or a pin (the first, then each while unfiled), or a re-run after a new priority or milestone. */
    trigger: v.union(v.literal("message"), v.literal("title"), v.literal("pin"), v.literal("rerun")),
    status: v.union(v.literal("pending"), v.literal("placed"), v.literal("new"), v.literal("skipped"), v.literal("error")),
    model: v.string(),
    held_usd: v.number(),
    cost_usd: v.optional(v.number()),
    priority_id: v.optional(v.id("priorities")),
    /** The milestone an ask before milestones went chose; no longer written (pl-1199). */
    step_key: v.optional(v.string()),
    error: v.optional(v.string()),
  })
    .index("by_user_workspace_at", ["user_id", "workspace", "at"])
    .index("by_conversation_at", ["conversation_id", "at"]),

  // A milestone's recheck, from before milestones went (pl-1199): nothing
  // writes or reads one. The table stays so its rows remain reachable by a
  // team's deletion (lib/deletionPlans); delete it once they are purged.
  priority_rechecks: defineTable({
    user_id: v.id("users"),
    workspace: v.string(),
    priority_id: v.id("priorities"),
    step_key: v.string(),
    status: v.union(v.literal("pending"), v.literal("running"), v.literal("done"), v.literal("not_done"), v.literal("skipped"), v.literal("error")),
    first_at: v.number(),
    due_at: v.number(),
    ran_at: v.optional(v.number()),
    /** What asked, newest last: a pull request merging, a deploy going live, a done pin. */
    events: v.array(v.object({ kind: v.union(v.literal("pr_merged"), v.literal("shipped"), v.literal("done_pin")), at: v.number(), ref: v.optional(v.string()) })),
    model: v.string(),
    held_usd: v.number(),
    cost_usd: v.optional(v.number()),
    reason: v.optional(v.string()),
    error: v.optional(v.string()),
  })
    // A team's deletion (lib/deletionPlans) reaches its rows by workspace.
    .index("by_workspace", ["workspace"]),

  // A note to a priority's session (lib/priorityNotes), the one channel every
  // caller uses to tell a priority something: the person's own sessions, the
  // call listener, and settleStatus. The session reads them at its next look;
  // `wake` asks it to look now. `owner` is the priority's owner, and notes are
  // theirs alone. `source_line` is stamped by the server, never the caller:
  // the source session's latest line from the person, or the call line.
  priority_notes: defineTable({
    priority_id: v.id("priorities"),
    owner: v.id("users"),
    text: v.string(),
    wake: v.boolean(),
    source_conversation_id: v.optional(v.id("conversations")),
    source_line: v.optional(v.string()),
    source_kind: v.union(v.literal("session"), v.literal("listener"), v.literal("settle")),
    /** The call a listener note copied its lines from: a deletion of the call reaches the note (lib/deletionPlans). */
    source_transcript_id: v.optional(v.id("transcripts")),
    created_at: v.number(),
  })
    .index("by_priority_created", ["priority_id", "created_at"])
    // An account's deletion reaches its notes by owner (accountDelete).
    .index("by_owner_created", ["owner", "created_at"])
    // A regulated delete of a session reaches the notes it told, with the line copied from it (lib/deletionPlans).
    .index("by_source_conversation", ["source_conversation_id"])
    // A regulated delete of a call reaches the listener notes that copied its lines (lib/deletionPlans).
    .index("by_source_transcript", ["source_transcript_id"]),

  // A priority's progress, one row per event, never edited
  // (lib/priorityProgress): its session's estimate of how far along it is
  // toward its done condition, and each change of that condition, which
  // resets the estimate. Written only by `cast priorities set`. `owner` is
  // the priority's owner (moved with it on a pass, reached by an account's
  // deletion).
  priority_progress: defineTable({
    priority_id: v.id("priorities"),
    owner: v.id("users"),
    kind: v.union(v.literal("estimate"), v.literal("goal")),
    /** An estimate: the percent of the way to its done condition, how sure its session is, and one line on what is done and what is left. */
    pct: v.optional(v.number()),
    confidence: v.optional(v.union(v.literal("low"), v.literal("medium"), v.literal("high"))),
    basis: v.optional(v.string()),
    /** A goal change: the done condition it changed to, unset when it was cleared. */
    done_when: v.optional(v.string()),
    created_at: v.number(),
  })
    .index("by_priority_created", ["priority_id", "created_at"])
    // An account's deletion reaches its rows by owner (accountDelete).
    .index("by_owner_created", ["owner", "created_at"]),

  // What the person told the pass about one of their priorities, in their
  // words. Every later pass in its workspace reads
  // it until the person deletes it; the first that succeeds after reading it
  // marks it applied, with the window that run read (`applied_window`, so a
  // scorer can replay it through evalPass). `snapshot` freezes the priority
  // as the person saw it when they wrote it: with the text, an eval case
  // (priorities exportCases).
  priority_corrections: defineTable({
    user_id: v.id("users"),
    workspace: v.string(),
    priority_id: v.id("priorities"),
    /** The milestone a correction written before milestones went was about; no longer written (pl-1199). */
    step_key: v.optional(v.string()),
    text: v.string(),
    status: v.union(v.literal("pending"), v.literal("applied")),
    created_at: v.number(),
    applied_at: v.optional(v.number()),
    applied_window: v.optional(v.object({ from: v.number(), to: v.number() })),
    snapshot: v.object({ short_id: v.string(), title: v.string(), summary: v.string(), status: v.string(), steps: v.optional(v.array(priorityStep)), refs: v.optional(v.array(priorityLinkRef)) }),
    /** The writer's own key for this correction: a retried write (the web outbox re-drives it until acknowledged) stores it once. */
    client_key: v.optional(v.string()),
    /** The person deleted it: no pass, list, pending mark or eval export (priorities exportCases) reads it again. */
    deleted_at: v.optional(v.number()),
    /** Turned applied without a pass reading it (older than any prompt holds, or its priority gone): not an eval case. */
    superseded: v.optional(v.boolean()),
  })
    .index("by_user_client_key", ["user_id", "client_key"])
    .index("by_user_workspace_created", ["user_id", "workspace", "created_at"])
    .index("by_priority_created", ["priority_id", "created_at"])
    .index("by_priority_status", ["priority_id", "status"])
    .index("by_workspace", ["workspace"])
    .index("by_user_workspace_status", ["user_id", "workspace", "status"])
    .index("by_applied", ["applied_at"]),

  // Every `cast state` write (conversations.performSetThreadState), kept
  // because the conversation's own pin holds only the latest. Pruned after 30
  // days (threadStateEvents.prune).
  thread_state_events: defineTable({
    conversation_id: v.id("conversations"),
    /** The conversation's runner (conv.user_id). Whether a second-party owner's
     *  sessions also feed their priorities is not decided yet. */
    user_id: v.id("users"),
    at: v.number(),
    text: v.string(),
    status: threadStateStatus,
    /** `cast state --serves pri-N`: the agent's word on what the session serves. The pass reads it as a hint; nothing links by it. Older rows may hold a milestone suffix ("pri-N/sK"). */
    serves: v.optional(v.string()),
  })
    .index("by_conversation_at", ["conversation_id", "at"])
    .index("by_user_at", ["user_id", "at"])
    .index("by_at", ["at"]),
};
