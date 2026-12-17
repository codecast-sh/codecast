// A call on a priority page's History (components/priorities/Items
// DoneTimeline): what the call changed here. Its title opens the call; then
// the lines the listener took from it, as quotes, each opening the call at
// those lines (the first two, cut to three lines, until Show all); then what
// they became: the note its session got (and whether it has read it yet), or
// for a priority the call started, the session that started from them; then
// what that session sent other sessions after reading it. Opened from the
// /priorities call banner (`?call=cl-286`), the entry is lit, open in full
// and scrolled into view.
import { useRef, useState } from "react";
import Link from "next/link";
import { Phone } from "lucide-react";
import { callAnchorHref, callExcerptHref } from "@codecast/shared/contracts";
import type { PriorityCallEntry } from "@codecast/shared/contracts/priorities";
import { useMountEffect } from "../../hooks/useMountEffect";
import { useT } from "../../hooks/useI18n";
import { RANK_COLUMN } from "../../lib/priorityList";
import { cn } from "../../lib/utils";
import { EntityIdPill } from "../EntityIdPill";

/** The quotes an entry shows before Show all. */
const QUOTES_SHOWN = 2;
const TIME = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

export function CallHistoryEntry({ entry, lit }: { entry: PriorityCallEntry; lit: boolean }) {
  const t = useT();
  const [all, setAll] = useState(lit);
  const ref = useRef<HTMLLIElement>(null);
  useMountEffect(() => {
    if (lit) ref.current?.scrollIntoView?.({ block: "center" });
  });
  const quotes = all ? entry.quotes : entry.quotes.slice(0, QUOTES_SHOWN);
  const hidden = entry.quotes.length - quotes.length;
  return (
    <li ref={ref} data-call-entry={entry.call} data-lit={lit || undefined} className={cn(RANK_COLUMN.wide, "items-start")}>
      <span className="flex h-7 items-center justify-center [@media(pointer:coarse)]:h-11">
        <span aria-hidden data-timeline-node="call" className="flex size-4 items-center justify-center rounded-full border border-sol-cyan/50 bg-sol-bg text-sol-cyan">
          <Phone className="size-2.5" strokeWidth={2.5} />
        </span>
      </span>
      <div className={cn("-mx-1.5 min-w-0 rounded-control px-1.5 pb-2", lit && "scroll-mt-16 bg-sol-yellow/[0.05] ring-1 ring-inset ring-sol-yellow/60")}>
        <div className="flex min-h-7 items-baseline gap-2 py-1 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:py-3">
          <span className="min-w-0 text-ui text-sol-text-muted">
            {entry.started ? t("Started from the call") : t("Call")}{" "}
            <Link href={callAnchorHref(entry.call)} data-call-title className="font-medium text-sol-text hover:underline">{entry.title}</Link>
          </span>
          <span className="ml-auto shrink-0 whitespace-nowrap text-meta tabular-nums text-sol-text-dim">{TIME.format(entry.at)}</span>
        </div>
        {quotes.length > 0 && (
          <ul data-call-quotes className="space-y-1.5">
            {quotes.map((q) => (
              <li key={q.from_seq}>
                <Link
                  href={callExcerptHref(entry.call, { from_seq: q.from_seq, to_seq: q.to_seq })}
                  data-call-quote={`${q.from_seq}-${q.to_seq}`}
                  title={t("Open the call at these lines")}
                  className="block rounded-md bg-sol-text/[0.04] px-2.5 py-1.5 no-underline hover:bg-sol-text/[0.07]"
                >
                  <span className="block text-meta font-medium text-sol-text-dim">{q.mine ? t("You") : q.speaker}</span>
                  <span className={cn("block text-ui leading-5 text-sol-text", !all && "line-clamp-3")}>{q.text}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
        {(hidden > 0 || (all && entry.quotes.length > QUOTES_SHOWN)) && (
          <button
            type="button"
            data-call-quotes-toggle
            onClick={() => setAll((a) => !a)}
            className="-ml-1 mt-1 inline-flex min-h-6 items-center rounded px-1 text-meta text-sol-text-dim hover:bg-sol-bg-alt hover:text-sol-text [@media(pointer:coarse)]:min-h-11"
          >
            {all ? t("Show less") : t("{count, plural, one {Show # more quote} other {Show # more quotes}}", { count: hidden })}
          </button>
        )}
        {entry.told && (
          <div data-call-sent className="mt-2 space-y-1 text-meta text-sol-text-dim">
            <p data-call-told className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
              {entry.started ? t("Its session") : t("Sent to its session")}
              <EntityIdPill shortId={entry.told.session} type="session" />
              {entry.started ? (entry.quotes.length ? t("started from these lines") : t("started from this call")) : entry.told.read ? t("· read") : t("· it reads this at its next look")}
            </p>
            {entry.then.map((s) => (
              <p key={`${s.kind}:${s.session}:${s.at}`} data-call-then={s.kind} className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 pl-3">
                <span aria-hidden>↳</span>
                {s.kind === "spawn" ? t("then started") : t("then told")}
                <EntityIdPill shortId={s.session} type="session" label={s.title} />
                {s.text && <span data-call-then-text className="min-w-0 basis-full truncate pl-4 italic text-sol-text-muted sm:basis-auto sm:pl-0">“{s.text}”</span>}
              </p>
            ))}
          </div>
        )}
      </div>
    </li>
  );
}
