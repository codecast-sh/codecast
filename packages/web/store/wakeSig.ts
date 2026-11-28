// Wake signatures — subscribe to a SIGNATURE of churny store state, not the raw
// object, so a component re-renders only on the changes it actually branches on.
//
// The primitives live in @platform/engine (wakeSig there), including the full
// rationale: rowSigExcluding for one watched row (denylist, fail-safe),
// makeCollectionSig for a whole collection (allowlist projection, memoized by
// collection ref), and stableRefId for folding object-valued fields into a
// signature. Codecast's canonical users: sessionsWakeSig (inbox sidebar) and
// useConversationMessages (open conversation vs heartbeats). TIME-driven
// transitions are not field changes — pair a signature with hooks/useCoarseNow,
// never widen it back out to churny fields.
import { rowSigExcluding } from "@platform/engine";

export { stableRefId, rowSigExcluding, makeCollectionSig } from "@platform/engine";

/**
 * The ui prefs one page alone reads (its own view controls), each with the
 * stamp updateClientUI writes beside it. An app-shell subscriber that needs
 * clientState.ui signs it without them (shellUiSig), so a press on that page
 * re-renders that page alone. Only a key no shell surface reads belongs here:
 * the list fails safe, since a key left out costs a re-render, never a stale screen.
 */
const PAGE_LOCAL_UI_KEYS: ReadonlySet<string> = new Set(["priorities_view", "priorities_view:ts"]);

/** clientState.ui as the app shell reads it: every pref but the page-local ones. */
export const shellUiSig = (ui: Record<string, any> | null | undefined): string => rowSigExcluding(ui, PAGE_LOCAL_UI_KEYS);
