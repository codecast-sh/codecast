// The rail's cards under a chip filter, as each view draws them. The panel
// draws through these (filterRail, then each view's own grouping), and the
// Filter menu counts through the same calls for a row's resulting filter
// (GlobalSessionPanel cardsFor), so a row's total and ⇧ preview are the cards
// its click leaves. A card is one row of the list: a session card, a shared
// blocker card, a decision group. Rows a card nests stay part of it; the
// hidden buckets (Stashed, Closed) are not the list. No React here.
import { groupSharedBlockers, isClosedSession } from "@codecast/shared/contracts";
import { chipFilterSection, chipMatchesSession, sessionPlacement, useInboxStore, type ChipFilterOpts, type InboxSession } from "../store/inboxStore";
import type { ProjectFilterTerm } from "../store/filterTerms";
import type { NestedRows } from "../store/filterPreview";
import { splitHostedStops } from "../lib/hostedNotice";

/** The chip filter as a predicate, null while no term is on. */
export type ChipMatch = { match: (s: InboxSession) => boolean; projectFilters: readonly ProjectFilterTerm[] } | null;

export function chipMatchOf(opts: ChipFilterOpts): ChipMatch {
  if (!opts.projectFilters?.length && !opts.bucketFilters?.length) return null;
  return { match: (s) => chipMatchesSession(s, opts), projectFilters: opts.projectFilters ?? [] };
}

/** The chip by session id (the Decisions section's asks), undefined with no chip. */
export function matchesIdOf(chip: ChipMatch): ((id: string) => boolean) | undefined {
  if (!chip) return undefined;
  return (id) => {
    const sess = (useInboxStore.getState().sessions as Record<string, InboxSession | undefined>)[id];
    return !!sess && chip.match(sess);
  };
}

/** The placed lists, before any filter. */
export type RailRows = {
  questions: InboxSession[];
  pinned: InboxSession[];
  newSessions: InboxSession[];
  needsInput: InboxSession[];
  done: InboxSession[];
  dormant: InboxSession[];
  working: InboxSession[];
  snoozed: InboxSession[];
  stashed: InboxSession[];
  dismissed: InboxSession[];
  subsByParent: NestedRows;
};

// Stashed and Closed list what was active within this window: a bulk cleanup
// stamps thousands at once, and the window hides that noise.
const DISMISSED_VISIBLE_MS = 45 * 24 * 60 * 60 * 1000;

/** Every placed list through the one chip filter (chipFilterSection: a card
 *  stays when a session nested under it matches). Needs You splits off the
 *  hosted conversations that ended on a stop. */
export function filterRail(rows: RailRows, chip: ChipMatch, messagesOf: Parameters<typeof splitHostedStops>[1], now: number) {
  const keep = (items: readonly InboxSession[]) => (chip ? chipFilterSection(items, rows.subsByParent, chip.match) : [...items]);
  // Decisions lists only what asks the person something. A role session that
  // stands in for an asking card the chip dropped has no ask there (its own
  // decisions draw from the queue), so it files where its own placement puts it.
  const asking = new Set(rows.questions.map((s) => s._id));
  const standIns: Partial<Record<string, InboxSession[]>> = {};
  const questions = keep(rows.questions).filter((s) => {
    if (asking.has(s._id)) return true;
    (standIns[sessionPlacement(s, now).bucket] ??= []).push(s);
    return false;
  });
  const keepWith = (items: readonly InboxSession[], bucket: string) => [...keep(items), ...(standIns[bucket] ?? [])];
  const { asks: needsInput, stopped } = splitHostedStops(keepWith(rows.needsInput, "needs_input"), messagesOf);
  const cutoff = now - DISMISSED_VISIBLE_MS;
  const retiredAt = (s: InboxSession) => s.inbox_dismissed_at || s.inbox_killed_at || s.dismissed_at || s.updated_at || 0;
  // A kill or a close is the person's own act, never bulk noise: the shelf pages old ones in on purpose.
  const dismissed = keep(rows.dismissed).filter((s) => !!s.inbox_killed_at || isClosedSession(s) || (s.updated_at ?? 0) >= cutoff).sort((a, b) => retiredAt(b) - retiredAt(a));
  const stashed = keep(rows.stashed).filter((s) => (s.updated_at ?? 0) >= cutoff).sort((a, b) => (b.inbox_stashed_at || b.updated_at || 0) - (a.inbox_stashed_at || a.updated_at || 0));
  return {
    questions,
    pinned: keepWith(rows.pinned, "pinned"),
    newSessions: keepWith(rows.newSessions, "new"),
    needsInput,
    stopped,
    done: keepWith(rows.done, "done"),
    dormant: keepWith(rows.dormant, "dormant"),
    working: keepWith(rows.working, "working"),
    snoozed: keep(rows.snoozed),
    dismissed,
    stashed,
  };
}
export type FilteredRail = ReturnType<typeof filterRail>;

/** The settled rows every lens regroups: the asking ones rejoin it, so an asking session still shows under its label. */
export const lensSettledOf = (f: FilteredRail) => [...f.questions, ...f.needsInput, ...f.stopped, ...f.done, ...f.dormant];
/** The active set every lens (and the trigger view) groups, pinned rows included. */
export const lensRowsOf = (f: FilteredRail) => [...f.pinned, ...f.newSessions, ...lensSettledOf(f), ...f.working];

/** The Status view's cards below Decisions: Needs You draws each shared blocker once, in place of its sessions. */
export function statusCardCount(f: FilteredRail): number {
  const { groups, rest } = groupSharedBlockers(f.needsInput);
  return f.pinned.length + f.newSessions.length + groups.length + rest.length + f.stopped.length + f.done.length + f.dormant.length + f.snoozed.length + f.working.length;
}

/** The cards a set of groups draws. */
export const groupedCardCount = (...lists: ReadonlyArray<readonly { items: readonly unknown[] }[] | null | undefined>) =>
  lists.reduce((n, groups) => n + (groups ?? []).reduce((m, g) => m + g.items.length, 0), 0);
