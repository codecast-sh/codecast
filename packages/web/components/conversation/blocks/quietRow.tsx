// What a machine put into the conversation (a message from another session, a
// trigger firing, a role's wake), as a row of the feed like any tool's: a
// glyph, who it is from, a summary of what was sent, when, and a chevron. The
// name and the summary are one run of text, so a second line starts at the
// name and has the row's whole width. Opened, the message takes the summary's place.
import { useContext, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { parseSearchTerms } from "@codecast/shared/search";
import { HighlightContext } from "../../HighlightContext";
import { splitAtEntityRefs } from "@codecast/shared/entities";
import { EntityIdPill } from "../../EntityIdPill";
import { ownPress, QUIET_LINE, QUIET_NAME } from "../../../lib/quietRow";
import { formatFullTimestamp, useRelativeTime } from "../../../lib/conversationFormat";

export function QuietRow({
  icon,
  head,
  timestamp,
  family,
  accent = "border-sol-border",
  title,
  actions,
  searchText,
  defaultOpen = false,
  attrs,
  children,
}: {
  icon: ReactNode;
  /** The line itself, between the glyph and the time: inline parts, read as one run of text. */
  head: ReactNode;
  timestamp?: number;
  /** Its data-cc-row family (ModernRow.tsx). */
  family: string;
  /** The rule beside the opened body. */
  accent?: string;
  /** What the glyph means, for a hover and a screen reader. */
  title: string;
  /** What can be done with the opened message, beside its time. */
  actions?: ReactNode;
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
        className="flex min-w-0 cursor-pointer items-start gap-2 rounded-md px-3 py-1 text-[13px] leading-5 text-sol-text-muted transition-colors hover:bg-sol-bg-alt/60"
        data-cc-row-head
      >
        <span data-cc-row-icon role="img" aria-label={title} title={title} className="shrink-0 pt-[3px] text-sol-text-dim modern:pt-0 [&_svg]:h-3.5 [&_svg]:w-3.5">{icon}</span>
        <span data-quiet-line className={QUIET_LINE}>{head}</span>
        {open && actions && <span data-cc-row-meta className="flex shrink-0 items-center gap-2 text-meta leading-5 text-sol-text-dim" {...ownPress}>{actions}</span>}
        {timestamp != null && timestamp > 0 && (
          <span data-cc-row-meta className="shrink-0 text-meta leading-5 text-sol-text-dim" title={formatFullTimestamp(timestamp)}>{relativeTime(timestamp)}</span>
        )}
        {/* The modern style draws every row's chevron itself (globals.css). */}
        <ChevronRight aria-hidden className={`mt-0.5 h-4 w-4 shrink-0 text-sol-text-dim/75 transition-transform modern:hidden ${open ? "rotate-90" : ""}`} />
      </div>
      {open && (
        <div className={`mb-3 ml-[18px] mt-1 border-l-2 pl-3 modern:ml-[7px] modern:pl-[15px] ${accent}`} data-quiet-row-body>
          {children}
        </div>
      )}
    </div>
  );
}

/** The summary. An id the model kept reads as the object's name, looked up as this reader. */
export function QuietSummary({ text }: { text: string }) {
  return (
    <span data-message-gist>
      {splitAtEntityRefs(text).map((part, i) =>
        typeof part === "string" ? part : <span key={i} className={QUIET_NAME} {...ownPress}><EntityIdPill shortId={part.id} bare /></span>,
      )}
    </span>
  );
}
