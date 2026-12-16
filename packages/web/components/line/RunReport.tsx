"use client";
// A run told as a report (the-line-end-to-end.md LE16), in pieces the run
// page, the task page's Line block and the project's Line tab share: the
// outcome sentence, the path in phases, and the runs on one cause. The words
// come from lib/line/runReport, so a run reads the same everywhere.
import { useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import { ArrowUpRight, Check, ChevronRight, Hand, HelpCircle, Loader2, Minus, Pause, X } from "lucide-react";
import { useSyncRuns, useTaskRuns } from "../../hooks/useSyncRuns";
import { useWorkflowRuns } from "../../hooks/useSyncWorkflows";
import { causeRunEntries, runOutcome, shortDay, type OutcomeTone, type ReportPhase, type ReportRun, type ReportStep, type ReportTask, type StepState, type OutcomeOpts } from "../../lib/line/runReport";
import { cn } from "../../lib/utils";
import { runHref } from "../../lib/decisionLinks";
import { optionIsShip } from "@codecast/shared/contracts/shipAnswer";
import { LeasePlaceText } from "../LeasePlaceText";

const TONE: Record<OutcomeTone, string> = {
  shipped: "text-sol-green",
  closed: "text-sol-text-muted",
  live: "text-sol-cyan",
  waiting: "text-sol-yellow",
  stuck: "text-sol-orange",
  failed: "text-sol-red",
  calm: "text-sol-text",
};

/** An outcome's tone as its text color. */
export const outcomeToneClass = (tone: OutcomeTone) => TONE[tone];

/** The run's outcome in one sentence, in its tone. `muted` draws a run that
 *  no longer speaks for the cause (a later run followed it): red is kept for
 *  the cause's state now. `brief` is a row's version (runOutcome). */
export function RunOutcomeText({ run, task, className, muted, brief, graph, ask }: { run: ReportRun; task?: ReportTask | null; className?: string; muted?: boolean; brief?: boolean } & OutcomeOpts) {
  const o = runOutcome(run, task, undefined, brief, { graph, ask });
  return <span className={cn(muted ? "text-sol-text-dim" : TONE[o.tone], className)} data-run-outcome={o.end ?? run.status}>{o.text}</span>;
}

/** A chip in the outcome row: a link to where the thing lives. */
export function ReportChip({ href, children, title, tone = "default", external }: { href: string; children: ReactNode; title?: string; tone?: "default" | "ship" | "drop" | "revise"; external?: boolean }) {
  const toneCls = tone === "ship" ? "border-sol-green/40 text-sol-green" : tone === "drop" ? "border-sol-red/40 text-sol-red" : tone === "revise" ? "border-sol-yellow/40 text-sol-yellow" : "border-sol-border/50 text-sol-text-muted";
  const cls = cn("inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-meta max-w-[22rem] min-w-0 hover:bg-sol-bg-alt transition-colors", toneCls);
  const body = <><span className="truncate">{children}</span>{external && <ArrowUpRight className="w-3 h-3 shrink-0" />}</>;
  return external
    ? <a href={href} target="_blank" rel="noreferrer" className={cls} title={title} data-report-chip>{body}</a>
    : <Link href={href} className={cls} title={title} data-report-chip>{body}</Link>;
}

/** An answer's tone, from its words: Ship, Revise, Drop. */
export const answerTone = (answer: string | null | undefined): "ship" | "drop" | "revise" | "default" =>
  optionIsShip(answer) ? "ship" : /^drop\b/i.test(answer ?? "") ? "drop" : /^revise\b/i.test(answer ?? "") ? "revise" : "default";

const STEP_MARK: Record<StepState, { icon: typeof Check; cls: string }> = {
  done: { icon: Check, cls: "text-sol-green" },
  failed: { icon: X, cls: "text-sol-red" },
  live: { icon: Loader2, cls: "text-sol-cyan animate-spin" },
  waiting: { icon: Pause, cls: "text-sol-yellow" },
  noted: { icon: Hand, cls: "text-sol-text-dim" },
  nothing: { icon: Minus, cls: "text-sol-text-muted" },
  unknown: { icon: HelpCircle, cls: "text-sol-text-muted" },
};

/** A station's state as its mark: the same check, cross, spinner and pause every run path draws. */
export function StepMark({ state, className }: { state: StepState; className?: string }) {
  const mark = STEP_MARK[state];
  const Icon = mark.icon;
  return <Icon className={cn("w-3.5 h-3.5 shrink-0", mark.cls, className)} aria-hidden />;
}

/** The path a run took, phase by phase: each station's result in one line and
 *  the session that did it; the stations it did not reach fold per phase.
 *  A run with no phases (one group of steps) is just its steps. */
export function RunPathView({ phases, ended }: { phases: ReportPhase[]; ended: boolean }) {
  const bare = phases.length === 1 && phases[0].key === "steps";
  return (
    <ol className="space-y-3" data-run-path>
      {phases.map((p) => <PhaseRow key={p.key} phase={p} ended={ended} bare={bare} />)}
    </ol>
  );
}

function PhaseRow({ phase, ended, bare }: { phase: ReportPhase; ended: boolean; bare?: boolean }) {
  const [open, setOpen] = useState(false);
  const skipped = phase.steps.length === 0;
  const notReached = ended ? "skipped" : "not reached yet";
  // Below sm the phase sits above its steps, so a result gets the row's width.
  return (
    <li className={cn("grid grid-cols-1 gap-x-4 gap-y-0.5", !bare && "sm:grid-cols-[6.5rem_1fr]")} data-run-phase={phase.key} data-phase-state={phase.state}>
      {!bare && <div className={cn("text-mark font-semibold uppercase tracking-wider sm:pt-0.5", skipped ? "text-sol-text-dim/60" : phase.state === "failed" ? "text-sol-red" : phase.state === "waiting" ? "text-sol-yellow" : phase.state === "live" ? "text-sol-cyan" : "text-sol-text-dim")}>
        {phase.label}
        {skipped && <span className="sm:hidden ml-2 normal-case tracking-normal font-normal">{notReached}</span>}
      </div>}
      <div className="min-w-0">
        {skipped && <div className="hidden sm:block text-[12px] text-sol-text-dim/70 pt-0.5">{notReached}</div>}
        <ul className="space-y-1">
          {phase.steps.map((s, i) => <StepRow key={`${s.id}-${i}`} step={s} />)}
        </ul>
        {!skipped && (phase.folded.length > 0 || phase.routine.length > 0) && (
          <>
            {open && phase.routine.length > 0 && <ul className="mt-1 space-y-1 opacity-75" data-phase-routine>{phase.routine.map((s, i) => <StepRow key={`${s.id}-${i}`} step={s} />)}</ul>}
            <button type="button" onClick={() => setOpen((o) => !o)} className="mt-0.5 inline-flex items-center gap-1 text-meta text-sol-text-dim hover:text-sol-text-muted text-left" aria-expanded={open} data-phase-folded={phase.folded.length} data-phase-routine-count={phase.routine.length}>
              <ChevronRight className={cn("w-3 h-3 shrink-0 transition-transform", open && "rotate-90")} />
              {[
                phase.routine.length ? `${phase.routine.length} routine ${phase.routine.length === 1 ? "step" : "steps"}${open ? "" : " passed"}` : "",
                phase.folded.length ? `${phase.folded.length} ${notReached}${open ? `: ${phase.folded.map((f) => f.label).join(", ")}` : ""}` : "",
              ].filter(Boolean).join(" · ")}
            </button>
          </>
        )}
      </div>
    </li>
  );
}

const RESULT_TONE: Record<StepState, string> = { failed: "text-sol-red", waiting: "text-sol-yellow", noted: "text-sol-text-muted", nothing: "text-sol-text-muted", unknown: "text-sol-text", done: "text-sol-text", live: "text-sol-text" };

/** One station's result. The station's name sits in a dim fixed column so
 *  results align; the result links to the session that did it, and a note
 *  says why when the result needs it. */
function StepRow({ step: s }: { step: ReportStep }) {
  const mark = STEP_MARK[s.state];
  const Icon = mark.icon;
  const tone = RESULT_TONE[s.state];
  return (
    <li className="flex items-baseline gap-2 text-[12.5px] min-w-0" data-run-step={s.id} data-step-state={s.state}>
      <Icon className={cn("w-3.5 h-3.5 shrink-0 self-center", mark.cls)} />
      {/* Wide enough for a step's whole plain name; a longer one wraps rather than cuts. */}
      <span className="hidden sm:inline-block w-32 shrink-0 break-words leading-snug text-meta text-sol-text-dim/60" data-step-label>{s.label}</span>
      {s.href ? (
        <Link href={s.href} className={cn("group min-w-0 truncate hover:text-sol-blue hover:underline decoration-sol-blue/40 underline-offset-2", tone)} title={s.hrefTitle} data-step-link>
          {s.result}
          <ArrowUpRight className="inline w-3 h-3 ml-0.5 -mt-0.5 text-sol-text-dim/60 group-hover:text-sol-blue" />
        </Link>
      ) : (
        <span className={cn("min-w-0 truncate", tone)}>{s.result}</span>
      )}
      {s.note && <span className="min-w-0 truncate text-meta text-sol-text-dim" data-step-note>{s.note}</span>}
      {s.visits && <span className="shrink-0 tabular-nums text-meta text-sol-text-dim" title="Times the run entered this step; the result is the last one's" data-step-visits={s.visits}>{s.visits} visits</span>}
      {s.asks && <span className="shrink-0 tabular-nums text-meta text-sol-text-dim" title="Times this step asked again in place after its wait ran out; its time counts from the first ask" data-step-asks={s.asks}>asked {s.asks} times</span>}
      {s.lease && <LeasePlaceText place={s.lease} className="shrink-0 tabular-nums text-meta text-sol-cyan/80" />}
    </li>
  );
}

/** Every run on one cause, newest first. */
export const useCauseRuns = (taskId: string | null | undefined): ReportRun[] => useTaskRuns<ReportRun>(taskId);

/** The runs on a cause, each its own row with its outcome, linked to its
 *  report. `current` marks the run the reader is on; `newest` is the cause's
 *  newest run time when `runs` leaves it out. A run a later run followed reads
 *  muted and says where it stopped and why. */
/** `graphOf`: a run's graph where the caller holds one (a personal Ship's says so, ownRound.ts), else none. */
export function CauseRunList({ runs, task, current, empty, newest, graphOf }: { runs: ReportRun[]; task?: ReportTask | null; current?: string; empty?: ReactNode; newest?: number; graphOf?: (run: ReportRun) => OutcomeOpts["graph"] }) {
  const entries = useMemo(() => causeRunEntries(runs, newest), [runs, newest]);
  if (runs.length === 0) return empty ? <>{empty}</> : null;
  return (
    <ul className="divide-y divide-sol-border/20" data-cause-runs>
      {/* Only the newest run speaks for the cause's state now; an older one says what it came to. */}
      {entries.map((e) => <CauseRunRow key={e.run._id} run={e.run} task={e.run === runs[0] && !newest ? task : null} current={current} muted={e.superseded} graph={graphOf?.(e.run)} />)}
    </ul>
  );
}

function CauseRunRow({ run: r, task, current, muted, graph }: { run: ReportRun; task?: ReportTask | null; current?: string; muted?: boolean; graph?: OutcomeOpts["graph"] }) {
  return (
    <li>
      <Link href={runHref(r._id)} className={cn("group flex items-baseline gap-3 px-1 py-1.5 text-[12.5px] min-w-0 hover:bg-sol-bg-alt/60 rounded", r._id === current && "bg-sol-bg-alt/50")} data-cause-run={r._id} aria-current={r._id === current ? "page" : undefined}>
        <span className="w-12 shrink-0 text-meta text-sol-text-dim tabular-nums">{shortDay(r.created_at)}</span>
        <RunOutcomeText run={r} task={task} muted={muted} brief graph={graph} className="min-w-0 sm:truncate" />
        {r._id === current
          ? <span className="ml-auto shrink-0 text-meta text-sol-text-dim">this run</span>
          : <ArrowUpRight className="ml-auto w-3 h-3 shrink-0 self-center text-sol-text-dim/0 group-hover:text-sol-blue" />}
      </Link>
    </li>
  );
}

const STRIP_DOT: Record<string, string> = { done: "bg-sol-green", noted: "bg-sol-green", failed: "bg-sol-red", live: "bg-sol-cyan", waiting: "bg-sol-yellow", skipped: "bg-sol-border" };

/** A run's shape at a glance: its six phases, each lit by how it went, and a
 *  tail (the watch). The task page heads a cause with it once no run is live. */
export function PhaseStrip({ phases, tail }: { phases: ReportPhase[]; tail?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-meta" data-phase-strip>
      {phases.map((p, i) => (
        <span key={p.key} className="inline-flex items-center gap-1.5" data-strip-phase={p.key} data-strip-state={p.state}>
          {i > 0 && <span className="w-3 h-px bg-sol-border/60" aria-hidden />}
          <span className={cn("w-1.5 h-1.5 rounded-full", STRIP_DOT[p.state] ?? "bg-sol-border")} aria-hidden />
          <span className={p.state === "skipped" ? "text-sol-text-dim/60" : "text-sol-text-muted"}>{p.label}</span>
        </span>
      ))}
      {tail && <span className="inline-flex items-center gap-1.5 text-sol-text-muted"><span className="w-3 h-px bg-sol-border/60" aria-hidden />{tail}</span>}
    </div>
  );
}

/** A titled block of a report. */
export function ReportSection({ title, aside, children, id, className }: { title: string; aside?: ReactNode; children: ReactNode; id?: string; className?: string }) {
  return (
    <section id={id} className={cn("scroll-mt-4", className)} data-report-section={title}>
      <div className="flex items-baseline gap-3 mb-2">
        <h2 className="text-mark font-semibold uppercase tracking-wider text-sol-text-dim">{title}</h2>
        {aside && <span className="ml-auto text-meta text-sol-text-dim">{aside}</span>}
      </div>
      {children}
    </section>
  );
}
