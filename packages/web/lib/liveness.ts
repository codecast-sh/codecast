import { deriveLiveAt, isHibernated, rowHeartbeatAliveAt, trustedStatusAt, type LiveFactsRow, type PinVerdictFacts } from "@codecast/shared/contracts";
import { runsInParentProcess, type RunsInParentFacts } from "@codecast/shared/contracts/runsInParent";

// A session row as the shared live derivation reads it (deriveLiveAt): the
// replicated facts plus the base fields the rules branch on. ONE adapter for
// the placement chokepoint, the liveness dot and the fleet bands, so no
// reader can hand the rule a different row than another.
export function liveFactsOf(s: {
  status?: string | null;
  agent_type?: string | null;
  updated_at?: number;
  message_count?: number | null;
  has_pending?: boolean | null;
  inbox_dismissed_at?: number | null;
  inbox_stashed_at?: number | null;
  inbox_snoozed_until?: number | null;
  agent_status?: string | null;
  agent_status_updated_at?: number | null;
  last_heartbeat?: number | null;
  daemon_alive_until?: number | null;
  producing_until?: number | null;
  child_asking_until?: number | null;
  last_role_is_user?: boolean | null;
  auq_open?: boolean | null;
  awaiting_input?: boolean | null;
  open_tasks?: unknown[] | null;
  open_tasks_at?: number | null;
  loop_state?: LiveFactsRow["loop_state"];
  activity?: { at: number } | null;
  pending_since?: number | null;
  person_waiting_since?: number | null;
  send_held?: string | null;
  thread_state_at?: number | null;
  thread_state_status?: string | null;
  last_turn_at?: number | null;
  pin_predates_user_message?: boolean | null;
  settle_verdict?: string | null;
  owner_told?: boolean | null;
  owners_model?: boolean | null;
  org_role_id?: unknown;
  owner_session_id?: unknown;
  wait_up_count?: number | null;
} & RunsInParentFacts): LiveFactsRow & PinVerdictFacts {
  return {
    status: s.status ?? "active",
    agent_type: s.agent_type ?? null,
    runs_in_parent: runsInParentProcess(s),
    updated_at: s.updated_at ?? 0,
    message_count: s.message_count ?? 0,
    has_pending_messages: s.has_pending ?? null,
    inbox_dismissed_at: s.inbox_dismissed_at ?? null,
    inbox_stashed_at: s.inbox_stashed_at ?? null,
    inbox_snoozed_until: s.inbox_snoozed_until ?? null,
    agent_status: s.agent_status ?? null,
    agent_status_updated_at: s.agent_status_updated_at ?? null,
    last_heartbeat: s.last_heartbeat ?? null,
    daemon_alive_until: s.daemon_alive_until ?? null,
    producing_until: s.producing_until ?? null,
    child_asking_until: s.child_asking_until ?? null,
    last_role_is_user: s.last_role_is_user ?? null,
    auq_open: s.auq_open ?? null,
    awaiting_input: s.awaiting_input ?? null,
    open_tasks: s.open_tasks ?? null,
    open_tasks_at: s.open_tasks_at ?? null,
    loop_state: s.loop_state ?? null,
    activity: s.activity ?? null,
    pending_since: s.pending_since ?? null,
    person_waiting_since: s.person_waiting_since ?? null,
    send_held: s.send_held ?? null,
    thread_state_at: s.thread_state_at ?? null,
    thread_state_status: s.thread_state_status ?? null,
    last_turn_at: s.last_turn_at ?? null,
    pin_predates_user_message: s.pin_predates_user_message ?? null,
    // The client keeps a settle verdict only while it is current, and stamps it so.
    settle_verdict: s.settle_verdict ?? null,
    settle_verdict_at: s.settle_verdict ? (s.updated_at || 1) : null,
    owner_told: s.owner_told ?? null,
    owners_model: s.owners_model ?? null,
    org_role_id: s.org_role_id,
    owner_session_id: s.owner_session_id,
    wait_up_count: s.wait_up_count ?? null,
  };
}

// What the agent is doing at instant `now`: the row carries the daemon's raw
// status, and this is the verdict every reader shows or branches on (the
// shared trust rule, the same one the placement chokepoint runs). A reader that
// stays mounted re-derives it on a clock (useNowWhen / useCoarseNow), since the
// verdict moves with time while the row does not.
export function agentStatusAt(
  s: { agent_status?: string | null; updated_at?: number; last_heartbeat?: number | null; open_tasks?: unknown[] | null; open_tasks_at?: number | null },
  now: number,
): string | undefined {
  return trustedStatusAt({
    agent_status: s.agent_status ?? null,
    updated_at: s.updated_at ?? 0,
    last_heartbeat: s.last_heartbeat ?? null,
    open_tasks: s.open_tasks ?? null,
    open_tasks_at: s.open_tasks_at ?? null,
  }, now);
}

