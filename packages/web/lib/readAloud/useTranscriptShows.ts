// The transcript's side of lib/readAloud/transcripts: it says which conversation it draws.
import { useCallback, useLayoutEffect, useRef } from "react";
import { forgetTranscript, showTranscript } from "./transcripts";

/**
 * For the transcript's element: the ref callback to put on it. It registers the
 * element with the conversation it draws, follows the id as it changes (a layout
 * effect: it runs in the commit that swaps the rows, before anything else can
 * look at the new page, so no part of the old conversation can start after the
 * new one is on screen) and takes the entry back when the element goes.
 */
export function useTranscriptShows(conversationId: { toString(): string } | null | undefined): (el: HTMLElement | null) => void {
  const id = conversationId == null ? undefined : conversationId.toString();
  const now = useRef(id);
  const el = useRef<HTMLElement | null>(null);
  const bind = useCallback((node: HTMLElement | null) => {
    if (el.current && el.current !== node) forgetTranscript(el.current);
    el.current = node;
    if (node && now.current) showTranscript(node, now.current);
  }, []);
  useLayoutEffect(() => {
    now.current = id;
    if (!el.current) return;
    if (id) showTranscript(el.current, id);
    else forgetTranscript(el.current);
  }, [id]);
  return bind;
}
