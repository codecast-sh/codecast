// /priorities at a glance (both apps may read it, so relative imports only):
// folding its headings and the one line a folded heading says, each person's
// milestone counts by state, and the sessions the viewer started on
// teammates' priorities ("helping on").
import type { PriorityRow, PriorityStep } from "@codecast/shared/contracts/priorities";
import { isClosedSession } from "@codecast/shared/contracts/priorityDerive";
import type { DrawnMark } from "../store/inboxMark";
import { milestoneLinksOf } from "./priorities";
import { buildModels, sessionRowStatus, type PriorityModel, type SessionLine } from "./priorityList";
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

const SUMMARY_NAMES = 4;
const SUMMARY_TITLES = 2;

/** "A 4 · B 3 · +2": at most `max` parts, then how many more. */
function joinCapped(parts: readonly string[], max: number): string {
  const shown = parts.slice(0, max);
  return [...shown, ...(parts.length > max ? [`+${parts.length - max}`] : [])].join(" · ");
}

/** Count each key in first-seen order. */
function countBy<T>(list: readonly T[], keyOf: (x: T) => string): Array<[string, number, T]> {
  const out = new Map<string, [string, number, T]>();
  for (const x of list) {
    const k = keyOf(x);
    const hit = out.get(k);
    if (hit) hit[1]++;
    else out.set(k, [k, 1, x]);
  }
  return [...out.values()];
}

/**
 * What a folded heading says on its one line, from its active rows: a
 * workspace section names its people with counts, the viewer first ("You 4 ·
 * Ashot 3"; at most four names, then "+n"); a person section names its
 * workspaces with counts ("Codecast 4 · Union 2"); a group names its first
 * titles ("#1 Title · #2 Title", then "+n"). A person reads as their first
 * name. Empty when nothing active sits under it.
 */
export function foldSummary(
  heading: { key: string; level: "section" | "group" },
  items: readonly NavItem[],
  opts: { workspaceName: (key: string) => string },
): string {
  const rows = items.flatMap((i) => (i.kind === "row" && i.row.status === "active" && i.under.includes(heading.key) ? [i.row] : []));
  if (heading.level === "group") {
    return joinCapped(rows.map((r) => (r.rank != null ? `#${r.rank} ${r.title}` : r.title)), SUMMARY_TITLES);
  }
  if (heading.key.startsWith("person:")) {
    return joinCapped(countBy(rows, (r) => r.workspace).map(([key, n]) => `${opts.workspaceName(key)} ${n}`), SUMMARY_NAMES);
  }
  const people = countBy(rows, (r) => String(r.user_id)).sort((a, b) => Number(b[2].mine) - Number(a[2].mine));
  return joinCapped(people.map(([, n, r]) => `${r.mine ? "You" : r.owner.split(/\s+/)[0] || r.owner} ${n}`), SUMMARY_NAMES);
}

/** Each folded heading's one line (foldSummary), by its key, over every item, the ones it folds away included. */
export function foldSummaries(
  items: readonly SectionItem[],
  folded: ReadonlySet<string>,
  opts: { workspaceName: (key: string) => string },
): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const i of items) if (i.kind === "heading" && folded.has(i.key)) out.set(i.key, foldSummary(i, items, opts));
  return out;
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

// ── Counts ───────────────────────────────────────────────────────────────

export type StateCounts = { needs_you: number; working: number; dormant: number };

/** Active priorities' milestones by state: needs you (done ones that ask included), working, sleeping. */
export function stateCounts(models: readonly PriorityModel[]): StateCounts {
  const counts: StateCounts = { needs_you: 0, working: 0, dormant: 0 };
  for (const model of models) {
    if (model.row.status !== "active") continue;
    for (const m of model.milestones) {
      const kind = m.state.kind;
      if (kind === "needs_you" || kind === "working" || kind === "dormant") counts[kind]++;
    }
  }
  return counts;
}

export type StateCountKind = keyof StateCounts;

/** A person heading's milestone counts by state, whose they are ("you" or a first name), and the person's id for a pick. */
export type PersonCounts = { uid: string; who: string; counts: StateCounts };

/**
 * Each person heading's milestone counts by state (stateCounts) over the
 * rows under it, by its key: a person section in Person then workspace, a
 * person group in Workspace then person (a heading whose last segment is
 * `person:<uid>`). `who` is "you" for the viewer's own, else the owner's
 * first name. `models` holds each row's model by its short id.
 */
