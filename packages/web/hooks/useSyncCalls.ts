import { useMemo } from "react";
import { useConvex } from "convex/react";
import { useWatchEffect } from "./useWatchEffect";
import { api } from "@codecast/convex/convex/_generated/api";
import { applyCollectionFeed, entityIdArgs, useSyncCollection } from "./useSyncCollection";
import { useCollectionRows } from "./useCollectionRows";
import { isConvexId, useInboxStore } from "../store/inboxStore";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { callNeedsPlace, type CallPlace } from "../lib/calls/roomLabels";
import { callOnlyMine } from "../lib/calls/personalCalls";

// The viewer's calls and recordings, local first: transcripts.webListCalls
// feeds `callList` and transcripts.webGetCall feeds `callDetails` (both
// persisted, clientSyncRegistry). Readers paint the cached rows on the first
// frame; the live queries only keep them current.

// Every field a list row draws: the web's history row also shows who spoke,
// whether the huddle is waiting out its idle grace, and a recording's scope.
// Who spoke by id and the record's privacy too: Personal's filter reads them
// (lib/calls/personalCalls).
export const listSig = (c: any) =>
  `${c.title ?? ""}|${c.status}|${c.idle_since ?? ""}|${c.ended_at ?? ""}|${c.summary_at ?? ""}|${c.summary_status ?? ""}|${c.transcribe_status ?? ""}|${c.last_seq ?? ""}|${(c.participants ?? []).map((p: any) => `${p.id}:${p.name}`).join(",")}|${c.rec_shared ? 1 : 0}|${c.rec_readers ?? 0}|${c.private ? 1 : 0}|${c.team_id ?? ""}`;
const newestFirst = (a: any, b: any) => (b.started_at ?? 0) - (a.started_at ?? 0);

/** What one answer of the list is the whole truth about. The list is a delta
 *  overlay (a phone's shorter page must not prune a longer one), so without
 *  this a call the server stops listing stays cached forever: a huddle that
 *  ended with nothing said would read "Live" on every visit, a deleted or
 *  unshared recording would never leave. A full page vouches for everything
 *  back to its oldest call; a short one is everything the server would list.
 *  Older cached calls are outside the window and kept. */
export function callListPruneScope(
  /** The answer as it came: the rows, or Personal's { calls, complete }. */
  answer: any[] | { calls: any[]; complete: boolean } | null | undefined,
  limit: number,
  personalViewer: string | null = null,
) {
  // A Personal walk that stopped at its scan cap vouches for nothing it did
  // not reach: prune nothing by it.
  const rows = Array.isArray(answer) ? answer : answer?.complete ? answer.calls : null;
  if (!Array.isArray(rows)) return undefined;
  const floor = rows.length >= limit ? Math.min(...rows.map((r) => r.started_at ?? 0)) : -Infinity;
  return {
    // Personal's page vouches only for the viewer's own calls; the team's
    // cached calls are outside what it answers for.
    pruneAbsentScope: (row: any) =>
      isConvexId(String(row?._id ?? "")) && (row.started_at ?? 0) >= floor && (personalViewer === null || callOnlyMine(row, personalViewer)),
  };
}

/** The newest page of calls, newest first. `ready` is the first live answer;
 *  before it the cached rows stand in. `error` (with `retry`) is a feed that
 *  failed, for a surface with nothing cached to show instead. */
export function useCallList(
  limit = 50,
  /** The Personal workspace's viewer: the page is walked from their own calls
   *  (transcripts.webListCalls `personal`). */
  personalViewer: string | null = null,
): { calls: any[]; ready: boolean; error?: Error; retry: () => void } {
  const personal = personalViewer !== null;
  const syncOpts = useMemo(() => (data: any) => callListPruneScope(data, limit, personalViewer), [limit, personalViewer]);
  const args = useMemo(() => (personal ? { limit, personal: true } : { limit }), [limit, personal]);
  const { ready, error, retry } = useSyncCollection("callList", api.transcripts.webListCalls, args, { syncOpts, select: callRowsOf });
  const calls = useCollectionRows("callList", { sig: listSig, sort: newestFirst });
  return { calls, ready: ready || !!error, error, retry };
}

const callRowsOf = (d: any) => (Array.isArray(d) ? d : d?.calls ?? null);

