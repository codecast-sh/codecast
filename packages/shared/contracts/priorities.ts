// Priorities (design doc s97c8407b2g6brbrbf6mz93n298jxjn0): what one person is
// driving at, inferred from their own sessions by a pass that follows their
// work. A priority is a lens over existing work, not work itself: it points up
// to at most one company goal (`serves`, an initiative) and down at one flat
// list of work: its sessions (conversations.priority_id) and the tasks and
// plans it links (`refs`). One level only, and never across workspaces. Its
// critical path is its linked tasks of priority urgent or high (criticalPath):
// it is done once it has one and every one is done. The person's own settings
// always win over the pass, enforced where the pass writes (priorityPassRun
// applyPlan): a placed rank; a priority's set aside, done and merge; a
// session's move and "not this". The person's corrections are read by every
// later pass.

/**
 * A `cast state --serves` hint, "pri-N" (any case), normalized; null when it
 * is not one. "pri-N/sK", which named a milestone before milestones went, is
 * still accepted from older agents and CLIs, its suffix dropped. The pass
 * reads it as a hint and nothing links by it.
 */
export function parseServesHint(raw: string): string | null {
  const m = /^(pri-\d+)(\/s\d+)?$/.exec(raw.trim().toLowerCase());
  return m ? m[1] : null;
}

/** What a milestone verb answers now that milestones are gone (convex's deploy aliases for older CLIs and open tabs). */
export const MILESTONES_GONE = "priorities no longer have milestones: a priority is its sessions, tasks and plans, and its high and urgent tasks are its critical path";

/**
 * "evaluating": a session-run priority whose critical path is complete, waiting
 * on its session's check of its done condition (pathStatus). It is open like an
 * active one (isOpenPriority) but out of ranking and the active list.
 */
export type PriorityStatus = "active" | "evaluating" | "done" | "quiet" | "set_aside" | "merged";
export const PRIORITY_STATUSES: PriorityStatus[] = ["active", "evaluating", "done", "quiet", "set_aside", "merged"];

/** Open: still being worked or judged, so it takes notes, tells, routing, filing and its session's wakes. Active or evaluating. */
export const isOpenPriority = (p: { status: string }): boolean => p.status === "active" || p.status === "evaluating";

/** The longest goal brief (`cast priorities set --goal`), in characters. */
export const GOAL_BRIEF_MAX = 100;

/** How sure its session is of a progress estimate. */
export const PROGRESS_CONFIDENCES = ["low", "medium", "high"] as const;
export type PriorityProgressConfidence = (typeof PROGRESS_CONFIDENCES)[number];
/** The longest basis line of a progress estimate, in characters. */
export const PROGRESS_BASIS_MAX = 200;
/**
 * Its session's estimate of how far along it is toward its done condition
 * (`cast priorities set --progress`): the percent of the way there, how sure
 * it is, one line on what is done and what is left, and when it was set.
 */
export type PriorityProgress = { pct: number; confidence: PriorityProgressConfidence; basis: string; at: number };

/**
 * One event of a priority's progress, oldest first in `progress_history`: an
 * estimate, or a change of its done condition (`done_when`, null when it was
 * cleared), which resets the estimate: none holds until the next one.
 */
export type PriorityProgressEvent =
  | ({ kind: "estimate" } & PriorityProgress)
  | { kind: "goal"; at: number; done_when: string | null };

/**
 * How far it moved between `since` and `until`, in percentage points: the sum,
 * over each stretch under one done condition, of its last estimate by `until`
 * less its baseline, the last estimate at or before `since` (what progressAsOf
 * reads then) or, for a stretch that began after it, that stretch's first
 * estimate. So an estimate made against a
 * new done condition moves nothing by itself (a goal change never earns
 * progress), and work before a goal change that day still counts.
 */
export function progressMovement(history: readonly PriorityProgressEvent[], since: number, until: number = Infinity): number {
  let moved = 0;
  let base: number | null = null;
  let last: number | null = null;
  for (const e of history) {
    if (e.at > until) break;
    if (e.kind === "goal") {
      if (base != null && last != null) moved += last - base;
      base = last = null;
      continue;
    }
    if (e.at <= since || base == null) base = e.pct;
    last = e.pct;
  }
  if (base != null && last != null) moved += last - base;
  return moved;
}

/** Its percent in a word: "45%", "~45%" when its session is unsure of it. */
export const progressWord = (p: Pick<PriorityProgress, "pct" | "confidence">): string => `${p.confidence === "low" ? "~" : ""}${p.pct}%`;

/**
 * One History entry. An estimate says what it moved from: the estimate before
 * it (`from`), or, as the first against a goal that replaced an estimated one,
 * nothing (`afterGoal`). A goal change says the estimate it reset (`resetFrom`), if one held.
 */
