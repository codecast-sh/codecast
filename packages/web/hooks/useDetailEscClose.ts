// Esc closes the item open in a list split (both split styles share this).
// Never from an editable (editors own Esc), never under a modal or the
// shortcuts panel, and never when the open item owns its keys
// (`data-detail-owns-keys`: an artifact, where Esc dismisses what is open inside it).
// Nor the second of a quick double Escape whose first one a modal took (a
// picture viewer): the person pressed twice to close the viewer, and the
// second press lands after the viewer is gone (ct-106401).
import { useRef } from "react";
import { useInboxStore } from "../store/inboxStore";
import { hasOpenModal } from "../shortcuts/registry";
import { keyBelongsElsewhere } from "../shortcuts/keyOwnership";
import { useWatchEffect } from "./useWatchEffect";

/** How long after a modal took an Escape a further Escape still counts as
 *  meant for that modal. */
export const ESC_AFTER_MODAL_MS = 500;

/** Returns the ref for the detail's container. */
export function useDetailEscClose(active: boolean, close: () => void) {
  const detailRef = useRef<HTMLDivElement>(null);
  useWatchEffect(() => {
    if (!active) return;
    let modalEscAt = -Infinity;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Read before defaultPrevented: the modal may have handled this press
      // already, and its node stays in the DOM until React commits the close.
      if (hasOpenModal()) { modalEscAt = e.timeStamp; return; }
      if (e.timeStamp - modalEscAt < ESC_AFTER_MODAL_MS) return;
      if (e.defaultPrevented) return;
      if (useInboxStore.getState().shortcutsPanelOpen) return;
      if (keyBelongsElsewhere(e.target)) return;
      if (detailRef.current?.querySelector("[data-detail-owns-keys]")) return;
      e.preventDefault();
      close();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [active, close]);
  return detailRef;
}
