// "You stopped here": the transcript line that marks where a person last
// stopped reading a session on any of their devices (sessionViews.previousVisitOf
// answers where and how many; this file places it among the rows and names the
// device). Pure, so the web transcript and the phone share it.

/** What the server says about the person's previous visit. */
export type StoppedHere = { until: number; surface: string; new_count: number; more: boolean };

/** The index of the first row that came after the stop, where the line sits
 *  above; -1 when there is none to place it on. `timestamps` are the loaded
 *  rows oldest first. When the oldest loaded row already came after the stop
 *  and older ones exist unloaded, the first new row is somewhere above the
 *  window, so the line is not drawn at its top. */
export function stoppedHereIndex(timestamps: readonly number[], until: number, hasMoreAbove: boolean): number {
  const at = timestamps.findIndex((ts) => ts > until);
  return at === 0 && hasMoreAbove ? -1 : at;
}

/** How many new messages the line names: "34", "99+", or null when the scan
 *  stopped before it reached one with text and the count is unknown. */
export function newCountLabel(visit: StoppedHere): string | null {
  if (visit.new_count === 0) return null;
  return visit.more ? `${visit.new_count}+` : String(visit.new_count);
}

/** The device kind a view's surface names ("web", "desktop", "ios", "android"), as a person calls it. */
export function deviceKind(surface: string): "iPhone" | "Android" | "desktop" | "web" | null {
  switch (surface) {
    case "ios": return "iPhone";
    case "android": return "Android";
    case "desktop": return "desktop";
    case "web": return "web";
    default: return null;
  }
}

/** The first row from `from` on that draws something, or -1. A row folded into
 *  a group that started above it renders nothing, and a rule over it would
 *  point at an empty tail, so every rule that marks "from here on" (the "New"
 *  rule, this one) sits on the first row that does draw. */
export function firstDrawnIndex(from: number, length: number, draws: (index: number) => unknown): number {
  if (from < 0) return -1;
  for (let i = from; i < length; i++) if (draws(i)) return i;
  return -1;
}

/** Whether the "New" rule from this device's own bookkeeping is still needed
 *  beside the stopped-here rule: both say "from here on is new", so when the
 *  stop point is at or after the device-local anchor the second one adds
 *  nothing. A stop point above it names an earlier moment, and both stay. */
export function showLocalNewRule(newIndex: number, stoppedIndex: number): boolean {
  return newIndex >= 0 && !(stoppedIndex >= 0 && stoppedIndex >= newIndex);
}

/** The "visit" a stopped-here answer belongs to: its key moves when the screen
 *  comes back after having been out of sight (a hidden tab, a blurred or
 *  backgrounded phone screen), so the answer is read again, and never while the
 *  person is looking. */
export type VisitState = { away: boolean; key: number };
export function nextVisitState(state: VisitState, visible: boolean): VisitState {
  if (!visible) return state.away ? state : { away: true, key: state.key };
  return state.away ? { away: false, key: state.key + 1 } : state;
}
