"use client";
// The decisions an address names (`?set=`), beside the one that is open: those
// and nothing else, in the order named, each saying whether it is still open
// and how it was answered. The way into a set someone sent, or the ones a
// message, a line or a selection named.
import Link from "next/link";
import { Check, CircleDot } from "lucide-react";
import { useInboxStore } from "../../store/inboxStore";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { useDecisionSet, type SetMemberState } from "../../hooks/useDecisionSet";
import { useT } from "../../hooks/useI18n";
import { answeredLabel } from "../../lib/decisionQueue";
import { decisionRowOf } from "../../lib/decisions/decisionRef";
import { decisionSetHref } from "../../lib/decisions/decisionSet";
import { priorityCardAnswerWord, priorityCardAsk } from "../../lib/priorityCardDecision";
import { ageShort } from "../../lib/lineFlow";
import { ShareControl } from "../ShareControl";

export function DecisionSetList({ set, activeId, onPick }: { set: readonly string[]; activeId?: string; onPick?: () => void }) {
  const t = useT();
  const members = useDecisionSet(set);
  const open = set.filter((r) => members.get(r) === "open").length;
  const now = useCoarseNow(60_000);
  return (
    <div className="flex h-full min-h-0 flex-col" data-decision-set={set.length}>
      <header className="flex items-center gap-2 border-b border-sol-border/40 px-4 py-3">
        <h1 className="text-sm font-semibold text-sol-text">{t("{count, plural, one {# decision} other {# decisions}}", { count: set.length })}</h1>
        <span className="text-meta tabular-nums text-sol-text-dim">{t("{count} open", { count: open })}</span>
        <ShareControl label="decisions" path={decisionSetHref(set[0], set)} className="ml-auto" />
      </header>
      <nav className="min-h-0 flex-1 overflow-y-auto py-1" aria-label={t("Decisions in this set")}>
        {set.map((ref) => <SetRow key={ref} refId={ref} set={set} activeId={activeId} now={now} state={members.get(ref)} onPick={onPick} />)}
      </nav>
    </div>
  );
}

function SetRow({ refId, set, activeId, now, state, onPick }: { refId: string; set: readonly string[]; activeId?: string; now: number; state?: SetMemberState; onPick?: () => void }) {
  const d = useInboxStore((s) => decisionRowOf(s, refId));
  const t = useT();
  const here = !!activeId && [refId, d?._id, d?.short_id].some((x) => x?.toLowerCase() === activeId.toLowerCase());
  const pending = d?.status === "pending";
  const answer = !d || pending ? null : priorityCardAnswerWord(d) ?? (d.status === "answered" ? answeredLabel(d) ?? t("Answered") : d.status === "withdrawn" ? t("Withdrawn") : t("Dismissed"));
  if (state === "missing") return (
    <div data-decision-set-row={refId} data-missing className="flex gap-2.5 px-4 py-2 pl-[2.375rem] text-sm text-sol-text-dim">
      <span className="font-mono">{refId}</span>{t("Not yours to open")}
    </div>
  );
  return (
      <Link
        href={decisionSetHref(refId, set)}
        replace
        onClick={onPick}
        aria-current={here ? "page" : undefined}
        data-decision-set-row={refId}
        className={`flex items-start gap-2.5 px-4 py-2 text-sm no-underline ${here ? "bg-sol-bg-highlight text-sol-text" : pending || !d ? "text-sol-text hover:bg-sol-bg-alt" : "text-sol-text-muted hover:bg-sol-bg-alt"}`}
      >
        <span className="flex h-5 w-3.5 shrink-0 items-center justify-center">
          {answer ? <Check className="h-3.5 w-3.5 text-sol-green" aria-hidden /> : pending ? <CircleDot className={`h-3 w-3 ${d.blocking ? "text-sol-yellow" : "text-sol-blue"}`} aria-hidden /> : null}
        </span>
        <span className="min-w-0 flex-1">
          <span className="line-clamp-2">{d ? (d.priority_card ? priorityCardAsk(d.priority_card) : d.question) : refId}</span>
          {answer && <span className="block truncate text-meta text-sol-green" title={answer}>{answer}</span>}
        </span>
        {pending && <span className="shrink-0 text-meta leading-5 tabular-nums text-sol-text-dim">{ageShort(now - d.created_at)}</span>}
      </Link>
  );
}