export type ProgressEntry =
  | { kind: "estimate"; event: Extract<PriorityProgressEvent, { kind: "estimate" }>; from: number | null; afterGoal: boolean }
  | { kind: "goal"; event: Extract<PriorityProgressEvent, { kind: "goal" }>; resetFrom: number | null };

/** Its events (oldest first) as History entries, in the same order: the page's History on both apps, and `cast priorities show`. */
export function progressEntries(history: readonly PriorityProgressEvent[]): ProgressEntry[] {
  let estimated = false;
  return history.map((e, i): ProgressEntry => {
    const prev = history[i - 1];
    // "First against the new goal" only once an earlier goal had an estimate: the first estimate ever is just the first.
    const out: ProgressEntry = e.kind === "estimate"
      ? { kind: "estimate", event: e, from: prev?.kind === "estimate" ? prev.pct : null, afterGoal: prev?.kind === "goal" && estimated }
      : { kind: "goal", event: e, resetFrom: prev?.kind === "estimate" ? prev.pct : null };
    if (e.kind === "estimate") estimated = true;
    return out;
  });
}

/** Whether its estimate was reset by a goal change no estimate has followed yet. */
export function progressReset(history: readonly PriorityProgressEvent[]): boolean {
  return history.at(-1)?.kind === "goal" && history.some((e) => e.kind === "estimate");
}

/** Its percent as of `at`: the newest event at or before it, when that is an estimate; null before any, or after a goal change no estimate followed. */
export function progressAsOf(history: readonly PriorityProgressEvent[], at: number): number | null {
  let pct: number | null = null;
  for (const e of history) {
    if (e.at > at) break;
    pct = e.kind === "estimate" ? e.pct : null;
  }
  return pct;
}

/** A milestone's tier, from before milestones went (pl-1199): read only by the priorityStepsToRefs backfill. */
export type PriorityStepTier = "critical" | "polish";

/**
 * Who last decided a field the person can also set. The pass never overwrites
 * "person"; "session" is the priority's own session (a done it marked), held
 * the same way: neither the pass nor the path moves it (personHeld, pathStatus).
 */
export type PrioritySetBy = "pass" | "person" | "session";

/** A status the pass and the path leave alone: set by the person or by the priority's own session. */
export const heldSetBy = (by: string | null | undefined): boolean => by === "person" || by === "session";

/** The experiment that gives one person priority sessions (users.experiments): one long-running session owns each of their priorities. */
export const PRIORITY_SESSIONS_EXPERIMENT = "priority_sessions";

/**
 * What the person's own done replaced, which its undo puts back: a
 * priority's status, who held it, its place, and its snooze when it was
 * sleeping (convex priorities.undoDone).
 */
export type PriorDone = { status: "active" | "evaluating" | "quiet" | "set_aside"; status_set_by?: PrioritySetBy; person_pos?: number; ai_rank?: number; snoozed_until?: number };

export type PriorityRankSource = "person" | "ai";

/** What a priority links (prioritiesSchema `refs`): a task or a plan, by short id ("ct-12", "pl-3"). */
export type PriorityLinkKind = "task" | "plan";
/** Who linked it: the pass, the person, or a known link (`cast task create --under pri-N`). */
export type PriorityLinkBy = "pass" | "person" | "link";
export type PriorityLinkRef = { kind: PriorityLinkKind; id: string; by: PriorityLinkBy };

/** A milestone's ref, from before milestones went (pl-1199): read only by the priorityStepsToRefs backfill. */
export type PriorityRefKind = "task" | "session" | "pr" | "commit";
/**
 * task: a task short id ("ct-123"); session: a conversation short id or _id;
 * pr: "owner/repo#N"; commit: "owner/repo@sha".
 */
export type PriorityRef = { kind: PriorityRefKind; id: string };

/** A milestone (stored as a step), from before milestones went (pl-1199): nothing writes one; the priorityStepsToRefs backfill moves its task refs into `refs`. */
export type PriorityStep = {
  /** Stable within its priority across passes ("s1", "s2", …). */
  key: string;
  title: string;
  /** "person" once the person renamed it. */
  title_set_by?: PrioritySetBy;
  tier: PriorityStepTier;
  tier_set_by: PrioritySetBy;
  refs: PriorityRef[];
  /** Computed: every referenced task done; with no task, judged by the pass from its sessions and PRs. The person's call, once made, stands. */
  done: boolean;
  done_at?: number;
  /** "person" once the person marked it done or not done; "evidence" once a done pin naming it closed it. The pass changes neither. */
  done_set_by?: PrioritySetBy | "evidence";
  /**
   * The person dropped it: a tombstone kept in the row so the pass neither
   * proposes it again nor adds a new one repeating its title (the same words,
   * lib/priorityPass repeatsDropped; a paraphrase is left to the prompt).
   * Reads never return a dropped milestone.
   */
  dropped?: boolean;
};

