// A priority's progress, as its own session estimates it toward its done
// condition (shared contracts/priorities): the goal line's meter (a short bar and
// its percent, "~" when its session is unsure), the page's summary under its
// goal (the meter with its confidence, age and basis; or that a goal change
// reset it), and its History's entries (shared progressEntries): each estimate with what it moved
// from, and each goal change with the estimate it reset.
import { useT } from "../../hooks/useI18n";
import { useNowWhen } from "../../hooks/useCoarseNow";
import { formatRelativeTime } from "../../lib/conversationFormat";
import { progressWord, type PriorityProgress, type ProgressEntry } from "@codecast/shared/contracts/priorities";
import { RANK_COLUMN } from "../../lib/priorityList";
import { cn } from "../../lib/utils";
import { GoalGlyph } from "./GoalGlyph";

/** The rank's cyan (lib/priorities RANK_INK) as a fill. */
const FILL = "color-mix(in srgb, var(--sol-cyan) 70%, var(--sol-text))";
const TRACK = "color-mix(in srgb, var(--sol-border) 45%, transparent)";
const TIME = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

/** The meter's hover words: the estimate whole, with when it was set. */
const progressTitle = (p: PriorityProgress): string =>
  `${p.pct}% of the way to its goal · ${p.confidence} confidence · ${new Date(p.at).toLocaleString()}\n${p.basis}`;

/** A bar `width` wide, filled to the percent. */
function Bar({ pct, className }: { pct: number; className: string }) {
  return (
    <span aria-hidden className={cn("relative inline-block h-[4px] shrink-0 overflow-hidden rounded-full", className)} style={{ background: TRACK }}>
      <span className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${Math.max(0, Math.min(100, pct))}%`, background: FILL }} />
    </span>
  );
}

/** The goal line's meter: a short bar and its percent, the estimate whole on hover. */
export function ProgressMeter({ progress }: { progress: PriorityProgress }) {
  const t = useT();
  return (
    <span
      data-progress={progress.pct}
      data-confidence={progress.confidence}
      title={progressTitle(progress)}
      aria-label={t("{pct}% done", { pct: progress.pct })}
      className="inline-flex shrink-0 items-center gap-1.5 self-center whitespace-nowrap text-meta tabular-nums text-sol-text-dim"
    >
      {/* Narrow, the percent alone carries it. */}
      <Bar pct={progress.pct} className="w-8 max-sm:hidden" />
      {progressWord(progress)}
    </span>
  );
}

/** Under the page's goal: the estimate with its confidence and age, then its basis; or that a goal change reset it. */
export function ProgressSummary({ progress, reset }: { progress: PriorityProgress | undefined; reset: boolean }) {
  const t = useT();
  const now = useNowWhen((n) => (progress ? formatRelativeTime(progress.at, n) : ""), 60_000);
  if (!progress) {
    if (!reset) return null;
    return <p data-progress-summary="reset" className="mt-2 text-meta text-sol-text-dim">{t("Reset by new goal · not estimated yet")}</p>;
  }
  return (
    <div data-progress-summary={progress.pct} className="mt-2 max-w-[72ch]">
      <div className="flex items-center gap-2 text-meta tabular-nums text-sol-text-dim">
        <Bar pct={progress.pct} className="w-24" />
        <span className="font-medium text-sol-text-muted">{t("{pct}% done", { pct: progress.pct })}</span>
        <span>{t("{confidence} confidence", { confidence: progress.confidence })}</span>
        <span title={new Date(progress.at).toLocaleString()}>{formatRelativeTime(progress.at, now)}</span>
      </div>
      <p data-progress-basis className="mt-0.5 break-words text-ui leading-5 text-sol-text-muted">{progress.basis}</p>
    </div>
  );
}

/** One progress event on the page's History (components/priorities/Items DoneTimeline). */
export function ProgressHistoryEntry({ entry }: { entry: ProgressEntry }) {
  const t = useT();
  const e = entry.event;
  return (
    <li data-progress-entry={entry.kind} className={cn(RANK_COLUMN.wide, "items-start")}>
      <span className="flex h-7 items-center justify-center [@media(pointer:coarse)]:h-11">
        {entry.kind === "goal"
          ? <span aria-hidden data-timeline-node="goal" className="flex size-4 items-center justify-center rounded-full border border-sol-border bg-sol-bg text-sol-text-dim"><GoalGlyph defined={e.kind === "goal" && e.done_when != null} className="size-2.5" /></span>
          : <span aria-hidden data-timeline-node="progress" className="size-2.5 rounded-full border-2 bg-sol-bg" style={{ borderColor: FILL }} />}
      </span>
      <div className="min-w-0 pb-1.5">
        <div className="flex min-h-7 items-baseline gap-2 py-1 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:py-3">
          <span className="min-w-0 text-ui text-sol-text-muted">
            {entry.kind === "goal" ? (
              <>
                <span className="font-medium text-sol-text">{e.kind === "goal" && e.done_when == null ? t("Goal cleared") : t("New goal")}</span>
                {entry.resetFrom != null && <span className="text-sol-text-dim"> · {t("progress reset from {pct}%", { pct: entry.resetFrom })}</span>}
              </>
            ) : e.kind === "estimate" && (
              <>
                <span data-progress-move className="font-medium tabular-nums text-sol-text">
                  {entry.from != null && entry.from !== e.pct ? `${entry.from}% → ${e.pct}%` : `${e.pct}%`}
                </span>
                <span className="text-sol-text-dim"> · {entry.afterGoal ? t("first against the new goal") : entry.from === e.pct ? t("unchanged") : entry.from == null ? t("first estimate") : null}{entry.afterGoal || entry.from === e.pct || entry.from == null ? " · " : ""}{t("{confidence} confidence", { confidence: e.confidence })}</span>
              </>
            )}
          </span>
          <span className="ml-auto shrink-0 whitespace-nowrap text-meta tabular-nums text-sol-text-dim">{TIME.format(e.at)}</span>
        </div>
        {e.kind === "estimate" && e.basis && <p data-progress-basis className="break-words text-ui leading-5 text-sol-text-dim">{e.basis}</p>}
        {e.kind === "goal" && e.done_when && <p data-progress-goal className="whitespace-pre-wrap break-words text-ui leading-5 text-sol-text-dim">{e.done_when}</p>}
      </div>
    </li>
  );
}
