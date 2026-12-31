// Temporary sessions, fed once and read from the store. useSyncTemporarySessions is the feeder (mounted in useSyncCore, so both apps
// have it); every surface reads the `temporarySessions` collection and the `temporarySettings` singleton through the hooks here and
// writes through the store's temporarySlice. The expiry time is derived, never stored: the session's last activity plus the idle limit.
import { useMemo } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import {
  DEFAULT_TEMPORARY_IDLE_MS,
  temporaryChipLine,
  temporaryComposerWords,
  temporaryDeleteWords,
  ownerIsToldExpired,
  temporaryExpiresAt,
  temporaryStateLine,
  type TemporaryRow,
} from "@codecast/shared/contracts/temporarySessions";
import { useInboxStore } from "../store/inboxStore";
import { useCoarseNow } from "./useCoarseNow";
import { useT } from "./useI18n";
import { useSyncCollection } from "./useSyncCollection";
import { useDeletingIds, useDeletingNow, useGoingAway } from "../store/temporaryDelete";
import { useReviewingDeleteNow } from "../store/temporaryReview";

export function useSyncTemporarySessions(): void {
  useSyncCollection("temporarySessions", api.sessionDelete.listTemporary, {});
  useSyncCollection("temporarySettings", api.sessionDelete.temporarySettings, {});
}

/** The person's idle limit for temporary sessions: their own, else the default. */
export function useTemporaryIdleMs(): number {
  return useInboxStore((s) => s.temporarySettings?.idle_ms ?? DEFAULT_TEMPORARY_IDLE_MS);
}

/** Whether the person's own idle limit has loaded: until it has, the number above is the default and a change is not asked about. */
export function useTemporaryIdleKnown(): boolean {
  return useInboxStore((s) => typeof s.temporarySettings?.idle_ms === "number");
}

/** The words of the switch and the menu row that make a session temporary, from the person's own idle limit ("Delete after 1 hour
 *  idle"). The setting is read as the store holds it, so a limit that has not loaded yet names no number. */
export function useTemporaryDeleteWords(): string {
  const t = useT();
  const idleMs = useInboxStore((s) => s.temporarySettings?.idle_ms) as number | undefined;
  return temporaryDeleteWords(t, idleMs);
}

/** The composer's words for an open session that expired and is not yet deleted: what sending into it does. Null for any other session,
 *  and while a Delete now on it waits for the server: the session is going, so the box does not offer to bring it back. */
export function useTemporaryComposerWords(conversationId: string | undefined | null): string | null {
  const t = useT();
  const phase = useInboxStore((s) => (conversationId ? s.temporarySessions?.[conversationId]?.phase : undefined));
  const going = useGoingAway(conversationId);
  return going ? null : temporaryComposerWords(t, phase);
}

export type TemporaryMark = {
  row: TemporaryRow;
  /** "Expires in 12 minutes" or "Deleted in 3 hours": the whole sentence, for a sheet's title or a tooltip. Null for a notice (no clock). */
  line: string | null;
  /** The same time short enough to never be cut off ("12 min left", "Deleted in 3 hr"): the marker's own text. */
  chip: string | null;
  expiresAt: number;
  /** A Delete now on this session has no answer yet (waited for or not): its marker says "Deleting…" and cannot be pressed again. */
  deleting: boolean;
  /** The read Delete now makes before it asks is out: the control that started it is busy (disabled, a spinner), with the words it had. */
  reviewing: boolean;
};

/** One session's temporary state for its marker: null for an ordinary session. */
export function useTemporaryMark(conversationId: string | undefined | null): TemporaryMark | null {
  const t = useT();
  const row = useInboxStore((s) => (conversationId ? s.temporarySessions?.[conversationId] : undefined)) as TemporaryRow | undefined;
  const lastActive = useInboxStore((s) => (conversationId ? ((s.sessions[conversationId] ?? s.conversations[conversationId]) as any)?.updated_at : undefined)) as number | undefined;
  const idleMs = useTemporaryIdleMs();
  const now = useCoarseNow(30_000);
  // The paint of the press is what an unanswered one leaves unsure: a Keep or a Make temporary since has painted its own state.
  const deleting = useDeletingNow(conversationId) && row?.phase === "expired";
  const reviewing = useReviewingDeleteNow(conversationId);
  return useMemo(() => {
    // A kept session holds only the stamp of its Keep: it has no marker, no clock and no notice.
    if (!row || row.phase === "kept") return null;
    const expiresAt = temporaryExpiresAt(lastActive, row.created_at, idleMs);
    // A delete with no answer yet states no outcome: no countdown, no "Deleted in".
    return { row, expiresAt, deleting, reviewing, line: deleting ? null : temporaryStateLine(t, row, expiresAt, now, idleMs), chip: deleting ? null : temporaryChipLine(t, row, expiresAt, now, idleMs) };
  }, [row, lastActive, idleMs, now, t, deleting, reviewing]);
}

/** What the owner is told about a session the server will not hand over: that it expired (its mark, with the title, when it is deleted
 *  and Keep), once the server has answered that it is not there. An expired temporary session is denied to everyone, its owner included,
 *  so only the owner's own temporary list holds the row, and a non-owner has none: they read the plain note, which tells them nothing
 *  about whether the session exists. A lookup that failed (the server never answered) knows nothing about the row, and nothing is
 *  claimed about it. One rule for the web page and the phone's screen. */
export function useExpiredOwnerMark(conversationId: string | undefined | null, lookupFailed?: boolean): TemporaryMark | null {
  const mark = useTemporaryMark(conversationId);
  return ownerIsToldExpired(mark?.row.phase, lookupFailed) ? mark : null;
}

/** The sessions inside their day after expiry, the one that goes first on top: the "Recently expired" view. */
export function useRecentlyExpired(): TemporaryRow[] {
  const rows = useInboxStore((s) => s.temporarySessions);
  // A session whose Delete now has no answer yet is not in the list: nothing says it was deleted.
  const deleting = useDeletingIds();
  return useMemo(
    () => Object.values(rows ?? {}).filter((r) => r.phase === "expired" && !deleting.split(",").includes(r._id)).sort((a, b) => (a.delete_at ?? 0) - (b.delete_at ?? 0)),
    [rows, deleting],
  );
}
