// /priorities at a glance (both apps may read it, so relative imports only):
// folding its headings, the active priorities under each, and the sessions
// the viewer started on teammates' priorities ("helping on").
import type { PriorityRow } from "@codecast/shared/contracts/priorities";
import type { DrawnMark } from "../store/inboxMark";
import { buildModels, itemsOf, sessionRowStatus, type ItemLine } from "./priorityList";
import { drawnFolds, headingAncestors, type NavItem } from "./priorityNav";
import type { SectionItem } from "./prioritySections";
import { SESSION_STATUS, type SessionStatus } from "./sessionStatus";

// ── Folds ────────────────────────────────────────────────────────────────

/** The heading folded or unfolded; folds of headings not on the page (another grouping's) are kept. */
export function toggleFold(collapsed: readonly string[], key: string): string[] {
  return collapsed.includes(key) ? collapsed.filter((k) => k !== key) : [...collapsed, key];
}

/** Every heading the list draws, in page order. */
export function headingKeys(items: readonly NavItem[]): string[] {
  return items.flatMap((i) => (i.kind === "heading" ? [i.key] : []));
}

/** Collapse all: every heading drawn folded, another grouping's folds kept. Expand all is `[]`. */
export function foldAll(items: readonly NavItem[], collapsed: readonly string[]): string[] {
  return [...new Set([...collapsed, ...headingKeys(items)])];
}

/** Every heading on the page is folded (and there is one); a heading hidden under a folded one is not on the page, so it does not count, and only folds of drawn headings apply (drawnFolds). */
export function isAllFolded(collapsed: readonly string[], items: readonly NavItem[]): boolean {
  const folded = drawnFolds(items, new Set(collapsed));
  const shown = headingKeys(items).filter((k) => !headingAncestors(k).some((a) => folded.has(a)));
  return shown.length > 0 && shown.every((k) => folded.has(k));
}

/**
 * The items a page draws with `folded` headings folded: an item under a
 * folded heading drops out (a row or past fold by its `under`, a heading by
 * its ancestors); a folded heading itself stays, as its one line. Only
 * folds of headings drawn in `items` apply (drawnFolds).
 */
export function visibleItems<T extends NavItem>(items: readonly T[], stored: ReadonlySet<string>): T[] {
  const folded = drawnFolds(items, stored);
  if (!folded.size) return items as T[];
  return items.filter((i) => !(i.kind === "heading" ? headingAncestors(i.key) : i.under).some((h) => folded.has(h)));
}

/** Each heading sectionItems gives no count (a person inside a workspace, a workspace inside a person): the active priorities under it, folded away or not. */
export function activeUnder(items: readonly SectionItem[]): ReadonlyMap<string, number> {
  const out = new Map<string, number>();
  for (const h of items) if (h.kind === "heading" && h.count == null) out.set(h.key, 0);
  for (const i of items) {
    if (i.kind !== "row" || i.row.status !== "active") continue;
    for (const k of i.under) if (out.has(k)) out.set(k, out.get(k)! + 1);
  }
  return out;
}

// ── Helping on ───────────────────────────────────────────────────────────

export type HelpingItem = { row: PriorityRow; session: ItemLine & { kind: "session" } };

/** The word a helping item's mark says, as the session's item row prints it (components/priorities/Items). */
export function helpingWord(item: HelpingItem): string {
  const { mark, shipped } = sessionRowStatus(item.session);
  return shipped ? "Shipped" : SESSION_STATUS[mark].word;
}

/** A helping item in full, for its title and accessible name: "Priority — session title — Working". */
export const helpingTitle = (item: HelpingItem): string =>
  [item.row.title, item.session.title, helpingWord(item)].filter(Boolean).join(" — ");

/** The order of the marks the lines draw: needs you (an error asks too), working, sleeping, idle, then the rest. */
const HELP_ORDER: Partial<Record<SessionStatus, number>> = { needs_you: 0, error: 0, working: 1, starting: 1, shipping: 1, dormant: 2, idle: 3 };
const helpOrder = (item: HelpingItem) => HELP_ORDER[sessionRowStatus(item.session).mark] ?? 4;

const startedHere = (r: PriorityRow) => itemsOf(r).some((i) => i.kind === "session" && i.started_by_viewer);

/**
 * The live sessions the viewer started on teammates' active priorities,
 * outside hidden workspaces, none stashed and none whose row draws Done or
 * Closed, by the mark each line draws: needs you, working, sleeping, idle,
 * then by the priority's rank and title. `live` answers what the inbox
 * draws, as buildModels takes it.
 */
export function helpingOn(
  rows: readonly PriorityRow[],
  hidden: readonly string[],
  live: (conversationId: string) => DrawnMark | undefined,
): HelpingItem[] {
  const candidates = rows
    .filter((r) => !r.mine && r.status === "active" && !hidden.includes(r.workspace) && startedHere(r))
    .sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.title.localeCompare(b.title));
  const seen = new Set<string>();
  const items: HelpingItem[] = [];
  for (const model of buildModels(candidates, undefined, live, [])) {
    for (const line of model.open) {
      if (line.kind !== "session" || !line.started_by_viewer || seen.has(line.id)) continue;
      const { mark } = sessionRowStatus(line);
      if (mark === "done" || mark === "killed" || mark === "stashed") continue;
      seen.add(line.id);
      items.push({ row: model.row, session: line as HelpingItem["session"] });
    }
  }
  // Stable: within a state, the rank-then-title order above stands.
  return items.sort((a, b) => helpOrder(a) - helpOrder(b));
}

/** View options as the page reads them (hooks/usePriorities PrioritiesViewPrefs). */
export type ViewOptionsState = { compact: boolean; showCompleted: boolean; completedOpen: boolean; recentOpen: boolean };
/** Whether View options is off its default: its button's dot, on web and the phone. */
export const viewOffDefault = (v: ViewOptionsState): boolean => v.compact || !v.showCompleted || v.completedOpen || !v.recentOpen; // recently completed starts open by default
