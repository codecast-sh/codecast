// The newest rows of a session the server holds, for the two things that need them beyond the live tail (useConversationMessages):
// rows that landed below the newest row the window holds, and the read Delete now makes before it asks (store/temporaryReview).
import { useCallback, useEffect, useRef } from "react";
import { useConvex } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { MESSAGE_PAGE_SIZE } from "../store/cacheRetention";
import { useInboxStore } from "../store/inboxStore";
import { registerTailRefetcher } from "../store/temporarySlice";
import { oldestHeldRow, putNewestPage, registerReviewWindow } from "../store/temporaryReview";
import { shareTokenArg } from "../lib/shareTokenScope";
import type { Message } from "./useConversationMessages";

/** How many pages a read of the newest rows goes on for before it gives up reaching the window. */
const REACH_PAGES = 5;
/** Whether rows read down to `oldest` join the rows held: the window holds that row, or holds nothing older than it. */
const reaches = (held: readonly Message[], oldest: Message | undefined) => !oldest || held.every((m) => m.timestamp >= oldest.timestamp) || held.some((m) => m._id === oldest._id);

export function useNewestRows(conversationId: string, convId: Id<"conversations">, canQuery: boolean, normalMode: boolean) {
  const convex = useConvex();
  // Filled by the hook that draws: the rows on screen, whether older ones are left, and the way out of a message link's window.
  const shownRef = useRef<readonly Message[]>([]);
  const aboveRef = useRef(true);
  const leaveTargetRef = useRef<() => void>(() => {});
  // The newest rows the server holds, ADDED to the window (never in place of it: a person who loaded 400 rows keeps them). `rows`
  // bounds the first read to what is missing. For a Delete now the server refused because something landed behind its dialog
  // (store temporarySlice requestTailRefetch) and for a count that went up with no row to show for it (a machine whose clock runs
  // ahead dated the newest row, so the next messages sit under it, where neither the live tail nor a forward read reaches).
  // Rows are added only where they join the window: the read goes on, a page at a time, until its oldest row is one the window holds
  // (or is older than every row it holds); a session where that is not so within REACH_PAGES gets the rows read in place of the window,
  // with the older rows behind "load older", since rows added across a gap would say nothing is missing.
  const fetchMissing = useCallback(async (rows: number = MESSAGE_PAGE_SIZE) => {
    try {
      const got: Message[] = [];
      let cursor: string | null = null, done = false;
      for (let i = 0; i < REACH_PAGES && !done; i++) {
        const res: any = await convex.query(api.conversations.listMessages, { conversation_id: convId, paginationOpts: { numItems: i ? MESSAGE_PAGE_SIZE : Math.min(rows, MESSAGE_PAGE_SIZE), cursor }, ...shareTokenArg(conversationId) });
        got.push(...(res?.page ?? []));
        cursor = res?.continueCursor ?? null; done = !res?.page?.length || !!res?.isDone;
        if (done || reaches(useInboxStore.getState().messages[conversationId] ?? [], got[got.length - 1])) return void useInboxStore.getState().mergeMessages(conversationId, [...got].reverse(), "append");
      }
      useInboxStore.getState().setMessages(conversationId, [...got].reverse(), { hasMoreAbove: true, initialized: true });
    } catch (err) {
      console.warn("[useConversationMessages] read of the newest rows failed", { conversationId, err });
    }
  }, [convex, convId, conversationId]);
  // eslint-disable-next-line no-restricted-syntax -- registers the re-read for the lifetime of the mount
  useEffect(() => {
    if (!normalMode) return;
    return registerTailRefetcher(conversationId, () => { void fetchMissing(); });
  }, [normalMode, conversationId, fetchMissing]);
  // Delete now reads the end of the session here before it asks. The rows on screen are the hook's own (the window opened on a message
  // link shows another than the store's), and a window that is not showing the newest page leaves its target for it.
  // eslint-disable-next-line no-restricted-syntax -- registers the review window for the lifetime of the mount
  useEffect(() => {
    if (!canQuery) return;
    return registerReviewWindow(conversationId, {
      // A random nonce: the answer is never one the client already holds, and its reading of the server's clock is never an old one.
      // `from` is the oldest row the window shows, in the server's order (oldestHeldRow): the answer compares the window with the server along its
      // whole length.
      read: () => { const first = oldestHeldRow(shownRef.current); return convex.query(api.sessionDelete.readForPress, { conversation_id: convId, nonce: Math.random().toString(36).slice(2), ...(first ? { from: { id: String(first._id), timestamp: first.timestamp } } : {}), ...shareTokenArg(conversationId) }) as Promise<any>; },
      connected: () => convex.connectionState?.().isWebSocketConnected ?? true,
      shown: () => shownRef.current,
      hasMoreAbove: () => aboveRef.current,
      // A window opened on a message link shows rows the store's window does not hold: its rows were compared, not the store's.
      put: (read, add) => { leaveTargetRef.current(); putNewestPage(conversationId, read, add && normalMode); },
    });
  }, [canQuery, normalMode, convex, convId, conversationId]);
  return { fetchMissing, shownRef, aboveRef, leaveTargetRef };
}
