// "Only my top priorities": which sessions may interrupt a person. A session
// waiting on them, asking permission, failing or asking a decision rings only
// when it serves one of their own priorities in the focus set; the rest are
// held: the bell row is written quiet (in the list, no push, no banner, no
// text), so nothing is lost, only not interrupting.
//
// The focus set is the person's top N in each workspace's list, plus the ones
// they said always ring, minus the ones they said never ring. Stored as one
// object on the users row (users.priority_focus), read by the server's gates
// (convex lib/priorityFocus) and drawn by Settings › Notifications and
// `cast notify focus`.

export type PriorityFocus = {
  on: boolean;
  /** The person's N highest-ranked priorities in each workspace ring. */
  top: number;
  /** Priority ids that ring whatever their rank. */
  always?: string[];
  /** Priority ids that never ring whatever their rank. */
  never?: string[];
  /** Whether a session serving none of the person's priorities rings. */
  unfiled?: boolean;
};

export const PRIORITY_FOCUS_TOPS = [1, 2, 3, 5, 10] as const;
export const PRIORITY_FOCUS_TOP_DEFAULT = 3;
export const PRIORITY_FOCUS_TOP_MAX = 10;

/** Whether focus is on for a person (absent reads as off). */
export function focusOn(f: PriorityFocus | null | undefined): f is PriorityFocus {
  return !!f?.on;
}

/** Whether one of the person's own priorities, at its rank (null when not active), rings. `ids` is the priority and any it was merged from: an override on either holds. */
export function priorityRings(f: PriorityFocus, ids: readonly string[], rank: number | null): boolean {
  if (ids.some((id) => f.never?.includes(id))) return false;
  if (ids.some((id) => f.always?.includes(id))) return true;
  return rank != null && rank <= f.top;
}

/**
 * The verdict for one of the person's own sessions: "ring" or "hold". `mine`
 * is the session's priority when it is one of the person's own (its id first,
 * then any it was merged from, and its rank among their active ones in its
 * workspace), else null: unfiled, or filed on someone else's priority.
 */
export function focusVerdict(f: PriorityFocus, mine: { ids: readonly string[]; rank: number | null } | null): "ring" | "hold" {
  if (!mine) return f.unfiled ? "ring" : "hold";
  return priorityRings(f, mine.ids, mine.rank) ? "ring" : "hold";
}

/**
 * Flip one priority's switch: the overrides keep only what differs from its
 * rank, so a switch set back to what the rank gives leaves no trace.
 */
export function setPriorityRings(f: PriorityFocus, priorityId: string, rank: number | null, rings: boolean): PriorityFocus {
  const always = (f.always ?? []).filter((id) => id !== priorityId);
  const never = (f.never ?? []).filter((id) => id !== priorityId);
  const byRank = rank != null && rank <= f.top;
  if (rings && !byRank) always.push(priorityId);
  if (!rings && byRank) never.push(priorityId);
  return { ...f, always, never };
}

/**
 * Pin one priority whatever its rank, now or later: `true` always rings,
 * `false` never rings, `null` drops the pin so its rank decides again. What
 * `cast notify focus --ring/--hold/--auto` writes.
 */
export function pinPriority(f: PriorityFocus, priorityId: string, rings: boolean | null): PriorityFocus {
  const always = (f.always ?? []).filter((id) => id !== priorityId);
  const never = (f.never ?? []).filter((id) => id !== priorityId);
  if (rings === true) always.push(priorityId);
  if (rings === false) never.push(priorityId);
  return { ...f, always, never };
}

/** Clamp a typed N into what the setting holds. */
export function clampFocusTop(n: number): number {
  if (!Number.isFinite(n)) return PRIORITY_FOCUS_TOP_DEFAULT;
  return Math.max(1, Math.min(PRIORITY_FOCUS_TOP_MAX, Math.round(n)));
}

export const DEFAULT_PRIORITY_FOCUS: PriorityFocus = { on: false, top: PRIORITY_FOCUS_TOP_DEFAULT, always: [], never: [], unfiled: false };
