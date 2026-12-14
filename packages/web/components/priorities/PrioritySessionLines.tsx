// The two lines a priority a session runs draws under its title on the list
// (design doc pl-1202, Approved look): its session's open card, yellow, which
// opens in place to be answered; then its done condition, led by the
// session's state. A teammate reads the done condition alone, led by a flag:
// they are not told the session. The work follows, as for any priority.
import { useState } from "react";
import { CircleHelp, Flag } from "lucide-react";
import type { PriorityRow } from "@codecast/shared/contracts/priorities";
import { isPriorityCard } from "@codecast/shared/contracts/priorityCard";
import { useInboxStore, type SessionDecisionItem } from "../../store/inboxStore";
import { SessionStatusMark } from "../inbox/SessionStatusMark";
import { DecisionCompactCard } from "../decisions/DecisionCompactCard";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import type { PrioritySessionLine } from "../../lib/priorityList";
import { cn } from "../../lib/utils";

const LINE = "-mx-1.5 flex min-h-7 min-w-0 items-start gap-x-2 rounded-control px-1.5 py-1 text-left text-ui leading-5 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:py-3";
const GLYPH = "flex h-5 w-4 shrink-0 items-center justify-center";

type Decisions = Record<string, SessionDecisionItem | undefined>;
const openCards = new WeakMap<object, Map<string, string>>();
/**
 * Each session's open card (a pending `cast decide`, never a pass's priority card), by conversation id: its
 * newest. Built once per decisions collection, so every row reads it for one
 * lookup and a row's subscription returns the same id until a card moves.
 */
export function openCardIdOf(decisions: Decisions | undefined, conversationId: string): string | null {
  if (!decisions) return null;
  let by = openCards.get(decisions);
  if (!by) {
    by = new Map();
    const at = new Map<string, number>();
    for (const d of Object.values(decisions)) {
      // A pass's priority card is its person's, never its session's question (isPriorityCard).
      if (!d || d.status !== "pending" || d.asker_ended || isPriorityCard(d)) continue;
      if ((at.get(d.conversation_id) ?? -1) >= d.created_at) continue;
      at.set(d.conversation_id, d.created_at);
      by.set(d.conversation_id, d._id);
    }
    openCards.set(decisions, by);
  }
  return by.get(conversationId) ?? null;
}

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

/** The done line: the done condition, led by its session's state (its owner), or by a flag (a teammate, who is not told the session). */
function DoneLine({ doneWhen, session }: { doneWhen: string; session?: PrioritySessionLine }) {
  return (
    <div data-done-line data-session-state={session?.mark} className={cn(LINE, "text-sol-text-muted")}>
      <span className={GLYPH}>{session ? <SessionStatusMark status={session.mark} size={12} /> : <Flag aria-hidden className="size-3.5 text-sol-text-dim" />}</span>
      <span className="min-w-0 break-words">{doneWhen}</span>
    </div>
  );
}

function OwnCardLine({ sessionId }: { sessionId: string }) {
  const card = useOpenCard(sessionId);
  return card ? <CardLine decision={card} /> : null;
}

/** Both lines, each only when it has something to say; nothing for a priority no session runs. */
export function PrioritySessionLines({ row, session }: { row: Pick<PriorityRow, "session_run" | "done_when">; session?: PrioritySessionLine }) {
  if (!row.session_run) return null;
  if (!session && !row.done_when) return null;
  return (
    <div data-session-lines>
      {session && <OwnCardLine sessionId={session.id} />}
      {row.done_when && <DoneLine doneWhen={row.done_when} session={session} />}
    </div>
  );
}
