// The phone inbox list's lines (app/(tabs)/inbox.tsx): a section is its
// heading and its rows, and the flat views' one "All" run marks each row
// drawn under its card and counts as web's rail does. No React Native here,
// so lib/inboxListItems.test.ts reads the lines the list draws.
import type { ReactNode } from 'react';
import { drawnUnderParentIds, flatHeaderCount, isOwnedChildRow, type InboxSession } from '@codecast/web/store/inboxStore';
import { groupSharedBlockers, type SharedBlockerGroup } from '@codecast/shared/contracts';
import type { QueueItem } from '@codecast/web/lib/decisionQueue';

/** One line of the inbox list: a section's heading, a session row, or a whole
 *  state (the skeleton, an empty inbox). The list is virtualized, so only the
 *  lines near the screen are mounted, whatever the account holds. */
export type InboxListItem =
  // `peek`: a folded section's first rows by name. `fixed`: a heading that
  // does not fold (Needs you).
  | { kind: 'header'; key: string; section: string; label: string; color?: string; count: number; collapsed: boolean; peek?: string; fixed?: boolean }
  | { kind: 'row'; key: string; session: InboxSession; underParent?: boolean }
  // One decision waiting on the person, by its question.
  | { kind: 'decision'; key: string; item: QueueItem }
  // A run of decisions too long to list, as one line that opens the queue:
  // its count and the one to answer first (`next`).
  | { kind: 'decisions'; key: string; count: number; next: QueueItem; withLead?: boolean }
  | { kind: 'node'; key: string; node: ReactNode };

/** A section's heading and, open, its `lead` lines and its rows. `count` is
 *  the header number when it is not the rows' (the chokepoint's section
 *  count), and `underParent` the rows drawn under their card. */
export function sectionItems(label: string, items: readonly InboxSession[], opts: { key: string; collapsed: boolean; color?: string; count?: number; underParent?: ReadonlySet<string>; lead?: readonly InboxListItem[]; titleOf?: (session: InboxSession) => string }): InboxListItem[] {
  const lead = opts.lead ?? [];
  if (items.length === 0 && lead.length === 0) return [];
  const { key, collapsed, color, underParent, titleOf } = opts;
  // Folded, the heading names what it holds, so the list still says something.
  const peek = collapsed && titleOf ? foldedPeek(items.map(titleOf)) : undefined;
  const out: InboxListItem[] = [{ kind: 'header', key: `h:${key}`, section: key, label, color, count: opts.count ?? items.length, collapsed, ...(peek ? { peek } : {}) }];
  // Cards drawn above the rows (Needs You's shared blocker cards).
  if (!collapsed) out.push(...lead);
  if (!collapsed) for (const session of items) out.push({ kind: 'row', key: `${key}:${session._id}`, session, underParent: underParent?.has(session._id) });
  return out;
}

/** The flat views' "All" run (flatViewSessions' list): a subagent hoisted
 *  under its card reads as drawn there (rowWithOwner), and the header leaves
 *  out the children their sessions own, as web's does (flatHeaderCount). */
export function flatAllItems(flat: readonly InboxSession[], subsByParent: ReadonlyMap<string, readonly InboxSession[]>, opts: { collapsed: boolean; color?: string; meId: string | null | undefined; titleOf?: (session: InboxSession) => string }): InboxListItem[] {
  const { meId, ...look } = opts;
  const underParent = drawnUnderParentIds(flat, subsByParent);
  return sectionItems('All', flat, { key: 'all', ...look, count: flatHeaderCount(flat, underParent, meId), underParent });
}

/** The cards a flat "All" run counts (flatHeaderCount's rule): its rows less
 *  the children their sessions own drawn under that card. A subagent drawn as
 *  a card of its own (Full rows) counts, so the Filter's counts and the title
 *  read what the list draws in every subagent mode. */
export function flatCountRows(flat: readonly InboxSession[], subsByParent: ReadonlyMap<string, readonly InboxSession[]>, meId: string | null | undefined): InboxSession[] {
  const under = drawnUnderParentIds(flat, subsByParent);
  return flat.filter((s) => !(under.has(s._id) && isOwnedChildRow(s, meId)));
}

