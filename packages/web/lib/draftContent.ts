import type { DraftImageRow } from "./draftImages";

/** What a composer draft row holds, or null when there is none worth keeping. */
export function draftContent(d: any): { text: string; images: DraftImageRow[] } | null {
  const text = typeof d?.draft_message === "string" ? d.draft_message.trim() : "";
  const images = Array.isArray(d?.draft_image_storage_ids) ? (d.draft_image_storage_ids as DraftImageRow[]) : [];
  return text || images.length > 0 ? { text, images } : null;
}
