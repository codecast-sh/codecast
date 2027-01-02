import type { RefObject } from "react";
import { useWatchEffect } from "./useWatchEffect";

// On a screen with no hover, a tap shows one message's action row (copy, link,
// comment, send to chat, share, bookmark, fork) and a tap elsewhere hides it.
// The row's own CSS (globals.css, "Message actions on touch") keys on the
// attribute set here, so the gesture costs no render and no store write: one
// listener for the transcript, one element remembered. A row the virtualizer
// unmounts and mounts again comes back closed, which is the calm default.
export const TAP_OPEN_ATTR = "data-cc-tap-open";
export const NO_HOVER_QUERY = "(hover: none)";

// A tap on any of these does its own job and never moves the row. Folds and
// openers outside this list are caught by their pointer cursor.
const OWN_JOB =
  'a, button, input, textarea, select, summary, label, img, video, audio, canvas, iframe, [contenteditable], [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="checkbox"], [role="switch"], [aria-expanded], [data-cc-no-tap], [data-cc-user-message-toolbar], [data-cc-assistant-message-toolbar], [data-cc-message-action]';

export function tapMessageActions(getRoot: () => Element | null) {
  let open: Element | null = null;
  const show = (el: Element | null) => {
    if (open === el) return;
    open?.removeAttribute(TAP_OPEN_ATTR);
    open = el;
    open?.setAttribute(TAP_OPEN_ATTR, "");
  };
  const onClick = (e: MouseEvent) => {
    const target = e.target as Element | null;
    if (typeof target?.closest !== "function" || e.defaultPrevented) return;
    if (target.closest(OWN_JOB)) return;
    if (target.ownerDocument.defaultView?.getComputedStyle(target).cursor === "pointer") return;
    const selection = target.ownerDocument.defaultView?.getSelection?.();
    if (selection && !selection.isCollapsed && selection.toString() !== "") return;
    const root = getRoot();
    const message = root?.contains(target) ? target.closest("[data-cc-message]") : null;
    show(message && message !== open ? message : null);
  };
  return { onClick, close: () => show(null) };
}

// `enabled` is false while a share selection runs: its taps pick messages.
export function useTapMessageActions(rootRef: RefObject<Element | null>, enabled: boolean) {
  useWatchEffect(() => {
    if (!enabled || typeof matchMedia !== "function") return;
    const query = matchMedia(NO_HOVER_QUERY);
    let stop: (() => void) | null = null;
    const sync = () => {
      const on = query.matches;
      if (on && !stop) {
        const tap = tapMessageActions(() => rootRef.current);
        document.addEventListener("click", tap.onClick);
        stop = () => { document.removeEventListener("click", tap.onClick); tap.close(); };
      } else if (!on && stop) {
        stop();
        stop = null;
      }
    };
    sync();
    query.addEventListener?.("change", sync);
    return () => { query.removeEventListener?.("change", sync); stop?.(); };
  }, [rootRef, enabled]);
}
