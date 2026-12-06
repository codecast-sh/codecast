"use client";

import * as React from "react";
import { ShortId } from "../ShortId";
import { createPortal } from "react-dom";
import { Popover, PopoverAnchor, PopoverContent } from "./popover";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
  DropdownMenuPortal,
} from "./dropdown-menu";
import { KeyCap } from "../KeyboardShortcutsHelp";
import { useShortcutParts } from "../../shortcuts";
import type { ShortcutAction } from "../../shortcuts";
import { cn } from "@/lib/utils";
import { MenuPortalContainer } from "../../lib/menuLayer";

// The one right-click system. Every object surface (session rows, task cards,
// docs, triggers, messages, tabs…) opens THIS, so "what does right-click do"
// has a single answer and a single look. Items call the same store actions the
// command palette calls — the menu is a presentation, never a second code path.
//
// Mechanics: a Radix DropdownMenu whose trigger is a zero-size span parked at
// the cursor. Radix then owns placement, collision flipping, click-away, Esc,
// typeahead and submenu behavior. One menu instance serves an entire
// virtualized list — rows only call `open(e, payload)` — so there is no
// per-row portal cost.
//
// Shift+right-click falls through to the browser's native menu (inspect,
// copy image…), matching the convention of native-feeling web apps.

type MenuAt<T> = { x: number; y: number; payload: T };

export type ContextMenuState<T> = {
  openAt: (x: number, y: number, payload: T) => void;
  menu: MenuAt<T> | null;
  /** `force` skips the stand-down (links, selections): for an element that
   *  owns its own menu, such as a file link. */
  open: (e: React.MouseEvent, payload: T, opts?: { force?: boolean }) => void;
  close: () => void;
};

export function useContextMenu<T = void>(): ContextMenuState<T> {
  const [menu, setMenu] = React.useState<MenuAt<T> | null>(null);
  const open = React.useCallback((e: React.MouseEvent, payload: T, opts?: { force?: boolean }) => {
    if (e.shiftKey) return;
    // Stand down where the native menu is the right answer: links (open in
    // new tab), editable fields (spellcheck, paste), and live text selections
    // (copy). The app menu takes everything else.
    const target = e.target as HTMLElement | null;
    if (!opts?.force) {
      if (target?.closest?.('a[href], input, textarea, [contenteditable="true"], [contenteditable="plaintext-only"]')) return;
      const sel = typeof window !== "undefined" ? window.getSelection() : null;
      if (sel && !sel.isCollapsed && target && sel.containsNode?.(target, true)) return;
    }
    e.preventDefault();
    e.stopPropagation();
    setMenu({ x: e.clientX, y: e.clientY, payload });
  }, []);
  // Hand off from one floating panel to another at the same point: a menu item
  // that opens a picker closes the menu and reopens here, under the cursor
  // where the user's attention already is.
  const openAt = React.useCallback((x: number, y: number, payload: T) => setMenu({ x, y, payload }), []);
  const close = React.useCallback(() => setMenu(null), []);
  // Stable identity while the menu is closed. Callers pass this object (or a
  // callback depending on it) down to every row of a list; a fresh object per
  // render would defeat the rows' memo on every parent render.
  return React.useMemo(() => ({ menu, open, openAt, close }), [menu, open, openAt, close]);
}

// Where every right-click menu mounts: one element under <body>, made once.
// Adding or removing a direct child of <body> restyles the whole page (the
// stylesheet's universal sibling rules, `.space-y-* > :not([hidden]) ~ …`,
// make a body child's arrival invalidate everything after and under it), and
// a menu adds and removes three of them. Inside this layer they invalidate
// only the layer.
let menuLayerEl: HTMLElement | null = null;
function menuLayer(): HTMLElement {
  if (!menuLayerEl || !menuLayerEl.isConnected) {
    menuLayerEl = document.createElement("div");
    menuLayerEl.dataset.ccMenuLayer = "";
    document.body.appendChild(menuLayerEl);
  }
  return menuLayerEl;
}

