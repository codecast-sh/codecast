// Critical UI prefs mirrored to localStorage so they're available
// synchronously at module load — avoids a layout flash between first paint
// and IDB hydration. The IDB-backed clientState remains the source of truth
// across tabs; localStorage is just a sync-readable cache for first-paint
// values that affect layout. Keep this set TINY — every key here adds
// localStorage churn on every change.
// pinned_surfaces joins the critical set for the same reason sidebar_collapsed
// is here: it decides the ARRANGEMENT at first paint. Seeded from localStorage
// synchronously, a pinned split renders as a split immediately instead of
// flashing a peek overlay until the server clientState arrives.
// overview_open too: a closed overview must not slide open and shut on a reload.
const CRITICAL_UI_KEYS = ["sidebar_collapsed", "zen_mode", "inbox_shortcuts_hidden", "inbox_flat_view", "workspace", "nav_sections", "locale", "overview_open"] as const;
const CRITICAL_PREFS_LS_KEY = "codecast-critical-ui";

export function readCriticalUiPrefs(): Record<string, any> {
  // Guard on localStorage itself (not window): React Native may define `window`
  // without a DOM Storage, and SSR has neither.
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(CRITICAL_PREFS_LS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    const out: Record<string, any> = {};
    for (const k of CRITICAL_UI_KEYS) {
      if (parsed[k] !== undefined) out[k] = parsed[k];
    }
    return out;
  } catch { return {}; }
}

export function writeCriticalUiPrefs(partial: Record<string, any>) {
  if (typeof localStorage === "undefined") return;
  let toWrite: Record<string, any> | null = null;
  for (const k of CRITICAL_UI_KEYS) {
    if (Object.prototype.hasOwnProperty.call(partial, k)) {
      if (!toWrite) toWrite = {};
      toWrite[k] = partial[k];
    }
  }
  if (!toWrite) return;
  try {
    const existing = JSON.parse(localStorage.getItem(CRITICAL_PREFS_LS_KEY) || "{}");
    localStorage.setItem(CRITICAL_PREFS_LS_KEY, JSON.stringify({ ...existing, ...toWrite }));
  } catch {}
}
