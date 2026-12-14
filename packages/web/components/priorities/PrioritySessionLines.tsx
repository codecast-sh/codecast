// The two lines a priority a session runs draws under its title on the list
// (design doc pl-1202, Approved look): its session's open card, yellow, which
// opens in place to be answered; then its done condition, led by the
// session's state while it has one to show and by the done condition's flag
// while it sleeps (lib/priorityList doneLineMark), lighter than the work, on
// one line, opening the priority's page (the title opens the session). A
// teammate reads the done condition alone, led by the flag: they are not told
// the session. The work follows, as for any priority.
import { useState } from "react";
import Link from "next/link";
import { CircleHelp, Flag } from "lucide-react";
import type { PriorityRow } from "@codecast/shared/contracts/priorities";
import { useInboxStore, type SessionDecisionItem } from "../../store/inboxStore";
import { SessionStatusMark } from "../inbox/SessionStatusMark";
import { DecisionCompactCard } from "../decisions/DecisionCompactCard";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { doneLineMark, openCardIdOf, type PrioritySessionLine } from "../../lib/priorityList";
import { priorityHref } from "../../lib/priorities";
import { cn } from "../../lib/utils";

const LINE = "-mx-1.5 flex min-h-7 min-w-0 items-start gap-x-2 rounded-control px-1.5 py-1 text-left text-ui leading-5 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:py-3";
const GLYPH = "flex h-5 w-4 shrink-0 items-center justify-center";

type Decisions = Record<string, SessionDecisionItem | undefined>;

/** Its session's open card from the store (the decision queue's home), subscribed by its id alone. */
function useOpenCard(sessionId: string): SessionDecisionItem | undefined {
  const id = useInboxStore((s) => openCardIdOf(s.sessionDecisions as Decisions, sessionId));
  return useInboxStore((s) => (id ? (s.sessionDecisions as Decisions)[id] : undefined));
}

/** The card line: an open decision's glyph (the one Activity draws for a pending card) and the question, in yellow, opening the card itself, answerable where it opens (its link goes to the decision's page). */
function CardLine({ decision }: { decision: SessionDecisionItem }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" data-session-card={decision.short_id ?? decision._id} className={cn(LINE, "w-full text-sol-yellow hover:bg-sol-bg-alt/60")}>
          <span className={GLYPH}><CircleHelp aria-hidden className="size-3.5" /></span>
          <span className="min-w-0 break-words">{decision.question}</span>
        </button>
      </PopoverTrigger>
      {open && (
        <PopoverContent side="bottom" align="start" sideOffset={4} collisionPadding={8} data-session-card-open className="w-[28rem] max-w-[calc(100vw-16px)] border border-sol-border bg-sol-bg p-2 shadow-xl">
          <DecisionCompactCard decision={decision} showTask={false} />
        </PopoverContent>
      )}
    </Popover>
  );
}

/**
 * The done line: the done condition on one line, cut with an ellipsis, led by
 * its session's state or the flag (doneLineMark), in the work's muted weight.
 * It opens the priority's page, which holds the condition whole; the title
 * opens the session, so a "needs you" here is one click from acting on it.
 */
function DoneLine({ shortId, doneWhen, session }: { shortId: string; doneWhen: string; session?: PrioritySessionLine }) {
  const mark = doneLineMark(session);
  return (
    <Link href={priorityHref(shortId)} data-done-line data-session-state={session?.mark} data-opens="page" className={cn(LINE, "text-sol-text-muted hover:bg-sol-bg-alt/60")}>
      <span className={GLYPH}>{mark === "flag" ? <Flag aria-hidden data-done-flag className="size-3.5 text-sol-text-dim" /> : <SessionStatusMark status={mark} size={12} />}</span>
      <span data-done-text title={doneWhen} className="min-w-0 truncate">{doneWhen}</span>
    </Link>
  );
}

function OwnCardLine({ sessionId }: { sessionId: string }) {
  const card = useOpenCard(sessionId);
  return card ? <CardLine decision={card} /> : null;
}

/** Both lines, each only when it has something to say; nothing for a priority no session runs. */
export function PrioritySessionLines({ row, session }: { row: Pick<PriorityRow, "short_id" | "session_run" | "done_when">; session?: PrioritySessionLine }) {
  if (!row.session_run) return null;
  if (!session && !row.done_when) return null;
  return (
    <div data-session-lines>
      {session && <OwnCardLine sessionId={session.id} />}
      {row.done_when && <DoneLine shortId={row.short_id} doneWhen={row.done_when} session={session} />}
    </div>
  );
}
