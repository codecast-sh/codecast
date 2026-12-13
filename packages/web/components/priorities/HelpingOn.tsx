// "Helping on", above /priorities' sections: the live sessions the viewer
// started on teammates' priorities (lib/priorityGlance helpingOn), one line
// each: the session's mark in the rank column, then at the text edge its
// priority's owner's face, the priority and the session. A line opens the
// session (its target: its own conversation, or the lead it rides). Its name
// ends with the word its mark says. The first HELPING_SHOWN lines show (the
// order puts the ones that need the viewer first); "+n more" opens the rest,
// for this visit only.
import { memo, useState } from "react";
import Link from "next/link";
import { SessionStatusMark } from "../inbox/SessionStatusMark";
import { helpingTitle, type HelpingItem } from "../../lib/priorityGlance";
import { RANK_COLUMN, sessionRowStatus, type ListLayout } from "../../lib/priorityList";
import { cn } from "../../lib/utils";
import { HELPING_SHOWN } from "./glance";
import { OwnerFace } from "./PrioritySections";
import { useSessionLabel } from "../../hooks/useSessionLabel";

/** A group heading's small caps (PrioritySections LABEL). */
const LABEL = "text-mark font-semibold uppercase tracking-wide text-sol-text-dim";

/** Memoized: the page re-renders on every focus move with the same items. */
export const HelpingOnStrip = memo(function HelpingOnStrip({ items, layout }: { items: HelpingItem[]; layout: ListLayout }) {
  const [all, setAll] = useState(false);
  if (!items.length) return null;
  const more = items.length - HELPING_SHOWN;
  const shown = all || more <= 0 ? items : items.slice(0, HELPING_SHOWN);
  return (
    <section data-helping-on className="pb-2">
      <div className={cn(RANK_COLUMN[layout], "items-center pt-2")}>
        <span />
        <span className={cn("flex items-baseline gap-2", LABEL)}>
          Helping on<span className="font-normal tabular-nums">{items.length}</span>
        </span>
      </div>
      <ul>
        {shown.map((item) => (
          <li key={item.session.id}>
            <HelpingLine item={item} layout={layout} />
          </li>
        ))}
      </ul>
      {more > 0 && (
        <div className={RANK_COLUMN[layout]}>
          <span />
          <span>
            <button
              type="button"
              data-helping-more
              aria-expanded={all}
              onClick={() => setAll((a) => !a)}
              className={cn("-ml-1 inline-flex min-h-6 items-center rounded px-1 hover:bg-sol-bg-alt hover:text-sol-text [@media(pointer:coarse)]:min-h-11", LABEL)}
            >
              {all ? "Show less" : `+${more} more`}
            </button>
          </span>
        </div>
      )}
    </section>
  );
});

function HelpingLine({ item, layout }: { item: HelpingItem; layout: ListLayout }) {
  const { mark } = sessionRowStatus(item.session);
  const label = useSessionLabel(item.session);
  const title = helpingTitle(item);
  return (
    <Link
      href={item.session.href}
      data-helping-item={item.session.short_id}
      title={title}
      aria-label={title}
      className={cn(
        RANK_COLUMN[layout],
        "min-h-7 items-center rounded-control outline-none hover:bg-sol-bg-alt focus-visible:ring-2 focus-visible:ring-sol-text-dim/60 [@media(pointer:coarse)]:min-h-11",
      )}
    >
      <span className="flex justify-center">
        <SessionStatusMark status={mark} size={12} />
      </span>
      <span className="flex min-w-0 items-center gap-2 text-ui">
        <OwnerFace row={item.row} />
        <span className="min-w-0 truncate">
          <span className="text-sol-text">{item.row.title}</span>
          <span className="px-1.5 text-sol-text-dim" aria-hidden>·</span>
          <span className="text-sol-text-muted">{label}</span>
        </span>
      </span>
    </Link>
  );
}
