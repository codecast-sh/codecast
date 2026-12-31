// The changes list's keyboard, on the app's own list keys: they walk the rows' links by focus, so the row a person is
// on is the one Enter opens and a screen reader says. The arrows walk them too, as on every list: no action binds them
// (they scroll everywhere else). A page off screen, or under an open menu or dialog, leaves them.
import { useCallback, useRef, type RefObject } from "react";
import { useEventListener } from "../../hooks/useEventListener";
import { useTabActive } from "../../hooks/usePagePresence";
import { useShortcutAction, useShortcutContext } from "../../shortcuts";
import { keyBelongsElsewhere } from "../../shortcuts/keyOwnership";
import { overlayOpen } from "../priorities/usePriorityKeys";

export function useChangeListKeys(root: RefObject<HTMLElement | null>): void {
  const active = useTabActive();
  useShortcutContext("list", active);
  // The row last walked to. One that moved to another group lost the focus with its place; the walk goes on from it.
  const last = useRef<string | null>(null);
  const walk = useCallback((to: (at: number, last: number) => number) => () => {
    if (!active || overlayOpen()) return false;
    const links = [...(root.current?.querySelectorAll<HTMLElement>("[data-change-link]") ?? [])];
    if (!links.length) return false;
    const row = document.activeElement?.closest(".chl-row");
    const on = (l: HTMLElement) => l.closest<HTMLElement>(".chl-row");
    const focused = links.findIndex((l) => l === document.activeElement || (!!row && on(l) === row));
    const at = focused >= 0 || document.activeElement !== document.body ? focused : links.findIndex((l) => !!last.current && on(l)?.dataset.changeRow === last.current);
    const next = links[Math.max(0, Math.min(links.length - 1, to(at, links.length - 1)))];
    next.focus({ preventScroll: true });
    last.current = on(next)?.dataset.changeRow ?? null;
    next.closest(".chl-row")?.scrollIntoView?.({ block: "nearest" });
    return true;
  }, [active, root]);
  const down = walk((at) => at + 1), up = walk((at) => (at < 0 ? 0 : at - 1));
  useShortcutAction("list.down", down);
  useShortcutAction("list.up", up);
  useEventListener("keydown", (e) => {
    if ((e.key !== "ArrowDown" && e.key !== "ArrowUp") || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || keyBelongsElsewhere(e.target)) return;
    const was = document.activeElement;
    // Past the last row the page scrolls on, to what is under the list.
    if ((e.key === "ArrowDown" ? down : up)() && document.activeElement !== was) e.preventDefault();
  });
  useShortcutAction("list.first", walk(() => 0));
  useShortcutAction("list.last", walk((_, last) => last));
}
