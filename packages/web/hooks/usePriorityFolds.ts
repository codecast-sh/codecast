// /priorities' folded headings over the viewer's stored view (both apps pass
// their own priorities_view pref and setter, so relative imports only): the
// folded set the list filters by (lib/priorityGlance visibleItems), one
// heading's fold, and Collapse all / Expand all over the headings drawn. Every
// output keeps its identity while its inputs do.
import { useCallback, useMemo } from "react";
import { foldAll, isAllFolded, toggleFold } from "../lib/priorityGlance";
import type { SectionItem } from "../lib/prioritySections";

export type PriorityFolds = {
  folded: ReadonlySet<string>;
  toggle: (key: string) => void;
  /** Every heading drawn is folded. */
  allFolded: boolean;
  /** Expand all once every heading drawn is folded, else Collapse all. */
  toggleAll: () => void;
};

export function usePriorityFolds(
  collapsed: readonly string[],
  setCollapsed: (next: string[]) => void,
  items: readonly SectionItem[],
): PriorityFolds {
  const folded = useMemo(() => new Set(collapsed), [collapsed]);
  const allFolded = useMemo(() => isAllFolded(collapsed, items), [collapsed, items]);
  const toggle = useCallback((key: string) => setCollapsed(toggleFold(collapsed, key)), [collapsed, setCollapsed]);
  const toggleAll = useCallback(() => setCollapsed(allFolded ? [] : foldAll(items, collapsed)), [allFolded, items, collapsed, setCollapsed]);
  return useMemo(() => ({ folded, toggle, allFolded, toggleAll }), [folded, toggle, allFolded, toggleAll]);
}