/** Needs You's lines: sessions stuck on the same machine's setup are one thing
 *  to do, so each group is one `card` above the rows, counted once in place of
 *  its sessions. `count` is the section's own count (undefined: its rows'). */
export function withSharedBlockers(
  rows: InboxSession[],
  count: number | undefined,
  card: (group: SharedBlockerGroup<InboxSession>) => ReactNode,
  section: (rows: InboxSession[], count: number, lead: InboxListItem[]) => InboxListItem[],
): InboxListItem[] {
  const { groups, rest } = groupSharedBlockers(rows);
  const lead: InboxListItem[] = groups.map((group) => ({ kind: 'node', key: `blocker:${group.key}`, node: card(group) }));
  return section(rest, (count ?? rows.length) - (rows.length - rest.length) + groups.length, lead);
}

/** A folded section's first rows by name: "Gemini Neon, Notetaker bot +2". */
export function foldedPeek(titles: readonly string[], shown = 2): string {
  const named = titles.map((t) => t.trim()).filter(Boolean);
  const head = named.slice(0, shown).join(', ');
  const rest = named.length - Math.min(named.length, shown);
  return rest > 0 ? `${head} +${rest}` : head;
}

/** The most decisions Needs you lists one by one; more stack into one line. */
export const INLINE_DECISIONS = 2;

/** Everything that waits on the person, in one block that never folds: each
 *  decision in their queue by its question (past INLINE_DECISIONS, one line
 *  for them all), the sessions that asked something
 *  the queue does not hold (`asking`), then Needs You's blocker cards and
 *  rows. The count is the lines under the heading, so the one number says how
 *  many things are theirs to do. A decision a role's lead holds is in the
 *  queue but is not theirs yet (decisionQueue's waitingOnPerson): it stands
 *  for its session and sits under its own heading after the block, so Needs
 *  you never counts or offers it. */
export function needsYouItems(opts: { decisions: readonly QueueItem[]; asking: readonly InboxSession[]; rows: readonly InboxSession[]; count?: number; lead?: readonly InboxListItem[]; color?: string }): InboxListItem[] {
  const lead = opts.lead ?? [];
  const mine = opts.decisions.filter((d) => !d.heldByRole);
  const withLead = opts.decisions.filter((d) => d.heldByRole);
  const covered = new Set(opts.decisions.map((d) => d.conversationId));
  const asking = opts.asking.filter((s) => !covered.has(s._id));
  const count = mine.length + asking.length + (opts.count ?? opts.rows.length + lead.length);
  const line = (item: QueueItem): InboxListItem => ({ kind: 'decision', key: `decision:${item.key}`, item });
  // A long queue would bury the sessions under it, so past a couple it is one
  // line that opens the Decisions screen; the queue's order puts first the one
  // to answer first.
  const lines = (items: readonly QueueItem[], key: string, withLead?: boolean): InboxListItem[] =>
    items.length > INLINE_DECISIONS ? [{ kind: 'decisions', key, count: items.length, next: items[0], ...(withLead ? { withLead } : {}) }] : items.map(line);
  const out: InboxListItem[] = [];
  if (mine.length + asking.length + lead.length + opts.rows.length > 0) {
    out.push(
      { kind: 'header', key: 'h:needs_you', section: 'needs_you', label: 'Needs you', color: opts.color, count, collapsed: false, fixed: true },
      ...lines(mine, 'decisions:mine'),
      ...asking.map((session): InboxListItem => ({ kind: 'row', key: `questions:${session._id}`, session })),
      ...lead,
      ...opts.rows.map((session): InboxListItem => ({ kind: 'row', key: `needs_input:${session._id}`, session })),
    );
  }
  if (withLead.length > 0) {
    out.push({ kind: 'header', key: 'h:with_lead', section: 'with_lead', label: 'With a lead', count: withLead.length, collapsed: false, fixed: true }, ...lines(withLead, 'decisions:with_lead', true));
  }
  return out;
}

/** The number beside the inbox title: what the headings under it add up to. */
export function listHeaderTotal(items: readonly InboxListItem[]): number {
  let total = 0;
  for (const item of items) if (item.kind === 'header') total += item.count;
  return total;
}