/** The shape a pass may propose for one priority. Ids it did not mint are existing priorities' short ids. */
export type PriorityProposal = {
  /** An existing priority's short id ("pri-12") to update, or absent to create one. */
  short_id?: string;
  title: string;
  /** One plain line on where it stands now. */
  summary: string;
  status: Exclude<PriorityStatus, "merged">;
  /** Short ids of existing priorities this one absorbs (they become status "merged"). */
  merges?: string[];
  /** An initiative short id ("in-5") it serves, or null for maintenance, workflow or personal work. */
  serves: string | null;
  /** Proposed position among the person's active priorities (1 = first); a priority the person placed keeps its place whatever this says. */
  rank: number;
  /** Session ids the pass maps to this priority. */
  sessions: string[];
  /** Tasks that are part of its result, by short id: critical ones are the 80/20 that lands it. Critical is the task's own priority urgent or high (isCriticalTask): the pass lifts one to high or lowers one to medium, unless a person chose it. */
  tasks: Array<{ id: string; critical: boolean }>;
  /** Plans whose work is part of its result, by short id. */
  plans: string[];
  /** Work toward the result no task holds yet: created as tasks for the person (at most PRIORITY_NEW_TASKS_MAX a pass). */
  new_tasks: Array<{ title: string; critical: boolean }>;
  /** Asked only behind the priority cards experiment: excerpts copied verbatim from what the person typed (or a call's action item) that justify the change. */
  why?: string[];
  /** Ids of the call action items it takes up, as the prompt showed them ("cl-12.3"). */
  calls?: string[];
};

/** The most tasks one pass creates on one priority. */
export const PRIORITY_NEW_TASKS_MAX = 3;

/** One call action item a priority takes up: the call (a short id in a pass, a transcript id on a list row) and the item as the call's summary wrote it. */
export type PriorityCallItem = { call: string; item: string };

export type PriorityPassOutput = {
  priorities: PriorityProposal[];
  /** Sessions that belong to no priority: standing roles (recurring duties) and one-offs. */
  unassigned: Array<{ session: string; kind: "standing" | "one_off" }>;
};

/** The pinned-state line a mapped session shows. */
export type PriorityPinLine = {
  short_id: string;
  title: string;
  rank: number | null;
  critical_done: number;
  critical_total: number;
  /** The priority's own plan (its spine), when it has one: a session bound to that plan shows this line in place of a plan chip. */
  plan_id?: string | null;
};

/** How long after a call ended the /priorities live line names it. */
export const CALL_LINE_WINDOW_MS = 12 * 3600_000;

/**
 * The /priorities live line: the viewer's newest ended call whose summary
 * feeds their priorities (priorities.callLine). `until` is when it stops
 * waiting to reach them (null: it is not waiting); `heard` is what the call
 * listener did with it, for a person it listens for, once its run is ok.
 */
export type PriorityCallLine = {
  /** `team_id`: the call's team, whose folder Discuss opens the composer in (absent from a backend before it). */
  call: { _id: string; short_id?: string; title?: string; room_key: string; started_at: number; participants?: Array<{ id: string; name: string }>; team_id?: string };
  ended_at: number;
  until: number | null;
  heard: { noted: string[]; started: string[] } | null;
};

/** One run of a call's lines on a priority's page: consecutive lines by one speaker, as the listener routed them. */
export type PriorityCallQuote = { from_seq: number; to_seq: number; speaker: string; mine: boolean; text: string };

/** What a priority's session sent another session after it read a call's note: a message (`cast send`) or a session it started. */
export type PriorityCallSend = { kind: "send" | "spawn"; session: string; title: string; text: string; at: number };

/**
 * A call that changed a priority, for its page's History (priorities.show, its
 * owner only): the call's lines the listener routed to it, the note its
 * session got, and what the session sent other sessions in the hours after it
 * read the note, until the next note came. Newest first.
 */
export type PriorityCallEntry = {
  /** The call's reference for links ("cl-286", or its id before short ids). */
  call: string;
  title: string;
  /** When the call reached the priority. */
  at: number;
  /** The call started this priority, rather than adding to one that stood. */
  started: boolean;
  quotes: PriorityCallQuote[];
  /** The priority's session the note went to, and whether it has read it yet. */
  told: { session: string; read: boolean } | null;
  then: PriorityCallSend[];
};

/** Where a push went on one deploy target: live there (the deploy that first carried it), going out, failed, rolled back or waiting. */
export type PriorityShipTarget = {
  target: string;
  state: "live" | "going_out" | "queued" | "failed" | "rolled_back" | "waiting";
  /** The deploy that carried it (live, rolled back), is taking it (going out, queued) or failed with it. */
  deploy: { short_id: string; at: number; version?: string } | null;
};

/**
 * One push to main of one of a priority's sessions' work (priorityShips.forPriority), for its page's History: that
 * session's commits in the push, said by the first one's subject, and where they went. A push that reaches none of its
 * repository's deploy targets is left out; a repository with no targets has `targets` empty, the push on main.
 */
