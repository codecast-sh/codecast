// "Clear sessions when their pull request ends": one personal setting on the
// users row (users.clear_sessions_on_pr), off when absent. A session leaves the
// inbox when its pull request merges, and under the second value also when the
// pull request is closed without merging. One field holds both switches, so
// the second can never be on while the first is off.
export const CLEAR_ON_PR_MODES = ["merged", "merged_or_closed"] as const;
export type ClearOnPrMode = (typeof CLEAR_ON_PR_MODES)[number];

export function parseClearOnPrMode(value: unknown): ClearOnPrMode | null {
  return (CLEAR_ON_PR_MODES as readonly unknown[]).includes(value) ? (value as ClearOnPrMode) : null;
}

/** Whether a setting clears sessions for a pull request that ended this way. */
export function clearsOnPrEnd(mode: unknown, merged: boolean): boolean {
  const parsed = parseClearOnPrMode(mode);
  return merged ? parsed !== null : parsed === "merged_or_closed";
}

/** The two switches a settings screen draws, from the stored mode. */
export function clearOnPrSwitches(mode: unknown): { onMerge: boolean; onClose: boolean } {
  const parsed = parseClearOnPrMode(mode);
  return { onMerge: parsed !== null, onClose: parsed === "merged_or_closed" };
}

/** The stored mode for the two switches; the second counts only under the first. */
export function clearOnPrModeFor(onMerge: boolean, onClose: boolean): ClearOnPrMode | null {
  if (!onMerge) return null;
  return onClose ? "merged_or_closed" : "merged";
}
