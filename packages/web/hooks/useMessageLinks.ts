// The open links to single messages of a session the viewer owns: the per-view feeder
// (messageLinks.forConversation into the messageLinks collection) and the rows
// read from the store, newest first.
import { useMemo } from "react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import type { MessageLinkRow } from "../store/shareLinkSlice";
import { useCollectionRows } from "./useCollectionRows";
import { entityIdArgs, useSyncCollection } from "./useSyncCollection";

const api = _api as any;
const rowSig = (r: MessageLinkRow) => `${r.messages}|${r.preview}|${r.by ?? ""}`;
const newestFirst = (a: MessageLinkRow, b: MessageLinkRow) => b.created_at - a.created_at;

export function useMessageLinks(conversationId: string | undefined): MessageLinkRow[] {
  // Each answer is the session's whole list: a link it lacks is closed.
  const mine = useMemo(() => (r: MessageLinkRow) => r.conversation_id === conversationId, [conversationId]);
  const opts = useMemo(() => ({ syncOpts: { pruneAbsentScope: mine } }), [mine]);
  useSyncCollection("messageLinks", api.messageLinks.forConversation, entityIdArgs("conversation_id", conversationId), opts);
  return useCollectionRows<MessageLinkRow>("messageLinks", { where: mine, sig: rowSig, sort: newestFirst });
}
