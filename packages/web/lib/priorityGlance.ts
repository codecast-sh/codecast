// /priorities at a glance (both apps may read it, so relative imports only):
// folding its headings and the one line a folded heading says, each person's
// milestone counts by state, and the sessions the viewer started on
// teammates' priorities ("helping on").
import type { PriorityRow, PriorityStep } from "@codecast/shared/contracts/priorities";
import { isClosedSession } from "@codecast/shared/contracts/priorityDerive";
import type { DrawnMark } from "../store/inboxMark";
import { milestoneLinksOf } from "./priorities";
import { buildModels, type PriorityModel, type SessionLine } from "./priorityList";
import type { NavItem } from "./priorityNav";

// ── Folds ────────────────────────────────────────────────────────────────

/** The heading folded or unfolded; folds of headings not on the page (another grouping's) are kept. */
export function toggleFold(collapsed: readonly string[], key: string): string[] {
  return collapsed.includes(key) ? collapsed.filter((k) => k !== key) : [...collapsed, key];
}

/** Every heading the list draws, in page order. */
export function headingKeys(items: readonly NavItem[]): string[] {
  return items.flatMap((i) => (i.kind === "heading" ? [i.key] : []));
}

/** Collapse all: every heading drawn folded. Expand all is `[]`. */
export const foldAll = (items: readonly NavItem[]): string[] => headingKeys(items);

/** Every heading drawn is folded (and there is one). */
export function isAllFolded(collapsed: readonly string[], items: readonly NavItem[]): boolean {
  const keys = headingKeys(items);
  return keys.length > 0 && keys.every((k) => collapsed.includes(k));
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

// ── Helping on ───────────────────────────────────────────────────────────

export type HelpingItem = { row: PriorityRow; step: PriorityStep; session: SessionLine };

const HELP_ORDER: Record<string, number> = { needs_you: 0, working: 1, dormant: 2, idle: 3 };

/**
 * The live sessions the viewer started on milestones of teammates' active
 * priorities, outside hidden workspaces: needs you, working, sleeping, idle,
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
        if (session.started_by_viewer !== true || isClosedSession(session) || seen.has(session.conversation_id)) continue;
        seen.add(session.conversation_id);
        items.push({ row: model.row, step: m.step, session });
      }
    }
  }
  // Stable: within a state, the rank-then-title order above stands.
  return items.sort((a, b) => (HELP_ORDER[a.session.state] ?? 9) - (HELP_ORDER[b.session.state] ?? 9));
}