// The click, middle click or right-click menu that ends a press which only
// closed a menu. A prevented pointerdown already suppresses the mouse events
// in between; the gesture ends with one of these, or a new press.
const PRESS_ENDS = ["click", "auxclick", "contextmenu"] as const;
function swallowRestOfPress() {
  const swallow = (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
    end();
  };
  const end = () => {
    for (const type of PRESS_ENDS) window.removeEventListener(type, swallow, true);
    window.removeEventListener("pointerdown", end, true);
    clearTimeout(timer);
  };
  for (const type of PRESS_ENDS) window.addEventListener(type, swallow, true);
  // Registered after this press finishes dispatching, so it ends at the next one.
  setTimeout(() => window.addEventListener("pointerdown", end, true), 0);
  const timer = setTimeout(end, 5000);
}

const SURFACE = cn(
  "min-w-[228px] max-w-[320px] p-1 rounded-xl",
  "border border-[color-mix(in_srgb,var(--sol-border)_50%,transparent)]",
  "bg-[color-mix(in_srgb,var(--sol-card)_94%,transparent)] backdrop-blur-md",
  "shadow-[0_14px_40px_-10px_rgba(0,0,0,0.35),0_3px_10px_rgba(0,0,0,0.10)]",
  "text-sol-text",
);

/** Closes the open context menu, for what inside it acts without an item's
 *  select (a row verb's chord, lib/hoverTarget useMenuTarget). */
export const CtxMenuClose = React.createContext<(() => void) | null>(null);

/** Render at the list/page root; rows call `state.open(e, payload)`. */
export function ContextMenu<T>({
  state,
  children,
}: {
  state: ContextMenuState<T>;
  children: (payload: T) => React.ReactNode;
}) {
  const { menu, close } = state;
  // Not modal: a modal menu locks <body> scroll and hides the rest of the page
  // from assistive tech on open and undoes both on close, and each of those
  // writes restyles the whole page (two full recalcs on every close). What
  // modal gave for free is kept here: a press outside the menu only closes it,
  // never also lands on what was under the pointer.
  React.useLayoutEffect(() => {
    if (!menu) return;
    const onPress = (e: PointerEvent) => {
      if (e.target instanceof Element && e.target.closest("[data-radix-popper-content-wrapper]")) return;
      e.preventDefault();
      e.stopPropagation();
      swallowRestOfPress();
      close();
    };
    // The menu opens during the right press (contextmenu fires on press), and
    // when it opens over the pointer (shifted up to fit) the release lands on
    // an item, which a menu item takes as a pick. The release that ends the
    // opening press, with the pointer where it opened, picks nothing; a press
    // dragged onto an item still does.
    let opening = true;
    const onRelease = (e: PointerEvent) => {
      if (opening && Math.hypot(e.clientX - menu.x, e.clientY - menu.y) < 6) {
        e.preventDefault();
        e.stopPropagation();
      }
      opening = false;
    };
    const onNextPress = () => { opening = false; };
    window.addEventListener("pointerdown", onPress, true);
    window.addEventListener("pointerdown", onNextPress, true);
    window.addEventListener("pointerup", onRelease, true);
    return () => {
      window.removeEventListener("pointerdown", onPress, true);
      window.removeEventListener("pointerdown", onNextPress, true);
      window.removeEventListener("pointerup", onRelease, true);
    };
  }, [menu, close]);
  if (!menu) return null;
  // The whole subtree portals out to the menu layer: a transformed ancestor (any
  // virtualized row) would otherwise become the anchor's containing block —
  // position:fixed goes ancestor-relative under transform — and drag the menu
  // hundreds of pixels off the cursor.
  // The menu and its submenus mount in the menu layer (MenuPortalContainer
  // reaches their portals through this one).
  return (
    <MenuPortalContainer.Provider value={menuLayer()}>
      {createPortal(
    <DropdownMenu open modal={false} onOpenChange={(o) => !o && close()}>
      <DropdownMenuTrigger asChild>
        <span
          aria-hidden
          style={{ position: "fixed", left: menu.x, top: menu.y, width: 1, height: 1, pointerEvents: "none" }}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" sideOffset={2} collisionPadding={8} className={SURFACE}>
        <CtxMenuClose.Provider value={close}>{children(menu.payload)}</CtxMenuClose.Provider>
      </DropdownMenuContent>
    </DropdownMenu>,
    menuLayer(),
      )}
    </MenuPortalContainer.Provider>
  );
}

