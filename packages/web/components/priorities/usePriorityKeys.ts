// The /priorities keyboard, bound through the shortcuts registry's
// `priorities` context (what each key does on a stop: lib/priorityNav). The
// context stands only while the page is the active pane, and every handler
// declines otherwise or while a menu is open over the page, as the Changes
// keys do (components/changes/useChangesKeys), or while a dialog or popover
// is open over it (the correction popover). The arrows leave a focused
// rank handle its own re-rank, and Enter leaves a focused control its own.
import { useCallback } from "react";
import { useShortcutAction, useShortcutContext } from "../../shortcuts";
import { layerOpen } from "../changes/useChangesKeys";

type Handler = () => boolean;

export type PriorityKeyHandlers = {
  next: Handler;
  prev: Handler;
  open: Handler;
  resume: Handler;
  start: Handler;
  search: Handler;
  escape: Handler;
};

/**
 * A layer over the page owns the keyboard: an open menu or listbox
 * (layerOpen), or an open dialog or popover (Radix popover content is a
 * role=dialog: the correction popover, controls CorrectPopover). A tooltip
 * is no layer: it never takes the keys.
 */
export function overlayOpen(doc: Pick<Document, "querySelector"> = document): boolean {
  return layerOpen(doc) || !!doc.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]');
}

/** A focused rank handle (PriorityBlock Rank) steps its rank with the arrows: the walk leaves them to it. */
export function inRankHandle(active: Element | null): boolean {
  return !!active?.closest("[data-rank-handle]");
}

/** A focused control acts on Enter itself: a button, a link, a field, a role=button line (a milestone), a menu item, editable text. */
export function keepsOwnEnter(active: Element | null): boolean {
  return !!active?.closest('button, a, input, textarea, select, [role="button"], [role="menuitem"], [contenteditable]:not([contenteditable="false"])');
}

export function usePriorityKeys(active: boolean, h: PriorityKeyHandlers): void {
  useShortcutContext("priorities", active);
  const here = useCallback((fn: Handler) => () => (active && !overlayOpen() ? fn() : false), [active]);
  const walk = useCallback((fn: Handler) => () => (inRankHandle(document.activeElement) ? false : fn()), []);
  const enter = useCallback((fn: Handler) => () => (keepsOwnEnter(document.activeElement) ? false : fn()), []);
  useShortcutAction("priorities.next", here(walk(h.next)));
  useShortcutAction("priorities.prev", here(walk(h.prev)));
  useShortcutAction("priorities.open", here(enter(h.open)));
  useShortcutAction("priorities.resume", here(h.resume));
  useShortcutAction("priorities.start", here(h.start));
  useShortcutAction("priorities.search", here(h.search));
  useShortcutAction("priorities.escape", here(h.escape));
}
