import { useCallback, useMemo, useState } from "react";
import { useAction } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import type { Overview } from "@codecast/convex/convex/lib/sessionOverviewShape";
import { useInboxStore } from "../store/inboxStore";
import { useDropGoneRow } from "./useDropGoneRow";
import { useSyncCollection } from "./useSyncCollection";
import { useWatchEffect } from "./useWatchEffect";

type OverviewAnswer = { overview: Overview | null; due: number | null; writing: boolean; failed: boolean };

const writtenAt = (row: OverviewAnswer | undefined) => row?.overview?.generated ?? 0;

/** The panel must stay open this long before it asks for a summary: moving
 *  through the inbox starts no model calls. */
export const OVERVIEW_DWELL_MS = 2500;

/** One session's overview. It lives in the store (`sessionOverviews`, one row
 *  per session), fed by the shared row on the server, so a session opened
 *  again paints the story it had at once. The server says when the next
 *  summary may be written (`due`); whichever open panel gets there first
 *  writes it for everyone. `busy`: a summary is being written, here or from
 *  another window. `failed`: the last attempt wrote nothing, and `retry` asks
 *  for another. */
export function useSessionOverview(conversation_id: Id<"conversations">) {
  const feed = useMemo(() => ({
    select: (answer: OverviewAnswer | null) => (answer ? [{ ...answer, _id: conversation_id, conversation_id }] : null),
  }), [conversation_id]);
  const { data, refused } = useSyncCollection("sessionOverviews", api.storyMode.getOverview, { conversation_id }, feed);
  useDropGoneRow("sessionOverviews", conversation_id, refused);
  const row = useInboxStore((s) => (s as any).sessionOverviews?.[conversation_id] as OverviewAnswer | undefined);
  const generate = useAction(api.storyMode.generateOverview);
  const [calling, setCalling] = useState(false);
  // The call was cut off (offline, a server restart), so only the server knows how it went:
  // this holds the time of the summary shown when it started, and a newer one means it finished.
  const [lost, setLost] = useState<number | null>(null);
  const run = useCallback((retry: boolean) => {
    const before = writtenAt((useInboxStore.getState() as any).sessionOverviews?.[conversation_id]);
    setCalling(true);
    setLost(null);
    generate({ conversation_id, ...(retry ? { retry } : {}) }).catch(() => setLost(before)).finally(() => setCalling(false));
  }, [conversation_id, generate]);
  // The live answer, never the cached row: a deadline from an earlier visit has usually been met since.
  const due = (data as OverviewAnswer | null | undefined)?.due;
  useWatchEffect(() => {
    if (due == null) return;
    const deadline = Math.max(Date.now() + OVERVIEW_DWELL_MS, due);
    // A background tab catches up once it becomes visible.
    const start = () => {
      if (document.hidden || Date.now() < deadline) return;
      document.removeEventListener("visibilitychange", start);
      run(false);
    };
    const timer = setTimeout(start, deadline - Date.now() + 1);
    document.addEventListener("visibilitychange", start);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", start);
    };
  }, [due, run]);
  const retry = useCallback(() => run(true), [run]);
  const busy = calling || !!row?.writing;
  return { overview: row?.overview ?? undefined, busy, failed: !busy && (lost === writtenAt(row) || !!row?.failed), retry };
}