export type PriorityShip = {
  /** The session's id and the push's head: unique on the page. */
  key: string;
  session: { id: string; short_id: string; title: string };
  /** When the push reached main. */
  at: number;
  subject: string;
  commits: number;
  repository: string;
  targets: PriorityShipTarget[];
};

/** A priority's pushes, newest first; `cut` when older ones were left out (PRIORITY_SHIPS_MAX). */
export type PriorityShips = { _id: string; short_id: string; ships: PriorityShip[]; cut: boolean };

/** The most pushes a priority's page shows: past it, "Earlier changes not shown". */
export const PRIORITY_SHIPS_MAX = 200;

// ── Critical tasks: linked tasks of priority urgent or high (a mark, never a status) ──

/** What the critical marks and the work path read of a linked task. */
export type PathTask = { priority: string; status: string; closed_at?: number | null; updated_at: number };

/** A critical task: priority urgent or high, and not dropped (canceled). The lists mark, filter and sort by it; a priority's status never reads it. */
export const isCriticalTask = (t: Pick<PathTask, "priority" | "status">): boolean => (t.priority === "urgent" || t.priority === "high") && t.status !== "dropped";

export type CriticalPath = {
  done: number;
  total: number;
};

/** How many of a priority's linked tasks (each once) are critical, and how many of those are done: display counts. */
export function criticalPath(tasks: readonly Pick<PathTask, "priority" | "status">[]): CriticalPath {
  const critical = tasks.filter(isCriticalTask);
  return { done: critical.filter((t) => t.status === "done").length, total: critical.length };
}

// ── The work path: whether a priority's linked work has stopped ──

/** A linked task in flight: started and not finished. An unstarted one is left to whoever judges the goal. */
export const taskInFlight = (status: string): boolean => status === "in_progress" || status === "in_review";

/** A linked session in flight: working, waiting on a person, or parked on a machine wake. */
export const sessionInFlight = (state: PrioritySessionState): boolean => state === "working" || state === "needs_you" || state === "dormant";

/** A linked session that finished: it declared done, or was killed. An idle one (no verdict) neither finished nor blocks. */
export const sessionFinished = (state: PrioritySessionState): boolean => state === "done" || state === "killed";

/** A linked session as the work path reads it: its state, and when it last moved. */
export type PathSession = { state: PrioritySessionState; at: number };

export type WorkPath = {
  /** Linked tasks done and linked sessions finished. */
  finished: number;
  /** Linked tasks and sessions in flight. */
  in_flight: number;
  /** When its work stopped: the latest finish among its items; null while any is in flight or none finished. */
  finished_at: number | null;
};

/**
 * A priority's work path over its linked tasks (each once) and its mapped
 * sessions (its own priority session left out by the caller): how many items
 * finished and how many are in flight. Unstarted and dropped tasks and idle
 * sessions count as neither. Task tiers play no part.
 */
export function workPath(tasks: readonly PathTask[], sessions: readonly PathSession[]): WorkPath {
  const doneTasks = tasks.filter((t) => t.status === "done");
  const doneSessions = sessions.filter((s) => sessionFinished(s.state));
  const finished = doneTasks.length + doneSessions.length;
  const in_flight = tasks.filter((t) => taskInFlight(t.status)).length + sessions.filter((s) => sessionInFlight(s.state)).length;
  const stopped = finished > 0 && in_flight === 0;
  const finished_at = stopped ? Math.max(...doneTasks.map((t) => t.closed_at ?? t.updated_at), ...doneSessions.map((s) => s.at)) : null;
  return { finished, in_flight, finished_at };
}

/** Its work has stopped: at least one item finished and none in flight. */
export const workStopped = (path: Pick<WorkPath, "finished" | "in_flight">): boolean => path.finished > 0 && path.in_flight === 0;

/** A priority the person set aside, marked done or closed themselves (or its priority session marked done), or hid from the timeline once done: the pass links nothing new to it, merges nothing into it, makes no task for it and re-tiers none of its tasks. One they reopened is theirs to have worked on: not held. */
export const personHeld = (p: { status: string; status_set_by?: string | null; archived?: boolean | null }): boolean =>
  p.status === "set_aside" || (p.status === "done" && (heldSetBy(p.status_set_by) || !!p.archived));

