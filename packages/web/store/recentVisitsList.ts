import { isApplyingViewHistory } from "../lib/inboxViewHistory";

// One ordered list behind every "recently visited" surface, whose head is the
// place on screen (marked current; Ctrl+Tab starts below it). Entries hold ids
// + a label snapshot; display text resolves live at render (lib/recentVisits).
//   kind "session" — key is the conversation id
//   kind "view"    — key "label:<bucketId>" or "project:<name>" (chip filters)
//   kind "page"    — key "page:<path>" (in-shell tab navigation)
export type RecentVisit = {
  kind: "session" | "view" | "page";
  key: string;
  ts: number;
  label?: string;
  path?: string;
};

const RECENT_VISITS_CAP = 30;

export function recordVisitInDraft(draft: any, visit: Omit<RecentVisit, "ts">, opts?: { belowCurrent?: boolean }) {
  // History traversal re-applies view filters through the same setters that
  // record visits — replaying the past must not rewrite the recents order.
  if (isApplyingViewHistory()) return;
  const list: RecentVisit[] = draft.recentVisits ?? [];
  // A page is one place whatever its query says (a search's terms, a
  // canonicalized deep link): the newest spelling replaces the older.
  const pageOf = (v: Omit<RecentVisit, "ts">) => (v.kind === "page" ? (v.path ?? v.key.slice(5)).split(/[?#]/)[0] : null);
  const page = pageOf(visit);
  const next = list.filter((v) => v.key !== visit.key && (page === null || pageOf(v) !== page));
  // belowCurrent: not on screen yet (a session started unopened). A visit that
  // already is the head (a blank you are typing into) stays the place on screen.
  const below = opts?.belowCurrent && next.length && list[0]?.key !== visit.key;
  next.splice(below ? 1 : 0, 0, { ...visit, ts: Date.now() });
  if (next.length > RECENT_VISITS_CAP) next.length = RECENT_VISITS_CAP;
  draft.recentVisits = next;
}