// The row's stored is_unresponsive, as every card, dot and phone row reads it.
// It is the server's answer as of the row's last change, so a quiet row fetched
// before isUnservedSession exempted a subagent inside its parent's process
// still says true. That exemption has no clock in it, so it is applied here.
export function rowUnresponsive(s: { is_unresponsive?: boolean | null; has_pending?: boolean | null } & RunsInParentFacts): boolean {
  return !!s.is_unresponsive && (!!s.has_pending || !runsInParentProcess(s));
}

// Settled at instant `now` by the shared rule — or retired: a killed row's
// live-looking fields are never believable, whatever they still carry.
export function sessionIdleAt(s: Parameters<typeof liveFactsOf>[0] & { inbox_killed_at?: number | null }, now: number): boolean {
  if (s.inbox_killed_at) return true;
  return deriveLiveAt(liveFactsOf(s), now).is_idle;
}

// Actively producing at instant `now`: content, not retired, not settled.
// THE test every reader of a row's live-looking fields applies — the inbox
// bucket, the pulsing dot, the status pill — so they cannot disagree (a
// needs-input card with a green "working" dot is the historical failure).
export function sessionLiveAt(s: Parameters<typeof sessionIdleAt>[0], now: number): boolean {
  return (s.message_count ?? 0) > 0 && !sessionIdleAt(s, now);
}

// Has a process behind it at `now`: producing, or a daemon heartbeat inside the
// liveness window on a row that is not hibernated. Working rows are awake too.
export function sessionAwakeAt(s: Parameters<typeof sessionIdleAt>[0], now: number): boolean {
  if (s.inbox_killed_at) return false;
  return sessionLiveAt(s, now) || (rowHeartbeatAliveAt(s, now) && !isHibernated(s));
}

// The fleet at `now`, split into top-level sessions and subagents (whatever
// `isSub` calls machine-spawned), counting the working and the awake.
export function agentFleetCounts<T extends Parameters<typeof sessionIdleAt>[0]>(
  rows: Iterable<T>,
  isSub: (s: T) => boolean,
  now: number,
) {
  const counts = { sessions: { working: 0, awake: 0 }, subagents: { working: 0, awake: 0 } };
  for (const s of rows) {
    if (!sessionAwakeAt(s, now)) continue;
    const c = isSub(s) ? counts.subagents : counts.sessions;
    c.awake++;
    if (sessionLiveAt(s, now)) c.working++;
  }
  return counts;
}

// Liveness classification for sessions, tasks and plans. Pure functions, kept
// out of components/LivenessDot.tsx so that module exports only components
// (a helper export next to a component breaks React Fast Refresh for the file,
// and this one has a dozen importers).

export type LivenessState =
  | "active"
  | "idle"
  | "blocked"
  | "error"
  | "new"
  | "pinned"
  | "unresponsive"
  | "done"
  | "dormant";

export function sessionLivenessState(session: RunsInParentFacts & {
  is_idle: boolean;
  message_count: number;
  is_pinned?: boolean;
  is_unresponsive?: boolean;
  session_error?: string;
  updated_at?: number;
  agent_status?: string | null;
  has_pending?: boolean;
  // Declared because isLivenessStale reads it: a retired row's live-looking
  // fields are never believable. Callers pass whole rows, so it already arrived
  // at runtime — spelling it out keeps the dependency from resting on
  // structural typing, and stops a hand-built literal from silently omitting it.
  inbox_killed_at?: number | null;
}): LivenessState {
  if (session.session_error) return "error";
  if (rowUnresponsive(session)) return "unresponsive";
  if (session.is_pinned && session.is_idle) return "pinned";
  // "active" only while the shared live rule says so at this instant: a frozen
  // is_idle:false re-derives from the row's facts (the same rule the inbox
  // bucket uses), so it reads idle instead of pulsing green forever.
  const live = sessionLiveAt(session, Date.now());
  if (live) return "active";
  if (session.message_count > 0) return "idle";
  return "new";
}

export function taskLivenessState(
  status: string,
  activeSession?: { agent_status?: string } | null,
): LivenessState {
  if (status === "done") return "done";
  if (status === "dropped") return "dormant";
  if (!activeSession) {
    if (status === "in_progress" || status === "in_review") return "idle";
    return "dormant";
  }
  const agentStatus = activeSession.agent_status;
  if (agentStatus === "permission_blocked") return "blocked";
  if (agentStatus === "idle" || agentStatus === "stopped") return "idle";
  return "active";
}

export function planLivenessState(
  status: string,
  hasActiveAgent: boolean,
): LivenessState {
  if (status === "done") return "done";
  if (status === "abandoned") return "dormant";
  if (status === "paused") return "idle";
  if (hasActiveAgent) return "active";
  if (status === "active") return "idle";
  return "dormant";
}
