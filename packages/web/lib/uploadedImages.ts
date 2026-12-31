// The pictures this window uploaded, by storage id. Their bytes are already
// here, so a message shows its picture from them the moment the upload lands,
// rather than asking the server for what it was just sent. A leaf module: the
// uploader, the image hook and the compose handoff all read it.

/** Enough for the sends still on screen; an older one reads the stored copy. */
const KEEP = 24;

const uploaded = new Map<string, { blob: Blob; src: string }>();
/** The id an agent's transcript stores its own copy of a picture under, to the
 *  id the picture was sent with. */
const storedAs = new Map<string, string>();
const held = (storageId: string | undefined | null) => (storageId ? uploaded.get(storedAs.get(storageId) ?? storageId) : undefined);

export function rememberUploadedImage(storageId: string, blob: Blob): void {
  if (!blob.type.startsWith("image/") || uploaded.has(storageId)) return;
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return;
  uploaded.set(storageId, { blob, src: URL.createObjectURL(blob) });
  if (uploaded.size <= KEEP) return;
  const [oldest, { src }] = uploaded.entries().next().value!;
  uploaded.delete(oldest);
  URL.revokeObjectURL(src);
}

type Stored = { storage_id?: string };

/** A sent message came back from the agent with its pictures stored anew: the
 *  copies paint from the bytes that were sent. Paired by place, so only when
 *  every picture came back. */
export function linkEchoedImages(sent: readonly Stored[] | undefined, echoed: readonly Stored[] | undefined): void {
  if (!sent?.length || sent.length !== echoed?.length) return;
  sent.forEach(({ storage_id: from }, i) => {
    const to = echoed[i].storage_id;
    if (!from || !to || from === to || !uploaded.has(from)) return;
    storedAs.set(to, from);
    if (storedAs.size > KEEP) storedAs.delete(storedAs.keys().next().value!);
  });
}

export const uploadedImageSrc = (storageId: string | undefined | null): string | undefined => held(storageId)?.src;

export const uploadedImageBlob = (storageId: string | undefined | null): Blob | undefined => held(storageId)?.blob;
