// The open links to single messages of a session the viewer owns: the per-view feeder
// (messageLinks.forConversation into the messageLinks collection) and the rows
// read from the store, newest first.
import { useMemo } from "react";
import type { ConvexReactClient } from "convex/react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "../store/inboxStore";
import type { MessageLinkRow } from "../store/shareLinkSlice";
import { useCollectionRows } from "./useCollectionRows";
import { applyCollectionFeed, entityIdArgs, useSyncCollection } from "./useSyncCollection";

const api = _api as any;
const rowSig = (r: MessageLinkRow) => `${r.messages}|${r.preview}|${r.by ?? ""}`;
const newestFirst = (a: MessageLinkRow, b: MessageLinkRow) => b.created_at - a.created_at;

const ofSession = (conversationId: string | undefined) => (r: MessageLinkRow) => r.conversation_id === conversationId;
// Each answer is the session's whole list: a link it lacks is closed.
const wholeList = (mine: (r: MessageLinkRow) => boolean) => ({ pruneAbsentScope: mine });

export function useMessageLinks(conversationId: string): MessageLinkRow[] {
  const mine = useMemo(() => ofSession(conversationId), [conversationId]);
  const opts = useMemo(() => ({ syncOpts: wholeList(mine) }), [mine]);
  useSyncCollection("messageLinks", api.messageLinks.forConversation, entityIdArgs("conversation_id", conversationId), opts);
  return useCollectionRows<MessageLinkRow>("messageLinks", { where: mine, sig: rowSig, sort: newestFirst });
}

/** The session's open links the store holds now, newest first. */
export const messageLinksOf = (conversationId: string): MessageLinkRow[] =>
  Object.values(useInboxStore.getState().messageLinks).filter(ofSession(conversationId)).sort(newestFirst);

/** One read of the list into the store, for a surface that is not always open (the phone's Sharing sheet). */
export async function loadMessageLinks(client: Pick<ConvexReactClient, "query">, conversationId: string): Promise<void> {
  const args = entityIdArgs("conversation_id", conversationId);
  if (args === "skip") return;
  applyCollectionFeed("messageLinks", await client.query(api.messageLinks.forConversation, args), undefined, wholeList(ofSession(conversationId)));
}
