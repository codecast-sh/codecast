// When the "Since you looked" tile shows. A person picks a default: always,
// only when at least N messages are new (10 for a person who never chose), or
// off. A session can override it for that session alone, in either direction:
// always, or off. The session's choice wins; "use my default" is no entry.
//
// Both live in the person's own client state (`clientState.ui`), so they
// follow them to every device and are written through updateClientUI. Pure,
// so the phone can read the same rule later.

import type { StoppedHere } from "./stoppedHere";

export type RecapMode = "always" | "min" | "off";
export type RecapSessionChoice = "default" | "always" | "off";

/** What a person who never chose gets: the tile when ten or more messages are new. */
export const RECAP_DEFAULT_MODE: RecapMode = "min";
export const RECAP_DEFAULT_MIN = 10;
/** The counts the settings offer. */
export const RECAP_MIN_OPTIONS = [5, 10, 20, 50] as const;
/** Sessions the maps keep: the oldest entries go first. */
const RECAP_MAP_MAX = 200;

/** The slice of `clientState.ui` the tile reads and writes. */
export type RecapClientUI = {
  recap_mode?: RecapMode;
  recap_min?: number;
  /** A session's own choice, by conversation id; a session on the default has no entry. */
  recap_sessions?: Record<string, "always" | "off">;
  /** Sessions whose tile the person folded, by conversation id; an open tile has no entry. */
  recap_folded?: Record<string, true>;
};

export type RecapPrefs = { mode: RecapMode; min: number; session: RecapSessionChoice };

export function recapPrefsOf(ui: RecapClientUI | undefined, conversationId: string | undefined): RecapPrefs {
  const mode = ui?.recap_mode === "always" || ui?.recap_mode === "off" || ui?.recap_mode === "min" ? ui.recap_mode : RECAP_DEFAULT_MODE;
  const min = typeof ui?.recap_min === "number" && ui.recap_min >= 1 ? Math.floor(ui.recap_min) : RECAP_DEFAULT_MIN;
  const session = (conversationId && ui?.recap_sessions?.[conversationId]) || "default";
  return { mode, min, session: session === "always" || session === "off" ? session : "default" };
}

/** Whether the tile is due for this visit. The session's choice wins over the person's default, whichever way it points. */
export function recapDue(prefs: RecapPrefs, visit: Pick<StoppedHere, "new_count" | "more">): boolean {
  if (prefs.session === "off") return false;
  if (prefs.session === "always") return true;
  if (prefs.mode === "off") return false;
  if (prefs.mode === "always") return true;
  // A count that stopped at its cap ("99+") is a floor, and one that never reached a message with text is unknown: both are news.
  return visit.more || visit.new_count >= prefs.min;
}

/** The map with one entry set or, when `value` is undefined, removed; the oldest entries leave past the cap. */
export function withEntry<T>(map: Record<string, T> | undefined, key: string, value: T | undefined): Record<string, T> {
  const { [key]: _old, ...rest } = map ?? {};
  const next = value === undefined ? rest : { ...rest, [key]: value };
  const keys = Object.keys(next);
  return keys.length <= RECAP_MAP_MAX ? next : Object.fromEntries(keys.slice(keys.length - RECAP_MAP_MAX).map((k) => [k, next[k]]));
}

/** The `clientState.ui` patch for a session's own choice; "use my default" removes the entry. One write for web and phone, so both store the same keys the same way. */
export function sessionChoicePatch(ui: RecapClientUI | undefined, conversationId: string, choice: RecapSessionChoice): Pick<RecapClientUI, "recap_sessions"> {
  return { recap_sessions: withEntry(ui?.recap_sessions, conversationId, choice === "default" ? undefined : choice) };
}

/** The patch that folds or opens a session's tile; an open tile has no entry. */
export function foldPatch(ui: RecapClientUI | undefined, conversationId: string, open: boolean): Pick<RecapClientUI, "recap_folded"> {
  return { recap_folded: withEntry(ui?.recap_folded, conversationId, open ? undefined : (true as const)) };
}
