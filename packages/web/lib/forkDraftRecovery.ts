import { useInboxStore, type OptimisticImage } from "../store/inboxStore";
import { forgetSacred } from "./composerSacredInput";

// Minimal draft-image row shape matching lib/draftImages.ts without pulling
// browser-only File helpers into mobile's bundle (beginLocalFork is shared).
export type ForkDraftImage = {
  storageId?: string;
  previewUrl?: string;
  name?: string;
  type?: string;
  uploading?: boolean;
};

type RememberedForkSend = {
  draftKey: string;
  text: string;
  images: ForkDraftImage[];
};

const pendingForkSends = new Map<string, RememberedForkSend>();
const failedForkStubs = new Set<string>();
// Stubs whose fork command already failed before rememberForkSend ran (e.g. an
// immediate/synchronous refusal that settled before `await openFork` resumed).
const earlyFailedForkParents = new Map<string, string | undefined>();
const MAX_TRACKED_FAILURES = 64;

function recordFailure(stubId: string, parentId?: string, early = false): void {
  if (failedForkStubs.size >= MAX_TRACKED_FAILURES) {
    const oldest = failedForkStubs.values().next().value;
    if (oldest !== undefined) failedForkStubs.delete(oldest);
  }
  failedForkStubs.add(stubId);
  if (early) {
    if (earlyFailedForkParents.size >= MAX_TRACKED_FAILURES) {
      const oldest = earlyFailedForkParents.keys().next().value;
      if (oldest !== undefined) earlyFailedForkParents.delete(oldest);
    }
    earlyFailedForkParents.set(stubId, parentId);
  }
}

function writeRestoredDraft(
  sourceKey: string | undefined,
  parentId: string | undefined,
  text: string,
  images: ForkDraftImage[],
): void {
  if (!text.trim() && images.length === 0) return;
  const fallbackKey = sourceKey || parentId;
  if (!fallbackKey) return;

  const store = useInboxStore.getState();
  // For the fork dialog (draftKey !== parentId), restore straight into the
  // parent composer when it has no draft of its own so the user sees their
  // text immediately upon returning to the parent; if the parent already holds
  // its own draft, preserve it and restore into the fork dialog's draft key.
  const parentDraft = parentId ? store.drafts[parentId] : undefined;
  const parentHasDraft = !!(
    parentDraft?.draft_message?.trim() ||
    parentDraft?.draft_image_storage_ids?.length
  );
  const restoreKey =
    parentId && fallbackKey !== parentId && !parentHasDraft ? parentId : fallbackKey;

  forgetSacred(restoreKey);
  if (restoreKey === parentId) {
    const parentSessionId =
      store.sessions[parentId]?.session_id || store.conversations[parentId]?.session_id;
    if (parentSessionId) forgetSacred(parentSessionId);
  }

  store.setDraft(restoreKey, {
    draft_message: text || null,
    draft_image_storage_ids: images.length > 0 ? images : null,
  });
}

function mergeSettledImages(
  remembered: ForkDraftImage[],
  pendingImages: OptimisticImage[] | undefined,
): ForkDraftImage[] {
  if (!pendingImages?.length) return remembered;
  if (!remembered.length) {
    return pendingImages
      .filter((img) => img.storage_id || img.preview_url)
      .map((img) => ({
        storageId: img.storage_id,
        previewUrl: img.preview_url,
        name: "image",
        type: img.media_type || undefined,
        uploading: img.uploading || undefined,
      }));
  }
  return remembered.map((row, idx) => {
    if (row.storageId) return row;
    const match =
      pendingImages.find((p) => row.previewUrl && p.preview_url === row.previewUrl) ??
      pendingImages[idx];
    if (match?.storage_id) {
      return { ...row, storageId: match.storage_id, uploading: undefined };
    }
    return row;
  });
}

/** Snapshot a message being sent into a fork stub (called right after the
 *  composer clears its draft). If the fork already failed while `openFork`
 *  was awaiting, restore the draft immediately and discard any stray pending
 *  row left on the dead stub. */
export function rememberForkSend(
  stubId: string,
  draftKey: string,
  text: string,
  images: ReadonlyArray<{
    file?: { name?: string; type?: string };
    previewUrl?: string;
    storageId?: string;
    uploading?: boolean;
  }> = [],
): void {
  const rows: ForkDraftImage[] = images.map((img) => ({
    storageId: img.storageId,
    previewUrl: img.previewUrl,
    name: img.file?.name || "image",
    type: img.file?.type || undefined,
    uploading: img.uploading || undefined,
  }));
  if (earlyFailedForkParents.has(stubId)) {
    const parentId = earlyFailedForkParents.get(stubId);
    earlyFailedForkParents.delete(stubId);
    const store = useInboxStore.getState();
    const merged = mergeSettledImages(rows, store.pendingMessages[stubId]?.[0]?.images);
    store.discardForkStub(stubId, parentId);
    writeRestoredDraft(draftKey, parentId, text, merged);
    return;
  }
  pendingForkSends.set(stubId, { draftKey, text, images: rows });
}

/** Drop the snapshot once the server confirms the fork. */
export function clearForkSend(stubId: string): void {
  pendingForkSends.delete(stubId);
  earlyFailedForkParents.delete(stubId);
  failedForkStubs.delete(stubId);
}

/** True when `stubId` was already discarded by a fork refusal (suppresses a
 *  duplicate error toast from the composer's send continuation). */
export function wasForkFailure(stubId: string): boolean {
  earlyFailedForkParents.delete(stubId);
  return failedForkStubs.delete(stubId);
}

/** Restore an unsent fork message's text and attachments back into a draft
 *  before `discardForkStub` deletes the stub and its pending messages. */
export function restoreForkSendDraft(stubId: string, parentId?: string): void {
  const rec = pendingForkSends.get(stubId);
  pendingForkSends.delete(stubId);

  const store = useInboxStore.getState();
  const pendingFirst = store.pendingMessages[stubId]?.[0];
  const text = rec ? rec.text : (pendingFirst?.content ?? "");
  const images = mergeSettledImages(rec?.images ?? [], pendingFirst?.images);
  const early = !rec && !text.trim() && images.length === 0;
  recordFailure(stubId, parentId, early);
  if (early) return;

  writeRestoredDraft(rec?.draftKey, parentId, text, images);
}
