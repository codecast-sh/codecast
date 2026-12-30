import type { ConvexReactClient } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { httpQuery } from "../lib/httpQuery";
import { shareTokenArg } from "../lib/shareTokenScope";
import { useInboxStore } from "../store/inboxStore";

// How useConversationMessages starts a visit: where its live tail is anchored,
// and the one page it reads when nothing is cached.

// The tail anchor for a fresh visit: one ms below the newest cached row, so
// the still-streaming newest row is inside the subscribed range from the first
// frame. null = cold (no cached rows yet); the cold-open effect resolves it
// via IDB hydration or the one-shot snapshot.
// `live`: this visit read every held row after it from the server, or got it
// over the tail. Rows at or before it are as old as the cache they came from.
export type TailState = { id: string; anchor: number | null; live: number | null };
export function initTailState(conversationId: string): TailState {
  const local = useInboxStore.getState().messages[conversationId];
  const anchor = local && local.length > 0 ? local[local.length - 1].timestamp - 1 : null;
  return { id: conversationId, anchor, live: anchor };
}

/** The newest page of a conversation, read once. The initial transcript must
 *  not queue behind the window's live subscriptions, so it uses the same
 *  one-shot reader as message jumps. That reader asks once, and without this page
 *  the live tail has no anchor to start from, so a failed read goes to the
 *  socket, which waits out a lost connection and renews an expired sign-in.
 *  Before auth is ready the socket is asked straight away. */
export async function readFirstPage(convex: ConvexReactClient, conversationId: string, numItems: number, token: string | null) {
  const args = {
    conversation_id: conversationId as Id<"conversations">,
    paginationOpts: { numItems, cursor: null },
    ...shareTokenArg(conversationId),
  };
  if (token || args.share_token) {
    try {
      return await httpQuery(api.conversations.listMessages, args, token, convex.url);
    } catch (err) {
      console.warn("[readFirstPage] HTTP read failed, asking over the socket", { conversationId, err });
    }
  }
  return convex.query(api.conversations.listMessages, args);
}
