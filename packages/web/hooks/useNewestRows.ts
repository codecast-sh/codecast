// The newest rows of a session the server holds, for the two things that need them beyond the live tail (useConversationMessages):
// rows that landed below the newest row the window holds, and the read Delete now makes before it asks (store/temporaryReview).
import { useCallback, useEffect, type MutableRefObject } from "react";
import { useConvex } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { MESSAGE_PAGE_SIZE } from "../store/cacheRetention";
import { useInboxStore } from "../store/inboxStore";
import { registerTailRefetcher } from "../store/temporarySlice";
import { putNewestPage, registerReviewWindow } from "../store/temporaryReview";
import { shareTokenArg } from "../lib/shareTokenScope";
import type { Message } from "./useConversationMessages";

export function useNewestRows(conversationId: string, convId: Id<"conversations">, canQuery: boolean, normalMode: boolean, shown: MutableRefObject<readonly Message[]>, leaveTarget: MutableRefObject<() => void>) {
  const convex = useConvex();
  // The newest rows the server holds, ADDED to the window (never in place of it: a person who loaded 400 rows keeps them). `rows`
  // bounds the read to what is missing. For a Delete now the server refused because something landed behind its dialog
  // (store temporarySlice requestTailRefetch) and for a count that went up with no row to show for it (a machine whose clock runs
  // ahead dated the newest row, so the next messages sit under it, where neither the live tail nor a forward read reaches).
  const fetchMissing = useCallback(async (rows: number = MESSAGE_PAGE_SIZE) => {
    try {
      const res: any = await convex.query(api.conversations.listMessages, { conversation_id: convId, paginationOpts: { numItems: Math.min(rows, MESSAGE_PAGE_SIZE), cursor: null }, ...shareTokenArg(conversationId) });
      if (res?.page?.length) useInboxStore.getState().mergeMessages(conversationId, [...res.page].reverse(), "append");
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
      read: () => convex.query(api.sessionDelete.readForPress, { conversation_id: convId, nonce: Math.random().toString(36).slice(2), ...shareTokenArg(conversationId) }) as Promise<any>,
      connected: () => convex.connectionState?.().isWebSocketConnected ?? true,
      shown: () => shown.current,
      put: (read) => { leaveTarget.current(); putNewestPage(conversationId, read); },
    });
  }, [canQuery, convex, convId, conversationId, shown, leaveTarget]);
  return fetchMissing;
}
