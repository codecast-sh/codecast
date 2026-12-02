// Which inbox sections are folded, the same on every device.
//
// The one home is the person's synced map, `clientState.ui.inbox_folds`
// (stamped, so the newest fold anywhere wins). A device that has not received
// one yet reads the map it kept for itself before folds were shared (the
// store's `collapsedSections`, no longer written), until its first fold or the
// server's map replaces it.

/** The part of the store a fold read needs. */
export type InboxFoldState = {
  clientState?: { ui?: object | null } | null;
  collapsedSections?: Record<string, boolean> | null;
};

// The headings the phone keyed its folds by before folds were shared, as web
// keys them.
const LEGACY_PHONE_FOLD_KEYS: Record<string, string> = {
  Pinned: "pinned", New: "new", "Needs You": "needs_input", Done: "done", Working: "working", Dormant: "dormant",
};
const NO_FOLDS: Record<string, boolean> = Object.freeze({}) as Record<string, boolean>;
const _legacyFolds = new WeakMap<object, Record<string, boolean>>();

function syncedFolds(state: InboxFoldState): Record<string, boolean> | undefined {
  return (state.clientState?.ui as { inbox_folds?: Record<string, boolean> } | null | undefined)?.inbox_folds;
}

/** The folded sections by section key. Returns a stable ref per source map, so
 *  a store subscription to it wakes only when a fold changes. */
export function inboxFoldsOf(state: InboxFoldState): Record<string, boolean> {
  const synced = syncedFolds(state);
  if (synced) return synced;
  const legacy = state.collapsedSections;
  if (!legacy) return NO_FOLDS;
  let folds = _legacyFolds.get(legacy);
  if (!folds) {
    folds = {};
    for (const key of Object.keys(legacy)) folds[LEGACY_PHONE_FOLD_KEYS[key] ?? key] = !!legacy[key];
    _legacyFolds.set(legacy, folds);
  }
  return folds;
}

/** The whole map after a tap on one section's heading. */
export function toggledInboxFolds(state: InboxFoldState, key: string): Record<string, boolean> {
  const folds = inboxFoldsOf(state);
  return { ...folds, [key]: !folds[key] };
}

/** The map a device hands to the account once: the folds it kept for itself,
 *  when the account holds no map and something here is folded. Null otherwise,
 *  so a map another device already wrote is kept. */
export function legacyInboxFoldsToAdopt(state: InboxFoldState): Record<string, boolean> | null {
  if (syncedFolds(state)) return null;
  const legacy = inboxFoldsOf(state);
  return Object.values(legacy).some(Boolean) ? { ...legacy } : null;
}
