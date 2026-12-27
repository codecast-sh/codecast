// What a machine put into the conversation (a message from another session, a
// trigger firing, a role's wake), as a small row: a glyph, who it is from, a
// summary of what was sent, when, and a labelled control that opens the whole
// thing in place. It is quieter than a turn, but the summary is there to be
// read, so it takes the text's own ink and a second line when it needs one.
import { useContext, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { parseSearchTerms } from "@codecast/shared/search";
import { HighlightContext } from "../../HighlightContext";
import { splitAtEntityRefs } from "@codecast/shared/entities";
import { EntityIdPill } from "../../EntityIdPill";
import { ownPress, QUIET_NAME, QUIET_SUMMARY } from "../../../lib/quietRow";
import { formatFullTimestamp, useRelativeTime } from "../../../lib/conversationFormat";

export function QuietRow({
  icon,
  head,
  timestamp,
  family,
  accent = "border-sol-border",
  title,
  opens,
  searchText,
  defaultOpen = false,
  attrs,
  children,
}: {
  icon: ReactNode;
  /** The line itself, between the glyph and the time. */
  head: ReactNode;
  timestamp?: number;
  /** Its data-cc-row family (ModernRow.tsx). */
  family: string;
  /** The rule beside the opened body. */
  accent?: string;
  /** What the glyph means, for a hover and a screen reader. */
  title: string;
  /** What a press opens, as the control names it: "message", "prompt". */
  opens: string;
  /** The text the closed row hides. A search that matches it opens the row, so the match has a mark to land on. */
  searchText?: string;
  defaultOpen?: boolean;
  attrs?: Record<`data-${string}`, string | undefined>;
  children: ReactNode;
}) {
  const query = useContext(HighlightContext);
  const hidden = query && searchText ? searchText.toLowerCase() : "";
  const found = !!hidden && parseSearchTerms(query!).some((term) => hidden.includes(term.toLowerCase()));
  // The person's own press holds until the search changes what is found.
  const [pressed, setPressed] = useState<{ open: boolean; query: string | undefined } | null>(null);
  const open = pressed && (!found || pressed.query === query) ? pressed.open : defaultOpen || found;
  const relativeTime = useRelativeTime();
  const toggle = () => setPressed({ open: !open, query });
  return (
    <div className="mb-0.5" data-cc-row={family} data-quiet-row data-open={open || undefined} {...attrs}>
      <div
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={toggle}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
          e.preventDefault();
          toggle();
        }}
        className="group/quiet flex min-w-0 cursor-pointer items-start gap-2 rounded-md border border-sol-border/40 bg-sol-bg-alt/40 px-3 py-1.5 text-[13px] leading-5 text-sol-text-muted hover:border-sol-border hover:bg-sol-bg-alt"
        data-cc-row-head
      >
        <span data-cc-row-icon role="img" aria-label={title} title={title} className="shrink-0 pt-[3px] text-sol-text-dim [&_svg]:h-3.5 [&_svg]:w-3.5">{icon}</span>
        {head}
        {timestamp != null && timestamp > 0 && (
          <span data-cc-row-meta className="ml-auto shrink-0 text-meta leading-5 text-sol-text-dim" title={formatFullTimestamp(timestamp)}>{relativeTime(timestamp)}</span>
        )}
        <span data-quiet-row-toggle className="inline-flex shrink-0 items-center gap-1 rounded border border-sol-border px-1.5 text-meta leading-[18px] text-sol-text-muted group-hover/quiet:text-sol-text">
          {open ? "Hide" : "Show"} {opens}
          <ChevronDown className={`h-3 w-3 transition-transform ${open ? "rotate-180" : ""}`} />
        </span>
      </div>
      {open && (
        <div className={`mb-3 ml-[18px] mt-0.5 border-l-2 pl-3 pr-3 ${accent} modern:mb-2 modern:ml-6 modern:rounded-card modern:border modern:border-sol-border modern:bg-[var(--cc-m-tint)] modern:px-4 modern:py-3`} data-quiet-row-body>
          {children}
        </div>
      )}
    </div>
  );
}

/** The summary. An id the model kept reads as the object's name, looked up as this reader. */
export function QuietSummary({ text }: { text: string }) {
  return (
    <span data-cc-row-text data-message-gist className={QUIET_SUMMARY}>
      {splitAtEntityRefs(text).map((part, i) =>
        typeof part === "string" ? part : <span key={i} className={QUIET_NAME} {...ownPress}><EntityIdPill shortId={part.id} bare /></span>,
      )}
    </span>
  );
}
