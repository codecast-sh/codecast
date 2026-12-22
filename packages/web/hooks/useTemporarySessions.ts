// Temporary sessions, fed once and read from the store. useSyncTemporarySessions is the feeder (mounted in useSyncCore, so both apps
// have it); every surface reads the `temporarySessions` collection and the `temporarySettings` singleton through the hooks here and
// writes through the store's temporarySlice. The expiry time is derived, never stored: the session's last activity plus the idle limit.
import { useMemo } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import {
  DEFAULT_TEMPORARY_IDLE_MS,
  temporaryExpiresAt,
  temporaryStateLine,
  type TemporaryRow,
} from "@codecast/shared/contracts/temporarySessions";
import { useInboxStore } from "../store/inboxStore";
import { useCoarseNow } from "./useCoarseNow";
import { useT } from "./useI18n";
import { useSyncCollection } from "./useSyncCollection";

export function useSyncTemporarySessions(): void {
  useSyncCollection("temporarySessions", api.sessionDelete.listTemporary, {});
  useSyncCollection("temporarySettings", api.sessionDelete.temporarySettings, {});
}

/** The person's idle limit for temporary sessions: their own, else the default. */
export function useTemporaryIdleMs(): number {
  return useInboxStore((s) => s.temporarySettings?.idle_ms ?? DEFAULT_TEMPORARY_IDLE_MS);
}

export type TemporaryMark = {
  row: TemporaryRow;
  /** "Expires in 12 minutes" or "Deleted in 3 hours"; null for a notice (no clock). */
  line: string | null;
  expiresAt: number;
};

/** One session's temporary state for its marker: null for an ordinary session. */
export function useTemporaryMark(conversationId: string | undefined | null): TemporaryMark | null {
  const t = useT();
  const row = useInboxStore((s) => (conversationId ? s.temporarySessions?.[conversationId] : undefined)) as TemporaryRow | undefined;
  const lastActive = useInboxStore((s) => (conversationId ? ((s.sessions[conversationId] ?? s.conversations[conversationId]) as any)?.updated_at : undefined)) as number | undefined;
  const idleMs = useTemporaryIdleMs();
  const now = useCoarseNow(30_000);
  return useMemo(() => {
    // A kept session holds only the stamp of its Keep: it has no marker, no clock and no notice.
    if (!row || row.phase === "kept") return null;
    const expiresAt = temporaryExpiresAt(lastActive, row.created_at, idleMs);
    return { row, expiresAt, line: temporaryStateLine(t, row, expiresAt, now, idleMs) };
  }, [row, lastActive, idleMs, now, t]);
}

/** The sessions inside their day after expiry, the one that goes first on top: the "Recently expired" view. */
export function useRecentlyExpired(): TemporaryRow[] {
  const rows = useInboxStore((s) => s.temporarySessions);
  return useMemo(
    () => Object.values(rows ?? {}).filter((r) => r.phase === "expired").sort((a, b) => (a.delete_at ?? 0) - (b.delete_at ?? 0)),
    [rows],
  );
}