/**
 * A panel at the cursor, for content a MENU cannot host. Same state hook and
 * same portal reasoning as ContextMenu, but the body is a Popover rather than
 * DropdownMenuContent: a dropdown owns arrow keys and typeahead for menu
 * navigation, which fights a form's own inputs and roving tabindex. Reach for
 * ContextMenu for a list of verbs, and this for a picker, a form, or anything
 * the user types into.
 */
export function CursorPopover<T>({
  state,
  children,
  className,
}: {
  state: ContextMenuState<T>;
  children: (payload: T) => React.ReactNode;
  className?: string;
}) {
  const { menu, close } = state;
  if (!menu) return null;
  return createPortal(
    <Popover open onOpenChange={(o) => !o && close()}>
      <PopoverAnchor asChild>
        <span
          aria-hidden
          style={{ position: "fixed", left: menu.x, top: menu.y, width: 1, height: 1, pointerEvents: "none" }}
        />
      </PopoverAnchor>
      <PopoverContent
        align="start"
        sideOffset={4}
        collisionPadding={8}
        className={cn(SURFACE, "p-0 w-auto", className)}
      >
        {children(menu.payload)}
      </PopoverContent>
    </Popover>,
    document.body,
  );
}

// "group" so slot content (icons, dots) can restyle on item focus without
// [&>svg] selectors — those would override per-option icon colors (a red
// Urgent icon must stay red). In the Modern style the row, the panel, the
// rule and the caption are DropdownMenu's own (styles.ts), which win over
// these there, so both menus draw one row; only what is particular to this
// menu (danger's red, the header) carries its own `modern:` classes.
const ITEM = cn(
  "group text-[13px] leading-none rounded-lg px-2.5 py-2 gap-2.5",
  "text-sol-text-secondary focus:bg-sol-cyan/10 focus:text-sol-text",
);

const DANGER = cn("text-sol-red/90 focus:bg-sol-red/10 focus:text-sol-red modern:focus:bg-sol-red/10 modern:data-[highlighted]:bg-sol-red/10");

function ShortcutHint({ action }: { action: ShortcutAction }) {
  const parts = useShortcutParts(action);
  if (!parts) return null;
  return (
    <span className="ml-auto pl-4 flex items-center gap-[3px]">
      {parts.map((part, i) => (
        <KeyCap key={i} size="xs">{part}</KeyCap>
      ))}
    </span>
  );
}

export function CtxItem({
  icon: Icon,
  iconClassName,
  leading,
  danger,
  shortcut,
  trailing,
  className,
  children,
  ...props
}: React.ComponentPropsWithoutRef<typeof DropdownMenuItem> & {
  icon?: React.ComponentType<{ className?: string }>;
  /** Color/size override for the icon (e.g. a status color). An explicit text
   *  color here suppresses the default dim/focus-cyan treatment. */
  iconClassName?: string;
  /** Arbitrary leading slot when the marker isn't a lucide icon (color dots,
   *  avatars). Rendered as a flex child BEFORE the label — never put visual
   *  elements inside `children`, which is a truncating text span. */
  leading?: React.ReactNode;
  danger?: boolean;
  /** Registered shortcut whose key hint renders right-aligned as keycaps. */
  shortcut?: ShortcutAction;
  /** Free-form right-aligned slot (badges, live values). */
  trailing?: React.ReactNode;
}) {
  const iconHasColor = !!iconClassName && iconClassName.includes("text-");
  return (
    <DropdownMenuItem className={cn(ITEM, danger && DANGER, className)} {...props}>
      {Icon && (
        <Icon
          className={cn(
            "size-3.5 shrink-0",
            !iconHasColor && (danger ? "text-sol-red/70 group-focus:text-sol-red" : "text-sol-text-dim group-focus:text-sol-cyan"),
            iconClassName,
          )}
        />
      )}
      {leading}
      <span className="truncate">{children}</span>
      {shortcut ? <ShortcutHint action={shortcut} /> : null}
      {trailing ? <span className="ml-auto pl-4 flex items-center">{trailing}</span> : null}
    </DropdownMenuItem>
  );
}