/**
 * The status a priority's work path gives it. Its work stops (workStopped: at
 * least one linked item finished, none in flight) and it leaves active: to
 * evaluating when its priority session runs it (`sessionRun`: its owner has
 * priority sessions and it has its session; the session is told and judges
 * the goal), else straight to done. An evaluating one goes back to active as
 * soon as anything is in flight again. A done one goes back to active only
 * once more is in flight than when it last settled (`in_flight`); one that
 * never stored it takes what it has now as that baseline, so nothing reopens
 * on its first settle under this rule. Null when the status stands: set
 * aside, merged, hidden from the timeline, a done or evaluating its priority
 * session set, or the person's own: their done or close always; their
 * reopening (a restore from done) until work since finishes it, its work
 * stopped with more finished than when they restored it (`reopened_total`).
 * A person's active one with no `reopened_total` (a restore before restores
 * kept one) is the path's. An evaluating one that is no longer session-run
 * has nobody to judge it, so it is done or active by its path. The server
 * writes it (convex lib/priorityLinks settleStatus); the web lays it over
 * live task rows (web lib/priorityLive).
 */
export function pathStatus(
  p: { status: string; status_set_by?: string | null; archived?: boolean | null; in_flight?: number | null; reopened_total?: number | null },
  path: Pick<WorkPath, "finished" | "in_flight">,
  opts: { sessionRun?: boolean; asleep?: boolean } = {},
): "done" | "active" | "evaluating" | null {
  if (p.status === "set_aside" || p.status === "merged" || p.archived) return null;
  // One the person put to sleep keeps its status until it wakes: its work stopped because they said not now.
  if (opts.asleep && p.status === "active") return null;
  const stopped = workStopped(path);
  if (opts.sessionRun) {
    if (p.status === "active" && stopped) return "evaluating";
    if (p.status === "evaluating" && !stopped) return "active";
    return null;
  }
  if (p.status === "evaluating") return stopped ? "done" : "active";
  if (p.status_set_by === "session") return null;
  const legacyRestore = p.status === "active" && p.reopened_total == null;
  if (p.status_set_by === "person" && !legacyRestore) return p.status === "active" && stopped && path.finished > (p.reopened_total ?? Infinity) ? "done" : null;
  if (stopped) return p.status === "done" ? null : "done";
  if (p.status !== "done" || p.in_flight == null) return null;
  return path.in_flight > p.in_flight ? "active" : null;
}

// ── What the priorities API returns (convex/priorities.ts) ──

/** A session mapped to a priority, as the reader may open it. */
export type PrioritySession = {
  short_id: string;
  title: string;
  /** The person moved it here: the pass never moves it. */
  set_by_person?: boolean;
};

/**
 * Where an item sorts on its priority, in this order: needs you, working,
 * idle, delivered, an unstarted task, done. The server reads a session off its
 * conversation alone (no liveness), so it never says "working" or
 * "delivered"; a client holding the session's inbox row lays the inbox's own
 * verdict over it. Delivered is a session the inbox files under Done
 * (finished, its result not yet read): still the person's to look at, so it
 * stays open. Only a session that left the inbox (closed, dismissed) is done.
 */
export type PriorityItemState = "needs_you" | "working" | "idle" | "delivered" | "unstarted" | "done";

type PriorityItemBase = {
  /** The row's id: a conversation, task or plan _id. */
  id: string;
  short_id: string;
  title: string;
  state: PriorityItemState;
  /** Its last activity, to the 10 minutes (a heartbeat leaves the list's answer as it was). */
  last_active_at: number;
};

/**
 * A session on the priority: one mapped to it, or the live session that owns
 * one of its tasks (the one `cast task start` bound) or is bound to one of its
 * plans, which then stands for that task or plan (`task`, `plan`).
 */
export type PrioritySessionItem = PriorityItemBase & {
  kind: "session";
  session_state: PrioritySessionState;
  /** Closed after its work was done (its last pin or settle verdict said done): its line draws a green check, not Closed's ✕. */
  finished?: true;
  /** The viewer's own (or co-owned). */
  mine: boolean;
  /** The viewer started it (its user_id): they may say Not this priority of it (priorityWrite doSessionNotThis). */
  started_by_viewer: boolean;
  /** The checkout it ran in (a worktree folded to its repository; none for home or a temp folder), sent only to who started it, never for one filed from another workspace: New session on the priority opens there (web lib/priorityStartFolder). */
  folder?: string;
  /** The person moved it here: the pass never moves it. */
  set_by_person?: boolean;
  /** The linked task it owns, which it stands for ("ct-12"). */
  task?: string;
  /** That task's status and priority, as the critical path read them: a client lays its own task row over them (web lib/priorityLive). */
  task_status?: string;
  task_priority?: string;
  /** The linked plan it is bound to, which it stands for ("pl-3"). */
  plan?: string;
};

export type PriorityTaskItem = PriorityItemBase & {
  kind: "task";
  /** Its status category (shared/tasks/statuses). */
  status: string;
  priority: string;
  /** On the critical path (isCriticalTask). */
  critical: boolean;
  /** When it was made: its row says how long ago. */
  created_at: number;
  /** When it closed (done or dropped): its day on the Completed timeline. Absent from rows cached before it was sent: they fall back to last_active_at, its last update. */
  closed_at?: number | null;
  by: PriorityLinkBy;
};

