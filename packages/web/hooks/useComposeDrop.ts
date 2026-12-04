// The new-session composer's file intake: files dragged onto it, and a
// screenshot the desktop shell framed for this open.
//
// Dropped-image support mirrors ConversationView's <main> drop zone. The old
// "New Session" surface was a full-page blank conversation which had that
// zone; without this the browser's default drop handling navigates to the
// image file, nuking the popup and the draft. The files go to MessageInput's
// uploadImage through `dropFilesRef` (its onDropFiles), same as the
// in-conversation path.
import { useCallback, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { useWatchEffect } from "./useWatchEffect";
import type { ComposeShot } from "../lib/desktopComposeShot";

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

type DropFiles = (files: File[]) => void;

export function useComposeDrop(shot: ComposeShot | undefined, sessionId: string | null) {
  // The message box fills `current` with its own intake when it mounts
  // (MessageInput's onDropFiles) and empties it when it leaves. A picture
  // that arrived first is held here and handed over in that same assignment,
  // so it waits for the box however late the box is, and is never dropped.
  const heldRef = useRef<File[] | null>(null);
  const dropFilesRef = useMemo<React.MutableRefObject<DropFiles | null>>(() => {
    let intake: DropFiles | null = null;
    return {
      get current() { return intake; },
      set current(next: DropFiles | null) {
        intake = next;
        const held = heldRef.current;
        if (!next || !held) return;
        heldRef.current = null;
        next(held);
      },
    };
  }, []);
  const [isDragging, setIsDragging] = useState(false);
  const dragCounterRef = useRef(0);

  // The framed screenshot goes in the way a dropped image does: once per shot.
  const takenShotRef = useRef<ComposeShot | null>(null);
  useWatchEffect(() => {
    if (!shot || !sessionId || takenShotRef.current === shot) return;
    takenShotRef.current = shot;
    const file = shotFile(shot.image);
    // Said, never swallowed: the person framed a picture and expects it here.
    if (!file) { toast.error("Couldn't attach the screenshot"); return; }
    if (dropFilesRef.current) dropFilesRef.current([file]);
    else heldRef.current = [file];
  }, [shot, sessionId, dropFilesRef]);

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
  }, [dropFilesRef]);

  return { dropFilesRef, isDragging, dropZone: { onDragEnter, onDragOver, onDragLeave, onDrop } };
}