export function CtxCheckItem({
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof DropdownMenuCheckboxItem>) {
  return (
    <DropdownMenuCheckboxItem
      className={cn(
        "text-[13px] leading-none rounded-lg py-2 pr-2.5 gap-2.5",
        "text-sol-text-secondary focus:bg-sol-cyan/10 focus:text-sol-text",
      )}
      {...props}
    />
  );
}

/** Section header: object identity or a group caption. */
export function CtxLabel({ children }: { children: React.ReactNode }) {
  return (
    <div className="px-2.5 pt-1.5 pb-1 text-mark font-semibold uppercase tracking-widest text-sol-text-dim select-none modern:px-2 modern:pt-2 modern:text-meta modern:font-medium modern:normal-case modern:tracking-normal">
      {children}
    </div>
  );
}

/** Identity header for menus that name their object (title + mono short id). */
export function CtxHeader({ title, id }: { title: React.ReactNode; id?: string }) {
  return (
    <div className="px-2.5 pt-2 pb-1.5 flex items-baseline gap-2 select-none border-b border-[color-mix(in_srgb,var(--sol-border)_28%,transparent)] mb-1 modern:-mx-1 modern:px-3 modern:border-sol-border/70">
      <span className="text-[12px] font-medium text-sol-text truncate modern:text-ui">{title}</span>
      <ShortId id={id} className="ml-auto text-meta text-sol-text-dim" />
    </div>
  );
}

export function CtxSeparator() {
  return (
    <DropdownMenuSeparator className="bg-[color-mix(in_srgb,var(--sol-border)_28%,transparent)] mx-1.5" />
  );
}

export const CtxSub = DropdownMenuSub;

export function CtxSubTrigger({
  icon: Icon,
  className,
  children,
  ...props
}: React.ComponentPropsWithoutRef<typeof DropdownMenuSubTrigger> & {
  icon?: React.ComponentType<{ className?: string }>;
}) {
  return (
    <DropdownMenuSubTrigger
      className={cn(ITEM, "data-[state=open]:bg-sol-cyan/10 data-[state=open]:text-sol-text", className)}
      {...props}
    >
      {Icon && (
        <Icon className="size-3.5 shrink-0 text-sol-text-dim group-focus:text-sol-cyan group-data-[state=open]:text-sol-cyan" />
      )}
      <span className="truncate">{children}</span>
    </DropdownMenuSubTrigger>
  );
}

export function CtxSubContent({
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof DropdownMenuSubContent>) {
  // Portaled OUT of the parent content: DropdownMenuContent is a scroll
  // container (overflow-x-hidden), so an unportaled submenu is measured
  // against that ~250px box — floating-ui flips it to a spot the overflow
  // then clips, and the submenu "opens" invisibly. On body it positions
  // against the viewport, and Radix's pointer grace polygon (the diagonal
  // safe area between trigger and content) works over real geometry.
  return (
    <DropdownMenuPortal container={menuLayer()}>
      <DropdownMenuSubContent
        sideOffset={4}
        collisionPadding={8}
        className={cn(SURFACE, "max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto", className)}
        {...props}
      />
    </DropdownMenuPortal>
  );
}

/** The menu surface, for a dropdown that must look like the right-click menu
 *  (the triage bar's "more" button hosts SessionMenuItems this way). */
export const CTX_SURFACE = SURFACE;
