// The inbox's priority tags and Priorities view on the phone, in web's order
// and words (web store/priorityOrder, a leaf the shared inbox store already
// brings into the bundle). In every view a row filed under one of the
// viewer's priorities carries its rank and title, and its workspace's mark
// when that is not the active one. The Priorities view also sorts each status
// section by that priority's rank in whichever workspace holds it (the active
// workspace's first on a tie, then its milestone), every other session after
// in the order it had. Pinned keeps the person's order, so the inbox does not
// pass it through `sort`.
import { priorityOrderSig, priorityPlaceReader, rankLabelOf, sortByPriority, type PriorityOrderState, type PriorityRankLabel } from '@codecast/web/store/priorityOrder';

type Linked = { priority_id?: string | null; priority_step_key?: string | null };

export type PriorityInboxView = {
  sort: <T extends Linked>(rows: T[]) => T[];
  rankOf: (s: Linked) => PriorityRankLabel;
  /** A row's standing, what the Priority sort orders by (store/inboxArrange arrangeRows). */
  placeOf: ReturnType<typeof priorityPlaceReader>;
};

/**
 * What the view wakes on, as web's panel does: each session's priority link,
 * each priority's owner, rank and milestones, other workspaces' ranks, the
 * viewer and the active workspace. A link that changes re-sorts the list.
 */
export const priorityInboxSig = priorityOrderSig;

/** Over the store's state: its current session rows are where a session's link is read (a placed row can be an older copy). `sorts`: the Priority sort is on, else rows keep their order. */
export function priorityInboxView(state: PriorityOrderState, sorts = true): PriorityInboxView {
  // The phone feeds the active workspace's `priorities` only while the Priorities view (`sorts`) is up: elsewhere its cached rows may be stale.
  const placeOf = priorityPlaceReader(state, { activeRowsLive: sorts });
  return {
    sort: (rows) => (sorts ? sortByPriority(rows, placeOf) : rows),
    rankOf: (s) => rankLabelOf(placeOf(s)),
    placeOf,
  };
}