export type PriorityPlanItem = PriorityItemBase & {
  kind: "plan";
  status: string;
  done: number;
  total: number;
  by: PriorityLinkBy;
};

/** One row of a priority's flat list (priorityRead itemsFor). */
export type PriorityItem = PrioritySessionItem | PriorityTaskItem | PriorityPlanItem;

/** One priority as a list, a write's echo and `cast priorities --json` return it. */
export type PriorityRow = {
  _id: string;
  short_id: string;
  title: string;
  summary: string;
  status: PriorityStatus;
  /** Its position among the owner's active priorities in its workspace (null unless active). The owner reads their real position; a teammate reads the owner's order numbered 1..n over the priorities they can read (lib/priorityGroup positionOf; a list numbers over the rows it judged), so one hidden from them leaves no gap. */
  rank: number | null;
  /** Where its owner placed it, on one scale with ai_rank (null until they move it; always null for a teammate: the scale counts priorities they cannot see). */
  person_pos: number | null;
  /** Where the pass slotted it, on the same scale (read only while it is not placed; null for a teammate). */
  ai_rank: number | null;
  /** "person": its owner placed it; "ai": the pass did ("ranked by AI"); null for a teammate, who is not told who placed it. */
  rank_source: PriorityRankSource | null;
  /** "person" when the person marked it done or merged it, "session" when its priority session marked it done: the pass leaves its status alone. */
  status_set_by: PrioritySetBy;
  serves: string | null;
  /**
   * Its sessions, tasks and plans, in their order (priorityDerive
   * orderItems), done ones included and marked done. A session appears once,
   * and a task or plan whose live session is listed appears as that session.
   */
  items: PriorityItem[];
  /** A list read only this row's mapped sessions (it is past the list's link caps): no task or plan is in `items`. Its page reads them all. */
  items_partial?: boolean;
  /** A list ran out of its ref budget (convex REF_JUDGE_BUDGET) on this teammate priority: some tasks and plans are left out here; its page shows them all. */
  items_cut?: boolean;
  /** Its critical tasks (criticalPath, a mark) and its work path (workPath) as last settled (absent until its first settle under that rule), and its finished count when the person last reopened it (pathStatus). */
  counts: { critical_done: number; critical_total: number; finished?: number; in_flight?: number; reopened_total?: number };
  workspace: string;
  user_id: string;
  owner: string;
  /** The owner's avatar URL, null when they have none: the pill and card draw their face. */
  owner_image: string | null;
  mine: boolean;
  first_seen_at: number;
  last_active_at: number;
  done_at: number | null;
  /** The person closed it unfinished: done, shown with an ✕. */
  abandoned?: boolean;
  /** The person snoozed it until then: while that is ahead it sleeps, out of the ranked list, keeping its rank. */
  snoozed_until?: number | null;
  /** The person hid it from the Completed timeline. */
  archived?: boolean;
  /** Its priority session judges its done (its owner has priority sessions, and it has its session): its work stopping moves it to evaluating, never done (pathStatus `sessionRun`). */
  session_run?: boolean;
  /** With session_run, to its owner alone: its session's conversation id, which the list's title opens and reads the state and open card of. */
  session_id?: string;
  /** Its done condition: with session_run, to anyone who reads the row (done conditions are teammate-visible); in `show`, to its owner with the experiment on. */
  done_when?: string;
  /** A one-line brief of its goal (`cast priorities set --goal`), sent wherever `done_when` is: display only, `done_when` is the goal its session judges. */
  goal_brief?: string;
  /** While evaluating: when its session next checks its done condition (`cast priorities check`); null when none is set. */
  check_at?: number | null;
  /** Its session's current progress estimate, sent wherever `done_when` is: absent before the first, and after a goal change until the next. */
  progress?: PriorityProgress;
  /** `show` only: every progress event, oldest first, the current estimate included, whole (progressAsOf reads its percent at any moment, progressMovement how far it moved). Absent while it has none. */
  progress_history?: PriorityProgressEvent[];
  /** Mapped sessions the reader can open, counted among the newest read (50 in a list, 200 in `show`). */
  session_count: number;
  /** More sessions were mapped than were read: show the count as "50+". */
  session_count_more: boolean;
  /** The newest of them: three in a list, every one read in `show`. */
  sessions: PrioritySession[];
  /** The owner wrote a correction no pass has read yet (always false for a teammate). */
  correction_pending: boolean;
  /** The call it was made in (a transcript id), present only when it was: a board marks frames of that call's objects "new". */
  from_call?: string;
  /** The call action items the pass said it takes up (transcript id and the item's words), present only when there are some: the calls page shows what each call became. */
  call_items?: PriorityCallItem[];
  /** The web's key for a priority a person made there (convex priorities.create): its optimistic row is superseded by the real one carrying it. */
  client_key?: string;
  /** pl-1199 deploy window: always []. Phone and CLI binaries built while priorities had milestones read it unguarded; it goes once they have updated. */
  steps: PriorityStep[];
};

