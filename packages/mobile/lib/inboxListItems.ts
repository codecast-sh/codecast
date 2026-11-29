// The phone inbox list's lines (app/(tabs)/inbox.tsx): a section is its
// heading and its rows, and the flat views' one "All" run marks each row
// drawn under its card and counts as web's rail does. No React Native here,
// so lib/inboxListItems.test.ts reads the lines the list draws.
import type { ReactNode } from 'react';
import { drawnUnderParentIds, flatHeaderCount, type InboxSession } from '@codecast/web/store/inboxStore';
import { groupSharedBlockers, type SharedBlockerGroup } from '@codecast/shared/contracts';

/** One line of the inbox list: a section's heading, a session row, or a whole
 *  state (the skeleton, an empty inbox). The list is virtualized, so only the
 *  lines near the screen are mounted, whatever the account holds. */
export type InboxListItem =
  | { kind: 'header'; key: string; section: string; label: string; color?: string; count: number; collapsed: boolean }
  | { kind: 'row'; key: string; session: InboxSession; underParent?: boolean }
  | { kind: 'node'; key: string; node: ReactNode };

/** A section's heading and, open, its `lead` lines and its rows. `count` is
 *  the header number when it is not the rows' (the chokepoint's section
 *  count), and `underParent` the rows drawn under their card. */
export function sectionItems(label: string, items: readonly InboxSession[], opts: { key: string; collapsed: boolean; color?: string; count?: number; underParent?: ReadonlySet<string>; lead?: readonly InboxListItem[] }): InboxListItem[] {
  const lead = opts.lead ?? [];
  if (items.length === 0 && lead.length === 0) return [];
  const { key, collapsed, color, underParent } = opts;
  const out: InboxListItem[] = [{ kind: 'header', key: `h:${key}`, section: key, label, color, count: opts.count ?? items.length, collapsed }];
  // Cards drawn above the rows (Needs You's shared blocker cards).
  if (!collapsed) out.push(...lead);
  if (!collapsed) for (const session of items) out.push({ kind: 'row', key: `${key}:${session._id}`, session, underParent: underParent?.has(session._id) });
  return out;
}

/** The flat views' "All" run (flatViewSessions' list): a subagent hoisted
 *  under its card reads as drawn there (rowWithOwner), and the header leaves
 *  out the children their sessions own, as web's does (flatHeaderCount). */
export function flatAllItems(flat: readonly InboxSession[], subsByParent: ReadonlyMap<string, readonly InboxSession[]>, opts: { collapsed: boolean; color?: string; meId: string | null | undefined }): InboxListItem[] {
  const { meId, ...look } = opts;
  const underParent = drawnUnderParentIds(flat, subsByParent);
  return sectionItems('All', flat, { key: 'all', ...look, count: flatHeaderCount(flat, underParent, meId), underParent });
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
