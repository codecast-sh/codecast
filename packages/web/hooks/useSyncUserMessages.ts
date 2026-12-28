import { useCallback } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { isConvexId, useInboxStore } from "../store/inboxStore";
import { shareTokenArg } from "../lib/shareTokenScope";
import { useConvexSync } from "./useConvexSync";
import { useQueryNoThrow } from "./useQueryNoThrow";

/** Feeds the store's complete list of a conversation's user messages (`userMessages`), which the sticky header, the
 *  message browser, the rewind navigator and the branch map all read. Pass null to feed nothing. */
export function useSyncUserMessages(conversationId: string | null | undefined): void {
  const { data } = useQueryNoThrow(
    api.conversations.getUserMessages,
    conversationId && isConvexId(conversationId) ? { conversation_id: conversationId as Id<"conversations">, ...shareTokenArg(conversationId) } : "skip",
  );
  useConvexSync(data, useCallback((msgs: any) => {
    if (conversationId) useInboxStore.getState().setUserMessages(conversationId, msgs);
  }, [conversationId]));
}