const SELECT_ONE = { select: (d: any) => (d ? [d] : null) };

/** One call with its segments. undefined while neither the cache nor the
 *  server has it, null when the server says the viewer cannot read it: a
 *  refusal wins over the cache, so a deleted call or one whose share was
 *  taken back does not keep painting from what this device saw last. */
export function useCallDetail(transcriptId: string | undefined): any | null | undefined {
  const { refused } = useSyncCollection(
    "callDetails",
    api.transcripts.webGetCall,
    entityIdArgs("transcript_id", transcriptId) as any,
    SELECT_ONE,
  );
  const row = useInboxStore((s: any) => (transcriptId ? s.callDetails?.[transcriptId] : undefined));
  return useMemo(() => (refused ? null : row ?? undefined), [row, refused]);
}

/** The calls page's own list size, so the two share one subscription. */
const PREFETCHED_CALL_LIST = 100;
/** Newest calls whose transcripts are read ahead of any open. */
const PREFETCHED_CALL_DETAILS = 5;
const callDetailRead = new Set<string>();

/** Feeder, sync host: the call list and the newest calls' transcripts, so
 *  the calls page and a call opened from a pill, a task or chat paint at once.
 *  Transcripts are one-shot reads; the open call's own feeder keeps it live. */
export function useSyncCallsAhead(): void {
  const convex = useConvex();
  const { calls } = useCallList(PREFETCHED_CALL_LIST);
  const newest = calls.slice(0, PREFETCHED_CALL_DETAILS).map((c: any) => String(c._id)).filter(isConvexId).join(",");
  useWatchEffect(() => {
    const held = (useInboxStore.getState() as any).callDetails ?? {};
    const need = newest ? newest.split(",").filter((id) => !held[id] && !callDetailRead.has(id)) : [];
    let cancelled = false;
    void (async () => {
      for (const id of need) {
        if (cancelled) return;
        callDetailRead.add(id);
        try {
          const row = await convex.query(api.transcripts.webGetCall, { transcript_id: id } as any);
          if (!cancelled && row) applyCollectionFeed("callDetails", row, SELECT_ONE.select);
        } catch {
          callDetailRead.delete(id);
        }
      }
    })();
    return () => { cancelled = true; };
  }, [convex, newest]);
}

const NO_PLACES: Record<string, CallPlace | null> = {};

/** The server's place names for the calls the store cannot name
 *  (roomLabels.callNeedsPlace), keyed by call id, for callTitle's `place`.
 *  An enrichment with three states per asked call: absent while the answer
 *  is out (callTitle then says the kind's plain word rather than a name it
 *  would take back), the place once answered, and null when the server
 *  named nothing or the query failed, so callTitle may fall back to a guest.
 *  The ids are read as one string out of the store so a write that changes
 *  none of the answers re-renders nothing. */
export function useCallPlaces(calls: any[]): Record<string, CallPlace | null> {
  const ids = useInboxStore((s: any) =>
    calls
      .filter((c) => c && isConvexId(String(c._id ?? "")) && callNeedsPlace(c, s))
      .map((c) => String(c._id))
      .sort()
      .join(","),
  );
  const { data, error } = useQueryNoThrow(
    api.transcripts.webCallPlaces,
    ids ? { transcript_ids: ids.split(",") as any } : "skip",
  );
  return useMemo(() => {
    if (!ids || (data === undefined && !error)) return NO_PLACES;
    const out: Record<string, CallPlace | null> = {};
    for (const id of ids.split(",")) out[id] = (data as Record<string, CallPlace> | undefined)?.[id] ?? null;
    return out;
  }, [ids, data, error]);
}

/** The viewer's own voice samples: how many, how many seconds, the last
 *  added (voiceprints.myVoiceprint, registry `myVoiceprint`). undefined until
 *  the cache or the server has it. The switch is currentUser.voice_id_enabled.
 *  Write through the store's setVoiceIdEnabled and deleteMyVoiceprints. */
export function useMyVoiceprint(): { count: number; seconds: number; last_added_at: number | null } | undefined {
  useSyncCollection("myVoiceprint", api.voiceprints.myVoiceprint, {});
  return useInboxStore((s: any) => s.myVoiceprint ?? undefined);
}