/** A correction the person wrote on a priority: every later pass reads it until it is deleted. */
export type PriorityCorrection = {
  _id: string;
  text: string;
  /** "applied" once a pass that read it succeeded. */
  status: "pending" | "applied";
  created_at: number;
};

/**
 * A session's state on the list, in the inbox's words. The server reads it
 * off the conversation alone (no liveness), so it never says "working"; a
 * client holding the session's inbox row lays the inbox's own verdict over it.
 */
export type PrioritySessionState = "needs_you" | "working" | "dormant" | "idle" | "done" | "killed";

/** A list answer: the rows, what it left out, and when the viewer's pass in the listed workspace runs. */
export type PriorityList = {
  priorities: PriorityRow[];
  /** The viewer's own past the newest read were left out. */
  own_truncated: boolean;
  /** Teammates' past the most recently active judged were left out. */
  teammates_truncated: boolean;
  /** How far the viewer's pass here lags now (now − its cursor); null before its first run or with no workspace named. */
  behind_by_ms: number | null;
  /** When the next pass here runs: now while one runs, else the one the viewer's activity scheduled; null when none is pending or no workspace is named. */
  next_pass_at: number | null;
};

/** One priority with all its items (`show`). */
export type PriorityDetail = PriorityRow & {
  /** The owner's corrections, newest first (empty for a teammate). */
  corrections: PriorityCorrection[];
  /**
   * The done session items, by conversation id, one of whose commits reached
   * its repository's default branch: their work shipped. Only `show` asks
   * (one read per done session it sends), never the list.
   */
  shipped_sessions: string[];
  /** pl-1199 deploy window: its mapped sessions, as `sessions`. CLI binaries built while priorities had milestones read it unguarded and list it; it goes once they have updated. */
  other_sessions: PrioritySession[];
  /** Priority sessions (its owner only, with the experiment on): its session, null when none runs yet. */
  priority_session?: PrioritySessionInfo | null;
  /** The notes its session has not looked at yet, oldest first (its owner only, with the experiment on). */
  notes_since?: PriorityNoteOut[];
  /** How many more unread notes wait past `notes_since`, when it was cut at its cap; the next `show` lists them. */
  notes_more?: number;
  /** What its session and the person's priority sessions spend (its owner only, with the experiment on). */
  spend?: PrioritySpend;
  /** The calls that changed it, newest first (its owner only): its page's History draws them. */
  calls?: PriorityCallEntry[];
};

/**
 * A priority's spend line: its session with its workers in all, and all the
 * person's priority sessions today. Dollars at API list price. `cap_usd` is a
 * deploy alias (ct-111523): there is no cap any more, but CLIs released while
 * there was call toFixed on it, so the server still sends a placeholder until
 * they have updated.
 */
export type PrioritySpend = { session_total_usd: number; today_usd: number; cap_usd?: number };

/** A priority's own session as `show` tells its owner: its short id, its pinned status ("starting" before its first pin), and whether its host is offline. */
export type PrioritySessionInfo = { short_id: string; state: string; host_offline: boolean };

/** A note to a priority (convex priority_notes): who it came from, the line it was stamped with, and its words. */
export type PriorityNoteOut = {
  source_kind: "session" | "listener" | "settle";
  /** The short id of the session it was told from (a session note). */
  source_session?: string;
  source_line?: string;
  text: string;
  wake: boolean;
  created_at: number;
};

/** Typed messages per local day: one lane per priority, and "unassigned" for sessions no priority holds. */
export type PriorityHistoryLane = {
  key: string;
  short_id: string | null;
  title: string;
  status: PriorityStatus | null;
  /** The priority's workspace (none on the unassigned lane). */
  workspace?: string;
  /** The priority owner's typing per day (the reader's own lanes: theirs). */
  counts: number[];
  total: number;
  /** The owner's name, on a teammate's lane. */
  owner?: string;
  /** The owner's share of the read ran out; the oldest days may be short. */
  truncated?: boolean;
};
export type PriorityHistory = {
  days: string[];
  lanes: PriorityHistoryLane[];
  /** Per session short id, the same daily counts: only sessions a priority lane above holds, and the reader can open. */
  sessions?: Record<string, number[]>;
  /** The unassigned lane's counts split by the workspace each session counts in. */
  unassigned_by_workspace?: Record<string, number[]>;
  /** The viewer's sessions typed into today that no priority holds (the unassigned lane's today), newest first. */
  unassigned_today?: PriorityLooseSession[];
};

export type PriorityLooseSession = { short_id: string; conversation_id: string; title: string; last_active_at: number; count: number };

// ── Rank: relative to the priorities the person placed ──