export function countsByPerson(items: readonly SectionItem[], models: ReadonlyMap<string, PriorityModel>): ReadonlyMap<string, PersonCounts> {
  const out = new Map<string, PersonCounts>();
  for (const h of items) {
    if (h.kind !== "heading") continue;
    const inner = h.key.slice(h.key.lastIndexOf("/") + 1);
    if (!inner.startsWith("person:")) continue;
    const under = items.flatMap((i) => (i.kind === "row" && i.under.includes(h.key) ? [i.row] : []));
    if (!under.length) continue;
    const first = under[0];
    out.set(h.key, {
      uid: inner.slice("person:".length),
      who: first.mine ? "you" : first.owner.split(/\s+/)[0] || first.owner,
      counts: stateCounts(under.flatMap((r) => models.get(r.short_id) ?? [])),
    });
  }
  return out;
}

/** The counts a person heading draws, in this order: needs you, working, sleeping. */
export const STATE_COUNT_KINDS: readonly StateCountKind[] = ["needs_you", "working", "dormant"];

/** A count in words: "2 need you", "1 needs Ashot" (`who` is "you" or a first name), "3 working", "1 sleeping". */
export function stateCountLabel(kind: StateCountKind, n: number, who: string): string {
  if (kind === "needs_you") return `${n} ${n === 1 ? "needs" : "need"} ${who}`;
  return `${n} ${kind === "working" ? "working" : "sleeping"}`;
}

// ── Helping on ───────────────────────────────────────────────────────────

export type HelpingItem = { row: PriorityRow; step: PriorityStep; session: SessionLine };

/** The word a helping item's mark says, as a milestone's session row prints it (components/priorities/Connected SessionItem). */
export function helpingWord(item: HelpingItem): string {
  const { mark, shipped } = sessionRowStatus(item.session);
  return shipped ? "Shipped" : SESSION_STATUS[mark].word;
}

/** A helping item in full, for its title and accessible name: "Priority — milestone — session title — Working". */
export const helpingTitle = (item: HelpingItem): string =>
  [item.row.title, item.step.title, item.session.title, helpingWord(item)].filter(Boolean).join(" — ");

/** The order of the marks the lines draw: needs you (an error asks too), working, sleeping, idle, then the rest. */
const HELP_ORDER: Partial<Record<SessionStatus, number>> = { needs_you: 0, error: 0, working: 1, starting: 1, shipping: 1, dormant: 2, idle: 3 };
const helpOrder = (item: HelpingItem) => HELP_ORDER[sessionRowStatus(item.session).mark] ?? 4;

/**
 * The live sessions the viewer started on milestones of teammates' active
 * priorities, outside hidden workspaces, none stashed and none whose row
 * draws Done or Closed, by the mark each line
 * draws: needs you, working, sleeping, idle,
 * then by the priority's rank and title. A session on two milestones is
 * listed once, at its first (rank, then step order). `live` answers what the
 * inbox draws, as buildModels takes it.
 */
export function helpingOn(
  rows: readonly PriorityRow[],
  hidden: readonly string[],
  live: (conversationId: string) => DrawnMark | undefined,
): HelpingItem[] {
  const candidates = rows
    .filter((r) => !r.mine && r.status === "active" && !hidden.includes(r.workspace))
    .filter((r) => milestoneLinksOf(r).some((l) => l.sessions.some((s) => s.started_by_viewer === true)))
    .sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.title.localeCompare(b.title));
  const seen = new Set<string>();
  const items: HelpingItem[] = [];
  for (const model of buildModels(candidates, undefined, live, [])) {
    for (const m of model.milestones) {
      for (const session of m.sessions) {
        // A stashed session is set aside: nobody is on the milestone through it (buildModels).
        if (session.started_by_viewer !== true || isClosedSession(session) || session.mark === "stashed" || seen.has(session.conversation_id)) continue;
        // A session the inbox draws Done reads idle in the milestone vocabulary (lineOf): its row's mark says it is finished.
        const { mark } = sessionRowStatus(session);
        if (mark === "done" || mark === "killed") continue;
        seen.add(session.conversation_id);
        items.push({ row: model.row, step: m.step, session });
      }
    }
  }
  // Stable: within a state, the rank-then-title order above stands.
  return items.sort((a, b) => helpOrder(a) - helpOrder(b));
}
