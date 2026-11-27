// One hover card for the whole app (session-characters.md S4): 200 ms in,
// 150 ms out, an invisible bridge over the gap so the cursor can cross to the
// card, content that re-arms while hovered, and a single timer so a stale
// close never hides a card the cursor is inside. The reference pill
// (EntityIdPill) owns its own anchor markup for the reveal band and uses the
// hook alone; every other surface wraps its trigger in <HoverCard>.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Popover, PopoverAnchor, PopoverContent } from "./popover";
import { useHoverCard } from "../../hooks/useHoverCard";
import { HoverCardClose } from "../../lib/hoverCardsOff";

export function HoverCard({
  card, children, side = "top", align = "start", className = "w-80", disabled, triggerClassName, focusable, openOnClick,
}: {
  card: ReactNode;
  children: ReactNode;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  /** Width and any extra classes for the card body; the chrome is fixed. */
  className?: string;
  disabled?: boolean;
  triggerClassName?: string;
  /** Also open while keyboard focus is inside the trigger, and close when it leaves: the trigger holds a focusable control. */
  focusable?: boolean;
  /** A click on the trigger opens the card at once (and keeps it open on repeat clicks): for a trigger whose press means "tell me more". */
  openOnClick?: boolean;
}) {
  const h = useHoverCard();
  if (disabled) return <>{children}</>;
  return (
    <Popover open={h.open} onOpenChange={h.setOpen}>
      <PopoverAnchor asChild>
        <span
          className={triggerClassName ?? "inline-flex min-w-0 items-center"}
          onMouseEnter={h.openSoon}
          onMouseLeave={h.closeSoon}
          onFocus={focusable ? h.openSoon : undefined}
          onBlur={focusable ? h.closeSoon : undefined}
          // Capture: the trigger may stop the click's propagation.
          onClickCapture={openOnClick ? () => { h.cancel(); h.setOpen(true); } : undefined}
        >
          {children}
        </span>
      </PopoverAnchor>
      <PopoverContent
        className={`${className} max-w-[calc(100vw-16px)] bg-sol-bg border border-sol-border shadow-xl p-0 relative`}
        side={side}
        align={align}
        sideOffset={6}
        collisionPadding={8}
        onMouseEnter={h.openSoon}
        onMouseLeave={h.closeSoon}
        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        {/* Invisible bridge over the offset gap to the trigger. */}
        <span aria-hidden className={`absolute inset-x-0 h-2 ${side === "bottom" ? "bottom-full" : "top-full"}`} />
        <HoverCardClose.Provider value={h.closeNow}>{card}</HoverCardClose.Provider>
      </PopoverContent>
    </Popover>
  );
}