/** What the order reads off a priority. */
export type PriorityOrderRow = { status: PriorityStatus; person_pos?: number | null; ai_rank?: number | null; last_active_at: number; updated_at?: number };

/** A priority's place on the one scale: the person's (person_pos), else the pass's (ai_rank), else none. */
const orderKey = (r: PriorityOrderRow): number | null => r.person_pos ?? r.ai_rank ?? null;

/** The person placed it. */
const isPlaced = (r: PriorityOrderRow): boolean => r.person_pos != null;

export const rankSourceOf = (r: PriorityOrderRow): PriorityRankSource => (isPlaced(r) ? "person" : "ai");

/** By place on the scale, the placed one first on a tie, then the most recently active; no place last. */
const byPlace = (a: PriorityOrderRow, b: PriorityOrderRow) =>
  (orderKey(a) ?? Infinity) - (orderKey(b) ?? Infinity) || Number(isPlaced(b)) - Number(isPlaced(a)) || b.last_active_at - a.last_active_at;

/**
 * One person's priorities in one workspace, the active ones in the order they
 * show. A priority the person placed keeps its place among the others they
 * placed (person_pos); one they did not sits where the pass slotted it
 * between them (ai_rank, on the same scale). On a tie the placed one goes
 * first, then the most recently active; one with neither key goes last. The
 * one order list, pin line, CLI and web all read.
 */
export function effectivePriorityOrder<T extends PriorityOrderRow>(rows: readonly T[]): T[] {
  return rows.filter((r) => r.status === "active").sort(byPlace);
}

/** Each active priority's position (1 = first) among its owner's active ones in its workspace, by `id`. `rows` holds every active priority of each owner and workspace it covers. */
export function priorityPositions<T extends PriorityOrderRow & { user_id: string; workspace: string }>(rows: Iterable<T>, id: (r: T) => string): Map<string, number> {
  const groups = new Map<string, T[]>();
  for (const r of rows) {
    const k = `${r.user_id}|${r.workspace}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const out = new Map<string, number>();
  for (const g of groups.values()) effectivePriorityOrder(g).forEach((r, i) => out.set(id(r), i + 1));
  return out;
}

/** The pass's place for a priority that comes back active (a restore): after every active one, so no active priority is ever without a place. */
export function lastPriorityKey(rows: readonly PriorityOrderRow[]): number {
  return Math.max(0, ...rows.filter((r) => r.status === "active").map((r) => orderKey(r) ?? 0)) + 1;
}

export type PriorityPlacement<T> ={ row: T; person_pos?: number; ai_rank?: number };

/**
 * The person moves `row` to position `to` (clamped) among the active ones of
 * `rows`, every priority of its owner in one workspace whatever its status:
 * its person_pos goes between its new neighbours' places. When a neighbour
 * has no place, or the two are too close to fit one between, every priority
 * with a place (quiet, done and set aside too, so one that comes back lands
 * where it was) and every active one is renumbered in place order, the moved
 * one at its new place: the placed ones' person_pos, the others' ai_rank, so
 * nothing else moves.
 */
export function placePriority<T extends PriorityOrderRow>(rows: readonly T[], row: T, to: number): Array<PriorityPlacement<T>> {
  const others = effectivePriorityOrder(rows).filter((r) => r !== row);
  const at = Math.max(0, Math.min(others.length, Math.round(to) - 1));
  const lo = at > 0 ? orderKey(others[at - 1]) : undefined;
  const hi = at < others.length ? orderKey(others[at]) : undefined;
  let pos: number | null = null;
  if (lo === undefined && hi === undefined) pos = 1;
  else if (lo === undefined) pos = hi === null ? null : hi! - 1;
  else if (hi === undefined) pos = lo === null ? null : lo + 1;
  else if (lo !== null && hi !== null) {
    const mid = (lo + hi) / 2;
    pos = lo < mid && mid < hi ? mid : null;
  }
  if (pos !== null) return [{ row, person_pos: pos }];
  const order = rows.filter((r) => r !== row && (orderKey(r) !== null || r.status === "active")).sort(byPlace);
  order.splice(at < others.length ? order.indexOf(others[at]) : order.indexOf(others[at - 1]) + 1, 0, row);
  return order.map((r, i) => (r === row || isPlaced(r) ? { row: r, person_pos: i + 1 } : { row: r, ai_rank: i + 1 }));
}

/**
 * The priority a session serves, as surfaces that list sessions carry it (the
 * Deploys board, deploy targets): its pri-N, title, the owner's rank (null when
 * it is not active) and the owner. rank and user_id are optional: rows cached
 * before the server sent them lack both.
 */
export type SessionPriorityRef = { id: string; title: string | null; rank?: number | null; user_id?: string | null };

// The session-start text lives in a leaf so the CLI boot graph can load it without this module.
export { PRIORITIES_CONTEXT } from "./prioritiesContextText";
