// The hover clusters' shared look (the priority row's, a timeline entry's, an
// item's) and which items take actions. Plain strings, out of the component
// files, so each stays a Fast Refresh boundary.
import type { ItemLine } from "../../lib/priorityList";

export const ICON = "size-3.5 shrink-0";
/** A row action: the session card's toolbar buttons. */
export const ROW_ACT = "rounded p-1 text-sol-text-dim transition-colors hover:bg-sol-bg-highlight hover:text-sol-text";
/** On a touch screen every menu row is a 44px target. */
export const TOUCH_ITEMS = "[@media(pointer:coarse)]:[&_[role=menuitem]]:min-h-11";

/*
 * On a mouse a head's actions show on hover, right-justified over its end (a
 * row's day strip, a timeline entry's days), as the session card's
 * CardHoverToolbar: a ground that fades in from transparent hides what is
 * under them, so nothing readable sits beneath a button. A touch screen shows
 * the ⋯ alone, always, in its own room after the title. The head is the
 * positioned `group/head`.
 */
// Whole class names, so Tailwind finds each one in the source.
export const HEAD_ACTIONS = [
  "flex shrink-0 items-center gap-0.5",
  "[@media(hover:hover)_and_(pointer:fine)]:absolute",
  "[@media(hover:hover)_and_(pointer:fine)]:inset-y-0",
  "[@media(hover:hover)_and_(pointer:fine)]:right-0",
  // Over the strip, which is positioned too and comes after it.
  "[@media(hover:hover)_and_(pointer:fine)]:z-10",
  "[@media(hover:hover)_and_(pointer:fine)]:pl-10",
  "[@media(hover:hover)_and_(pointer:fine)]:pointer-events-none",
  "[@media(hover:hover)_and_(pointer:fine)]:[&_button]:pointer-events-auto",
  "[@media(hover:hover)_and_(pointer:fine)]:bg-[linear-gradient(to_right,transparent,var(--sol-bg)_2.5rem)]",
  "[@media(hover:hover)_and_(pointer:fine)]:opacity-0",
  "[@media(hover:hover)_and_(pointer:fine)]:group-hover/head:opacity-100",
  "[@media(hover:hover)_and_(pointer:fine)]:focus-within:opacity-100",
  "[@media(hover:hover)_and_(pointer:fine)]:has-[[data-state=open]]:opacity-100",
].join(" ");

/*
 * An item's actions, over its line's first row and right-justified over its
 * age the same way; the ground is the hovered line's own. Mouse only.
 */
export const ITEM_ACTIONS = [
  "absolute right-0 top-0 z-10 flex h-7 items-center gap-0.5 pl-10 pr-0.5",
  "pointer-events-none [&_button]:pointer-events-auto",
  "bg-[linear-gradient(to_right,transparent,color-mix(in_srgb,var(--sol-bg-alt)_60%,var(--sol-bg))_2.5rem)]",
  "opacity-0 group-hover/item:opacity-100 focus-within:opacity-100 has-[[data-state=open]]:opacity-100",
  "[@media(hover:none)]:hidden [@media(pointer:coarse)]:hidden",
].join(" ");

/** Whether a line takes actions: an open item the viewer may act on (their own session; a task or plan on their own priority). */
export function itemActionable(item: ItemLine, owner: boolean): boolean {
  if (item.state === "done") return false;
  return item.kind === "session" ? item.mine : owner;
}
