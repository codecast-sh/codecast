// Which inbox sections are folded, the same on every device.
//
// The one home is the person's synced list, `clientState.ui.inbox_folds`
// (stamped, so the newest fold anywhere wins): the keys of the folded
// sections. It is a list of strings, never an object keyed by section: a
// section's key can carry a folder or label name, and the server refuses a
// field name that is not plain ASCII, which would park the write and every
// preference write queued behind it. A device that has not received a list yet
// reads the map it kept for itself before folds were shared (the store's
// `collapsedSections`, no longer written), until its first fold or the server's
// list replaces it.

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
const _foldsBySource = new WeakMap<object, Record<string, boolean>>();
// The last synced list read, by content: a server echo hands back an equal
// list in a new array, and a subscriber should not wake for it.
let _lastSynced: { sig: string; folds: Record<string, boolean> } | null = null;

function syncedFolds(state: InboxFoldState): readonly string[] | undefined {
  const folds = (state.clientState?.ui as { inbox_folds?: unknown } | null | undefined)?.inbox_folds;
  return Array.isArray(folds) ? folds : undefined;
}

/** The folded sections by section key; a section that is open has no entry.
 *  Returns the same object until a fold changes, so a store subscription to it
 *  wakes only then. */
export function inboxFoldsOf(state: InboxFoldState): Record<string, boolean> {
  const synced = syncedFolds(state);
  if (synced) {
    let folds = _foldsBySource.get(synced);
    if (!folds) {
      const sig = JSON.stringify(synced);
      if (_lastSynced?.sig === sig) folds = _lastSynced.folds;
      else {
        folds = {};
        for (const key of synced) if (typeof key === "string") folds[key] = true;
        _lastSynced = { sig, folds };
      }
      _foldsBySource.set(synced, folds);
    }
    return folds;
  }
  const legacy = state.collapsedSections;
  if (!legacy) return NO_FOLDS;
  let folds = _foldsBySource.get(legacy);
  if (!folds) {
    folds = {};
    for (const key of Object.keys(legacy)) if (legacy[key]) folds[LEGACY_PHONE_FOLD_KEYS[key] ?? key] = true;
    _foldsBySource.set(legacy, folds);
  }
  return folds;
}

/** The whole list after a tap on one section's heading: the key joins it, or
 *  leaves it. */
export function toggledInboxFolds(state: InboxFoldState, key: string): string[] {
  const folded = Object.keys(inboxFoldsOf(state));
  return folded.includes(key) ? folded.filter((k) => k !== key) : [...folded, key];
}

/** The list a device hands to the account once: the folds it kept for itself,
 *  when the account holds no list and something here is folded. Null otherwise,
 *  so a list another device already wrote is kept. */
export function legacyInboxFoldsToAdopt(state: InboxFoldState): string[] | null {
  if (syncedFolds(state)) return null;
  const folded = Object.keys(inboxFoldsOf(state));
  return folded.length > 0 ? folded : null;
}
