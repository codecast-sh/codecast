// "Only my top priorities" in the browser: whether the waiting chime may sound
// for a session. The same rule the server's gates apply (convex
// lib/priorityFocus focusExplain), read off the store: the viewer's focus on
// currentUser, their ranks (priorityRanks), the session's own notify setting
// (sessionNotify) and its priority, else its parent's. A leaf, no store import.
import { focusOn, focusVerdict, type PriorityFocus } from "@codecast/shared/contracts/priorityFocus";

type FocusSession = { _id: string; user_id?: string | null; owner_user_id?: string | null; priority_id?: string | null; parent_conversation_id?: string | null };

export type FocusState = {
  currentUser?: { _id?: unknown; priority_focus?: PriorityFocus | null } | null;
  priorityRanks?: Record<string, { rank: number } | undefined>;
  priorities?: Record<string, { user_id?: unknown } | undefined>;
  sessionNotify?: Record<string, { level?: string } | undefined>;
  sessions?: Record<string, FocusSession | undefined>;
};

const PARENT_HOPS = 3;

/** Whether focus holds this session's interruptions for the viewer. */
export function focusHoldsSession(state: FocusState, session: FocusSession): boolean {
  const focus = state.currentUser?.priority_focus;
  const me = state.currentUser?._id ? String(state.currentUser._id) : null;
  if (!focusOn(focus) || !me) return false;
  if (session.user_id !== me && session.owner_user_id !== me) return false;
  const setting = state.sessionNotify?.[`sn:${session._id}`]?.level;
  if (setting && setting !== "muted") return false;
  let at: FocusSession | undefined = session;
  let priorityId: string | null = null;
  for (let hop = 0; at && hop <= PARENT_HOPS && !priorityId; hop++) {
    priorityId = at.priority_id ?? null;
    at = at.parent_conversation_id ? state.sessions?.[at.parent_conversation_id] : undefined;
  }
  // Mine when priorityRanks ranks it (the viewer's active ones) or the loaded
  // priorities row says it is theirs: one of theirs that is not active has no
  // rank and rings only when switched on, as on the server. Unlike the
  // server, a merged priority is not followed to the one it went into: the
  // store does not hold where it went.
  const rank = priorityId ? state.priorityRanks?.[priorityId]?.rank ?? null : null;
  const row = priorityId ? state.priorities?.[priorityId] : undefined;
  const mine = priorityId && (rank != null || (row && String(row.user_id) === me)) ? { ids: [priorityId], rank } : null;
  return focusVerdict(focus, mine) === "hold";
}
