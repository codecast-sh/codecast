// Turns another session, a trigger or a worker opened that the agent had
// nothing to say to, as one gray line: who woke it, how often, and when. It
// opens to the messages themselves, which the thread draws in their own rows
// (ConversationView renderItem, lib/passRuns).
import { memo, type ReactNode } from "react";
import { ChevronRight, CornerDownRight } from "lucide-react";
import { EntityIdPill } from "../../EntityIdPill";
import { useFold } from "../../../hooks/useFold";
import { useT } from "../../../hooks/useI18n";
import { formatFullTimestamp, useRelativeTime } from "../../../lib/conversationFormat";
import { ownPress } from "../../../lib/quietRow";
import { activityLabel, type PassRun } from "../../../lib/passRuns";
import { MessageMarkdown } from "../markdown";

const SHOWN = 3;
/** A sender's pill in the line's own gray: its name, without the pill's fill or its second control. */
const PASS_PILL = "[&_.entity-ref]:!bg-transparent [&_.entity-ref]:!px-0 [&_.entity-ref]:!font-normal [&_.entity-ref]:!text-sol-text-dim [&_.entity-ref__expand]:hidden";

export const PassLine = memo(function PassLine({ run, open, onToggle, children }: { run: PassRun; open: boolean; onToggle: (head: string) => void; /** The row the line stands on, drawn while the run is open. */ children?: ReactNode }) {
  const t = useT();
  const relativeTime = useRelativeTime();
  const more = run.senders.length - SHOWN;
  // A pass whose turn stayed on screen has nothing behind it to open.
  const opens = run.count > 0;
  const press = () => onToggle(run.head);
  return (
    <>
      <div
        data-cc-row="message"
        data-cc-row-head
        data-pass-line={run.count}
        {...(opens ? {
          role: "button",
          tabIndex: 0,
          "aria-expanded": open,
          onClick: press,
          onKeyDown: (e: React.KeyboardEvent) => {
            if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
            e.preventDefault();
            press();
          },
        } : {})}
        className={`flex min-w-0 items-center gap-2 rounded-md px-3 py-0.5 text-meta leading-5 text-sol-text-dim ${opens ? "cursor-pointer transition-colors hover:bg-sol-bg-alt/60" : ""}`}
      >
        <CornerDownRight data-cc-row-icon aria-hidden className="h-3 w-3 shrink-0" />
        <span className="shrink-0">{run.activity ? activityLabel(run) : t("Passed")}</span>
        <span className="min-w-0 truncate">
          {run.senders.slice(0, SHOWN).map((s, i) => (
            <span key={s.sessionId ?? s.name}>
              {i > 0 && ", "}
              {s.sessionId ? <span className={PASS_PILL} {...ownPress}><EntityIdPill shortId={s.sessionId} label={s.name === s.sessionId ? undefined : s.name} bare /></span> : s.name}
            </span>
          ))}
          {more > 0 && ` +${more}`}
        </span>
        {!run.activity && run.count > 1 && <span className="shrink-0 tabular-nums">×{run.count}</span>}
        {run.at > 0 && <span data-cc-row-meta className="ml-auto shrink-0" title={formatFullTimestamp(run.at)}>{relativeTime(run.at)}</span>}
        {/* The modern style draws every row's chevron itself (globals.css). */}
        {opens && <ChevronRight aria-hidden className={`h-3.5 w-3.5 shrink-0 transition-transform modern:hidden ${open ? "rotate-90" : ""}`} />}
      </div>
      {children}
    </>
  );
});

// The message around the note already says when.
const NOTE_RUN: PassRun = { head: "", activity: "internal", senders: [], count: 1, at: 0 };

/** A working note set among words for the person: the gray line in the note's place, opening to what it says. */
export function InternalNote({ text }: { text: string }) {
  const [open, toggle] = useFold(text);
  return (
    <div data-internal-note className="not-prose my-1 -ml-3">
      <PassLine run={NOTE_RUN} open={open} onToggle={toggle}>
        {open && <div className="mb-2 ml-[18px] border-l-2 border-sol-border pl-3 text-sol-text-muted prose prose-invert prose-sm max-w-none"><MessageMarkdown content={text} /></div>}
      </PassLine>
    </div>
  );
}
