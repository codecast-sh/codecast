// The new-session composer's file intake: files dragged onto it, and a
// screenshot the desktop shell framed for this open.
//
// Dropped-image support mirrors ConversationView's <main> drop zone. The old
// "New Session" surface was a full-page blank conversation which had that
// zone; without this the browser's default drop handling navigates to the
// image file, nuking the popup and the draft. The files go to MessageInput's
// uploadImage through `dropFilesRef` (its onDropFiles), same as the
// in-conversation path.
import { useCallback, useRef, useState } from "react";
import { useWatchEffect } from "./useWatchEffect";
import type { ComposeShot } from "../lib/desktopComposeShot";

/** How long the framed screenshot waits for the message box to mount. */
const SHOT_WAIT_TRIES = 40;
const SHOT_WAIT_MS = 50;

/** A PNG data URL as a file, decoded here: no fetch, so no content policy
 *  or network layer stands between the shell's picture and the composer.
 *  Null when the text is not a base64 data URL. */
export function shotFile(dataUrl: string): File | null {
  const m = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(dataUrl);
  if (!m) return null;
  try {
    const bin = atob(m[2]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], "screenshot.png", { type: m[1] });
  } catch {
    return null;
  }
}

export function useComposeDrop(shot: ComposeShot | undefined, sessionId: string | null) {
  const dropFilesRef = useRef<((files: File[]) => void) | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const dragCounterRef = useRef(0);

  // The framed screenshot goes in the way a dropped image does, once the
  // message box has mounted and filled the ref.
  const shotAttachedRef = useRef(false);
  useWatchEffect(() => {
    if (!shot || !sessionId || shotAttachedRef.current) return;
    const file = shotFile(shot.image);
    if (!file) return;
    let cancelled = false;
    void (async () => {
      for (let i = 0; i < SHOT_WAIT_TRIES && !cancelled && !dropFilesRef.current; i++) await new Promise((r) => setTimeout(r, SHOT_WAIT_MS));
      if (cancelled || shotAttachedRef.current || !dropFilesRef.current) return;
      shotAttachedRef.current = true;
      dropFilesRef.current([file]);
    })();
    return () => { cancelled = true; };
  }, [shot, sessionId]);

  const onDragEnter = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current++;
    if (e.dataTransfer.types.includes("Files")) setIsDragging(true);
  }, []);

  const onDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
  }, []);

  const onDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current--;
    if (dragCounterRef.current === 0) setIsDragging(false);
  }, []);

  const onDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current = 0;
    setIsDragging(false);
    const files = Array.from(e.dataTransfer.files);
    if (files.length > 0 && dropFilesRef.current) dropFilesRef.current(files);
  }, []);

  return { dropFilesRef, isDragging, dropZone: { onDragEnter, onDragOver, onDragLeave, onDrop } };
}
