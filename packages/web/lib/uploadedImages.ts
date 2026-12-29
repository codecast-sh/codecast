// The pictures this window uploaded, by storage id. Their bytes are already
// here, so a message shows its picture from them the moment the upload lands,
// rather than asking the server for what it was just sent. A leaf module: the
// uploader, the image hook and the compose handoff all read it.

/** Enough for the sends still on screen; an older one reads the stored copy. */
const KEEP = 24;

const uploaded = new Map<string, { blob: Blob; src: string }>();

export function rememberUploadedImage(storageId: string, blob: Blob): void {
  if (!blob.type.startsWith("image/") || uploaded.has(storageId)) return;
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return;
  uploaded.set(storageId, { blob, src: URL.createObjectURL(blob) });
  if (uploaded.size <= KEEP) return;
  const [oldest, { src }] = uploaded.entries().next().value!;
  uploaded.delete(oldest);
  URL.revokeObjectURL(src);
}

export const uploadedImageSrc = (storageId: string | undefined | null): string | undefined =>
  storageId ? uploaded.get(storageId)?.src : undefined;

export const uploadedImageBlob = (storageId: string | undefined | null): Blob | undefined =>
  storageId ? uploaded.get(storageId)?.blob : undefined;
