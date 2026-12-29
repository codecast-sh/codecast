// The phone inbox list's lines (app/(tabs)/inbox.tsx): a section is its
// heading and its rows, and the flat views' one "All" run marks each row
// drawn under its card and counts as web's rail does. No React Native here,
// so lib/inboxListItems.test.ts reads the lines the list draws.
import type { ReactNode } from 'react';
import { drawnUnderParentIds, flatHeaderCount, isOwnedChildRow, type InboxSession } from '@codecast/web/store/inboxStore';
import { groupSharedBlockers, type SharedBlockerGroup } from '@codecast/shared/contracts';
import { askingOutsideQueue, type QueueItem } from '@codecast/web/lib/decisionQueue';
import { STATUS_VIEW_ORDER, type StatusViewSection } from '@codecast/web/lib/sessionStatus';

/** One line of the inbox list: a section's heading, a session row, or a whole
 *  state (the skeleton, an empty inbox). The list is virtualized, so only the
 *  lines near the screen are mounted, whatever the account holds. */
export type InboxListItem =
  // `peek`: a folded section's first rows by name.
  | { kind: 'header'; key: string; section: string; label: string; color?: string; count: number; collapsed: boolean; peek?: string }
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

/** The most decisions the section lists one by one; more stack into one line. */
export const INLINE_DECISIONS = 2;

/** The Decisions section, as web's rail has it (InboxDecisionQueue): each
 *  authored ask in the queue by its question, then the sessions asking
 *  something with no authored question (`asking`: a terminal prompt, or an ask
 *  the queue does not hold). A terminal prompt whose session is not in `asking`
 *  (snoozed or closed, so the inbox files it elsewhere) is still in the queue,
 *  and draws as its own line. The number is the queue's length, web's own, so
 *  every item it counts is drawn. A decision a role's lead holds is in the
 *  queue but is not the person's yet, so it lists after theirs and says so. */
export function decisionItems(opts: { queue: readonly QueueItem[]; asking: readonly InboxSession[]; collapsed: boolean; color?: string; titleOf?: (session: InboxSession) => string }): InboxListItem[] {
  const { queue, collapsed, color, titleOf } = opts;
  const asks = queue.filter((d) => d.source === 'decide');
  const asking = askingOutsideQueue(asks, opts.asking);
  const drawnAsRow = new Set(asking.map((s) => s._id));
  const prompts = queue.filter((d) => d.source !== 'decide' && !drawnAsRow.has(d.conversationId));
  if (queue.length === 0 && asking.length === 0) return [];
  // A long queue would bury the sections under it, so past a couple it is one
  // line that opens the Decisions screen; the queue's order puts first the one
  // to answer first.
  const line = (item: QueueItem): InboxListItem => ({ kind: 'decision', key: `decision:${item.key}`, item });
  const lines = (items: readonly QueueItem[], key: string, withLead?: boolean): InboxListItem[] =>
    items.length > INLINE_DECISIONS ? [{ kind: 'decisions', key, count: items.length, next: items[0], ...(withLead ? { withLead } : {}) }]
      : items.map(line);
  const peek = collapsed && titleOf ? foldedPeek([...asks, ...prompts].map((d) => d.question).concat(asking.map(titleOf))) : undefined;
  const header: InboxListItem = { kind: 'header', key: 'h:questions', section: 'questions', label: 'Decisions', color, count: queue.length, collapsed, ...(peek ? { peek } : {}) };
  if (collapsed) return [header];
  return [
    header,
    ...lines(asks.filter((d) => !d.heldByRole), 'decisions:mine'),
    ...lines(asks.filter((d) => d.heldByRole), 'decisions:with_lead', true),
    ...prompts.map(line),
    ...asking.map((session): InboxListItem => ({ kind: 'row', key: `questions:${session._id}`, session })),
  ];
}

/** The status view's lines: each section's own, in the order every device
 *  draws them (web lib/sessionStatus STATUS_VIEW_ORDER). */
export function statusViewItems(sections: Record<StatusViewSection, readonly InboxListItem[]>): InboxListItem[] {
  return STATUS_VIEW_ORDER.flatMap((key) => sections[key]);
}

/** The number beside the inbox title: what the headings under it add up to. */
export function listHeaderTotal(items: readonly InboxListItem[]): number {
  let total = 0;
  for (const item of items) if (item.kind === 'header') total += item.count;
  return total;
}
