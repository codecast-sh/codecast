// After a sign-in, finishes what the account's last one left half sent: the
// queued writes, the pictures whose upload its end cut off, then the messages waiting on them
// (store/keptInput.ts puts both back; this needs the signed-in client).
import { useConvex } from "convex/react";
import { settleDraftImageUpload } from "../lib/draftImages";
import { awaitUpload, releaseUpload, takeAdoptedPictures } from "../lib/pendingUploads";
import { uploadBlobToStorage } from "../lib/uploadBlob";
import { useInboxStore } from "../store/inboxStore";
import { takeRestoredChatSends } from "../store/keptInput";
import { useWatchEffect } from "./useWatchEffect";

type Uploader = Parameters<typeof uploadBlobToStorage>[0];

export async function resumeTypedInput(convex: Uploader): Promise<void> {
  const chatSends = takeRestoredChatSends();
  if (!chatSends) return;
  // The drain a sign-in starts may have read the outbox before the restore filled it.
  (useInboxStore.getState() as any)._drainOutbox?.();
  const pictures = takeAdoptedPictures();
  for (const send of chatSends) useInboxStore.getState().sendChatMessage(send.channelId, send.content, send.opts, send.clientId);
  const addresses = new Set(pictures.map((picture) => picture.previewUrl));
  const waiting = Object.entries(useInboxStore.getState().pendingMessages).flatMap(([conversationId, messages]) =>
    messages.filter((m: any) => m.images?.some((image: any) => addresses.has(image.preview_url))).map((message: any) => ({ conversationId, message })));
  await Promise.all(pictures.map(async ({ previewUrl, file, settle }) => {
    const storageId = await uploadBlobToStorage(convex, file, file.type);
    settleDraftImageUpload(previewUrl, storageId);
    settle(storageId);
  }));
  for (const { conversationId, message } of waiting) {
    const clientId = message._clientId ?? message._id;
    const images = (await Promise.all(message.images.map(async (image: any) => ({
      media_type: image.media_type,
      storage_id: image.storage_id ?? (await awaitUpload(image.preview_url)) ?? undefined,
    })))).filter((image) => image.storage_id);
    const store = useInboxStore.getState();
    const content = message._dispatchContent ?? message.content ?? "";
    if (!images.length && !content.trim()) { store.markOptimisticAsFailed(conversationId, clientId); continue; }
    store.resolvePendingUploads(conversationId, clientId, images);
    store.sendMessageWhenReady(conversationId, content, images.length ? images.map((image) => image.storage_id!) : undefined, clientId);
    for (const image of message.images) releaseUpload(image.preview_url);
  }
}

export function useResumeTypedInput(ready: boolean): void {
  const convex = useConvex();
  useWatchEffect(() => { if (ready) void resumeTypedInput(convex as Uploader); }, [ready, convex]);
}
