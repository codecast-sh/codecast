// A session's pinned state on /priorities (hooks/useSessionPin, the inbox
// card's reading of the same store row), so where a priority's session stands
// reads on the list without opening its pane: a quiet line under a session's
// line, the whole state in its hover card, and on a priority its own session
// runs, a line under the goal (while that session is not listed among the
// work) whose hover card, like the title's, holds the state whole.
import Link from "next/link";
import { Pin } from "lucide-react";
import type { SessionPin } from "../../hooks/useSessionPin";
import { HoverCard } from "../ui/HoverCard";

/** The card's one line, under a session line's title: its pin in the mark's column, cut to one line. */
export function SessionPinLine({ pin }: { pin: SessionPin }) {
  return (
    <span data-item-pin className="flex min-w-0 basis-full items-start gap-x-2 text-meta leading-snug text-sol-text-muted">
      <span className="flex h-4 w-4 shrink-0 items-center justify-center"><Pin aria-hidden className="size-2.5 text-sol-text-dim" strokeWidth={2.4} /></span>
      <span className="min-w-0 truncate">{pin.line}</span>
    </span>
  );
}

/** The whole state, every line of it, as a hover card's head. */
export function SessionPinWhole({ pin }: { pin: SessionPin }) {
  return (
    <div data-pin-whole className="flex items-start gap-1.5 border-b border-sol-border/40 px-3 py-2 text-meta leading-snug text-sol-text">
      <Pin aria-hidden className="mt-[3px] size-2.5 shrink-0 text-sol-text-dim" strokeWidth={2.4} />
      <p className="min-w-0 whitespace-pre-wrap break-words">{pin.text}</p>
    </div>
  );
}

/** `children` with the whole state on hover; as they are when there is none. */
export function SessionPinHover({ pin, children, className }: { pin: SessionPin | null; children: React.ReactNode; className?: string }) {
  // No card at all without a state: a list draws a title per priority, and most have none.
  if (!pin) return <>{children}</>;
  return (
    <HoverCard side="bottom" className="w-80" triggerClassName={className} card={<SessionPinWhole pin={pin} />}>
      {children}
    </HoverCard>
  );
}

const LINE = "-mx-1.5 flex min-h-7 min-w-0 flex-1 items-start gap-x-2 rounded-control px-1.5 py-1 text-ui leading-5 text-sol-text-muted hover:bg-sol-bg-alt/60 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:py-3";

/** A priority its own session runs: that session's state under the goal line, opening the session. */
export function OwnSessionPin({ pin, href }: { pin: SessionPin; href: string }) {
  return (
    <SessionPinHover pin={pin} className="flex min-w-0">
      <Link href={href} data-own-pin className={LINE}>
        <span className="flex h-5 w-4 shrink-0 items-center justify-center"><Pin aria-hidden className="size-3 text-sol-text-dim" strokeWidth={2.4} /></span>
        <span className="min-w-0 truncate">{pin.line}</span>
      </Link>
    </SessionPinHover>
  );
}
