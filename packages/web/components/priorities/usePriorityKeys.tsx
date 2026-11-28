// The /priorities keyboard, bound through the shortcuts registry's
// `priorities` context (what each key does on a stop: lib/priorityNav). The
// context stands only while the page is the active pane, and every handler
// declines otherwise or while a menu is open over the page, as the Changes
// keys do (components/changes/useChangesKeys).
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

export function usePriorityKeys(active: boolean, h: PriorityKeyHandlers): void {
  useShortcutContext("priorities", active);
  const here = useCallback((fn: Handler) => () => (active && !layerOpen() ? fn() : false), [active]);
  useShortcutAction("priorities.next", here(h.next));
  useShortcutAction("priorities.prev", here(h.prev));
  useShortcutAction("priorities.open", here(h.open));
  useShortcutAction("priorities.resume", here(h.resume));
  useShortcutAction("priorities.start", here(h.start));
  useShortcutAction("priorities.search", here(h.search));
  useShortcutAction("priorities.escape", here(h.escape));
}
