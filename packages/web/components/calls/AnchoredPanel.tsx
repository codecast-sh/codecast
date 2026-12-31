import { useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef, type RefObject } from "react";
import { cn } from "../../lib/utils";
import { Popover, PopoverAnchor, PopoverContent } from "../ui/popover";

/** What a panel portaled to the body would have inherited where its control
 *  sits: a dark room inside the page (the guest's page, the desktop call
 *  windows) sets its own palette and type. Dark on <html> is left alone: the
 *  body already has it, and a second `dark` below it would put Solarized over
 *  the person's colour theme, which is written inline on <html>. */
function inheritedLook(anchor: HTMLElement | null) {
  const scope = anchor?.closest<HTMLElement>(".dark");
  if (!scope || scope === document.documentElement) return null;
  return { className: "dark", fontFamily: getComputedStyle(scope).fontFamily };
}

/**
 * A panel opened from a control on a call surface (the guest link, the two
 * questions about the recording): the kit's Popover, anchored to `anchorRef`,
 * the control's own wrapper. It is portaled, so a clipped header cannot cut
 * it; Popover follows the control when it moves, flips when its side has no
 * room, and holds it inside the window, scrolling when it is still too tall.
 *
 * Focus lands on the panel, never on one of its buttons, and goes back to the
 * control unless a press elsewhere put it somewhere. Escape closes the panel
 * and stops there (the stage behind collapses on it). A press on the control
 * is the control's own toggle, not a dismissal.
 */
export function AnchoredPanel({
  open,
  onClose,
  anchorRef,
  label,
  className,
  children,
  ...content
}: {
  open: boolean;
  onClose: () => void;
  anchorRef: RefObject<HTMLElement | null>;
  /** The panel's name, for screen readers. */
  label: string;
} & Pick<ComponentPropsWithoutRef<typeof PopoverContent>, "side" | "align" | "sideOffset" | "collisionPadding" | "hideWhenDetached" | "onKeyDown" | "className" | "children">) {
  // A panel mounted open, in the same commit as its control, waits for the
  // control's ref to be attached before it reads anything from it.
  const [mounted, setMounted] = useState(false);
  useLayoutEffect(() => setMounted(true), []);
  const pressedOutside = useRef(false);
  const shown = open && mounted;
  const look = shown ? inheritedLook(anchorRef.current) : null;
  return (
    <Popover open={shown} onOpenChange={(next) => !next && onClose()}>
      <PopoverAnchor virtualRef={anchorRef as RefObject<HTMLElement>} />
      <PopoverContent
        collisionPadding={8}
        {...content}
        aria-label={label}
        tabIndex={-1}
        style={look ? { fontFamily: look.fontFamily } : undefined}
        className={cn(
          look?.className,
          "z-[260] max-h-[var(--radix-popover-content-available-height)] overflow-y-auto overscroll-contain rounded-xl border-0 bg-sol-bg-alt text-left text-sol-text shadow-2xl ring-1 ring-black/10 duration-150 dark:ring-white/[0.08] motion-reduce:animate-none",
          className,
        )}
        onOpenAutoFocus={(e) => {
          pressedOutside.current = false;
          e.preventDefault();
          (e.currentTarget as HTMLElement | null)?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          if (!pressedOutside.current) anchorRef.current?.querySelector<HTMLElement>("button, [tabindex]")?.focus({ preventScroll: true });
        }}
        onEscapeKeyDown={(e) => e.stopPropagation()}
        // The app behind the stage takes focus on its own (a composer, a
        // session arriving); only a press or Escape puts the panel away.
        onFocusOutside={(e) => e.preventDefault()}
        onPointerDownOutside={(e) => {
          if (anchorRef.current?.contains(e.target as Node)) e.preventDefault();
          else pressedOutside.current = true;
        }}
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}
