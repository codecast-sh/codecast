// What a window's memory holds that the person typed, read at the moment their
// sign-in ends and before the store is cleared (store/principalBoundary.ts).
import { flushAllDraftWrites } from "../lib/pendingDraftWrites";
import { pendingUploadFiles } from "../lib/pendingUploads";
import { useInboxStore } from "./inboxStore";
import { takeTypedEdits } from "./typedEdits";
import { unstartedOf, type KeptChatSend, type KeptPicture, type TypedInput } from "./keptInput";

/** Synchronous for everything the store holds; the pictures' bytes follow. */
export function takeTypedInput(): Promise<TypedInput> {
  flushAllDraftWrites();
  const state = useInboxStore.getState() as any;
  // Only what was typed in this window: the rest of its copy may be older than another window's, and is on disk.
  const edits = Object.entries(takeTypedEdits()).flatMap(([key, ids]) =>
    Object.entries(ids).map(([id, at]) => ({ key: key as "drafts" | "reviewComments", id, at, value: state[key]?.[id] ?? null })));
  const typed: TypedInput = { edits, unstarted: unstartedOf(Object.values(state.sessions ?? {})) };
  const chatSends: KeptChatSend[] = [];
  const lines = state.chatMessages ?? {};
  // Every team's: a line half sent in one is kept whichever is on screen.
  for (const row of Object.values(lines) as any[]) {
    if (!row?.client_id || row._id !== row.client_id || !row.attachments?.some((a: any) => !a.storage_id && a.preview_url)) continue;
    chatSends.push({
      clientId: row.client_id,
      channelId: row.channel_id,
      content: row.content ?? "",
      opts: {
        attachments: row.attachments,
        ...(row.thread_root_id ? { threadRootId: row.thread_root_id } : {}),
        ...(row.broadcast ? { broadcast: true } : {}),
        ...(row.context_session_id ? { contextSessionId: row.context_session_id } : {}),
      },
    });
  }
  const files = [...pendingUploadFiles];
  return Promise.all(files.map(async ([previewUrl, file]): Promise<KeptPicture | null> => {
    try { return { previewUrl, type: file.type, name: file.name, bytes: await file.arrayBuffer() }; } catch { return null; }
  })).then((pictures) => ({ ...typed, chatSends, pictures: pictures.filter((p): p is KeptPicture => p !== null) }));
}
