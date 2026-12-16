// `cast sessions <ids> --until [states]`: block until every watched session
// rests in one of the states, instead of a hand-rolled sleep loop. With -w the
// change stream runs as usual and exits at the same point. A plain -w never
// exits, so an agent that waits on it in a background shell is never woken by
// the shell ending: a session sat "waiting" on an open task for days after
// every worker it watched had finished.

import { normalizeWorkStateFilter, threadStateHeadline, WORK_STATES } from "@codecast/shared/contracts";

// Everything but "working": the session's turn is over, whoever acts next.
export const SETTLED_STATES: readonly string[] = WORK_STATES.filter((s) => s !== "working");

/** The states `--until` waits for: "settled" (the default when the flag has no
 *  value), or a comma list of work states in either spelling ("needs-input",
 *  "needs_input"). Throws on anything else so a typo cannot become a wait that
 *  never ends. */
export function parseUntilStates(value: string | boolean | undefined): Set<string> {
  const raw = typeof value === "string" ? value : "settled";
  const out = new Set<string>();
  for (const part of raw.split(",").map((p) => p.trim()).filter(Boolean)) {
    if (part.toLowerCase() === "settled") {
      SETTLED_STATES.forEach((s) => out.add(s));
      continue;
    }
    const state = normalizeWorkStateFilter(part);
    if (!state || !(WORK_STATES as readonly string[]).includes(state)) {
      throw new Error(`--until takes settled or work states: ${WORK_STATES.map((s) => s.replace("_", "-")).join(", ")} (comma separated); '${part}' is not one`);
    }
    out.add(state);
  }
  if (out.size === 0) throw new Error("--until needs at least one state");
  return out;
}

/** -w --until may stop: it has seen at least one session, and every session it
 *  still holds rests in one of `states`. A session that left the set (killed,
 *  dismissed) has nothing more to report, so it does not hold the watch open. */
export function untilReached(states: ReadonlySet<string>, current: Record<string, { state: string; pin?: string | null; queued?: boolean }>, seenAny: boolean): boolean {
  if (!seenAny) return false;
  return Object.values(current).every((r) => states.has(untilStateOf(r.state, r.pin, states, r.queued)));
}

/**
 * The state a wait reads a session at. A session that pinned done files dormant while something it holds stays
 * parked (its own run, a blocked task: classifyWorkState's doneRest). It delivered: waiting for done must not wait
 * out that park, though a wait that asks for dormant still reads it as dormant. A session waiting in the work queue
 * (the row's start_queued) has not started: no wait ends on it, whatever state it reads, until it starts.
 */
export function untilStateOf(workState: string, pin: string | null | undefined, wanted: ReadonlySet<string>, queued = false): string {
  if (queued) return "queued";
  return workState === "dormant" && pin === "done" && wanted.has("done") && !wanted.has("dormant") ? "done" : workState;
}

export interface SettleEvent {
  id: string;
  short_id: string;
  title: string | null;
  to: string;
  thread_state: string | null;
}

/**
 * The watched rows that newly reached a wanted state (or were killed: a
 * retired session will not settle any further), marking them in `settled`.
 */
export function settleRows(rows: any[], watched: Set<string>, settled: Set<string>, wanted: Set<string>): SettleEvent[] {
  const out: SettleEvent[] = [];
  for (const r of rows) {
    if (!watched.has(r.id) || settled.has(r.id)) continue;
    const to = r.is_killed ? "killed" : untilStateOf(String(r.work_state), r.thread_state_status, wanted, !!r.start_queued);
    if (to !== "killed" && !wanted.has(to)) continue;
    settled.add(r.id);
    out.push({
      id: r.id,
      short_id: r.short_id ?? String(r.id).slice(0, 7),
      title: r.title ?? null,
      to,
      thread_state: threadStateHeadline(r.thread_state || "") || null,
    });
  }
  return out;
}

// Reshape the team feed (feedForCLI) into the same {sessions, counts} shape
// the solo inbox returns, so one renderer/loop serves both scopes.
export function feedToSessions(feed: any): { sessions: any[]; counts: any; scope: unknown } {
  const sessions = (feed.conversations || []).map((c: any) => ({
    id: c.id, ...(c.short_id ? { short_id: c.short_id } : {}), session_id: c.session_id, title: c.title, project_path: c.project_path,
    updated_at: c.updated_at, message_count: c.message_count, agent_type: c.agent_type,
    agent_status: c.agent_status, work_state: c.work_state || "idle", with_owner: c.with_owner ?? null, is_pinned: !!c.is_pinned,
    bucket: c.bucket ?? null, below_fold: !!c.below_fold,
    is_killed: !!c.is_killed, thread_state_status: c.thread_state_status ?? null, start_queued: !!c.start_queued,
    is_live: !!c.is_live, is_unresponsive: false, awaiting_input: false,
    idle_summary: null, last_user_message: null, active_plan: null, active_task: null,
  }));
  return { sessions, counts: tallyCounts(sessions), scope: feed.scope };
}

// The tally reads the server-stamped work_state (never classifies) and
// reports fold rows as their own figure, mirroring inboxForCLI's counts.
function tallyCounts(sessions: any[]): any {
  const counts: any = { working: 0, needs_input: 0, done: 0, dormant: 0, idle: 0, pinned: 0, live: 0, below_fold: 0, total: 0 };
  for (const s of sessions) {
    // A person's figures: a wait its agent owner answers counts as dormant.
    const shown = s.with_owner ? "dormant" : s.work_state;
    counts.total++; counts[shown] = (counts[shown] || 0) + 1;
    if (s.is_pinned) counts.pinned++; if (s.is_live) counts.live++;
    if (s.below_fold) counts.below_fold++;
  }
  return counts;
}

/** The named refs no row answers to (full id, id prefix or session UUID). */
export function namedMisses(ids: string[], rows: any[]): string[] {
  return ids.filter((x) => !rows.some((s: any) => s.id === x || String(s.id ?? "").startsWith(x) || s.session_id === x));
}

// `cast sessions <id>` reads the caller's own inbox, which holds only their
// sessions. A teammate's session the caller can open (cast read, cast send)
// is not in it, so the named refs it missed are read through the team feed
// before any of them is called out of reach.
export async function withTeammateRows(ids: string[], own: any, readTeam: () => Promise<any>): Promise<any> {
  if (!own || own.error || !Array.isArray(own.sessions)) return own;
  const misses = namedMisses(ids, own.sessions);
  if (misses.length === 0) return own;
  const team = await readTeam().catch(() => null);
  if (!team || team.error || !Array.isArray(team.sessions)) return own;
  const found = team.sessions.filter((s: any) => namedMisses(misses, [s]).length < misses.length);
  if (found.length === 0) return own;
  const sessions = [...own.sessions.filter((s: any) => namedMisses(ids, [s]).length < ids.length), ...found];
  return { ...own, sessions, counts: tallyCounts(sessions) };
}
