"use client";

// A workflow run's nodes as a list of sessions. Every surface that shows a
// run's steps renders this: the context panel on a task, plan or
// conversation, the run page, the routines side panel, the dashboard and the
// inline conversation card. A node that ran as a session is the same row the
// task page draws for a linked session (TaskSessionRow) with a step gutter in
// front, so it opens, drags and reads like a session anywhere else. A node
// with no session (a command, a gate, a step not yet reached) is a plain
// step row in the same gutter.

import Link from "next/link";
import { AlertTriangle, Bot, CheckCircle2, Circle, CornerDownRight, Flag, GitFork, Loader2, Merge, MessageSquare, Terminal, User, XCircle, Zap } from "lucide-react";
import { useCoarseNow } from "../hooks/useCoarseNow";
import { useOpenLinkedSession } from "../hooks/useOpenLinkedSession";
import { formatRunDuration, rowReached, rowsAhead, runNodeGroups, runNodeLine, scriptLine, wfFmtTokens, type RunNodeRow } from "../lib/workflowRun";
import { outputSummary } from "../lib/ship/journeyWords";
import { isCarriedOutcome } from "../lib/ship/stationResult";
import { TaskSessionRow, type TaskLinkedSession } from "./tasks/TaskSessionList";
import { RailProgress } from "./ContextRail";
import { LeasePlaceText } from "./LeasePlaceText";

const TYPE_ICONS: Record<string, React.ComponentType<{ className?: string }>> = {
  agent: Bot,
  prompt: Zap,
  // One model call, one answer (learning-loop.md LL1).
  call: MessageSquare,
  command: Terminal,
  human: User,
  conditional: GitFork,
  parallel_fanout: GitFork,
  parallel_fanin: Merge,
  // The end the run reached (Live, Deploy failed).
  exit: Flag,
};

function StepMark({ row }: { row: RunNodeRow }) {
  const cls = "w-3.5 h-3.5 flex-shrink-0";
  // The way out a segment took (a card answered Revise): where the run went, neither a pass nor a failure.
  if (row.route) return <CornerDownRight className={`${cls} text-sol-text-dim`} aria-label="route taken" />;
  // Failed before a person merged the change outside the run: that merge made it moot.
  if (row.outside) return <Merge className={`${cls} text-sol-text-dim`} aria-label="merged outside the run" />;
  // Ended red and the run carried on past it (Local CI red, the PR opens): never a pass.
  if (row.status === "completed" && isCarriedOutcome(row.outcome)) return <AlertTriangle className={`${cls} text-sol-yellow`} aria-label="red, carried on" />;
  if (row.status === "completed") return <CheckCircle2 className={`${cls} text-sol-green`} aria-label="completed" />;
  if (row.status === "failed") return <XCircle className={`${cls} text-sol-red`} aria-label="failed" />;
  if (row.status === "running" || row.current) return <Loader2 className={`${cls} text-sol-cyan animate-spin`} aria-label="running" />;
  return <Circle className={`${cls} text-sol-text-dim/50`} aria-label="pending" />;
}

function stepTone(row: RunNodeRow): "failed" | "current" | undefined {
  if (row.status === "failed") return "failed";
  if (row.current || row.status === "running") return "current";
  return undefined;
}

// A failed node's reason, when it says more than "failure". A completed node's
// outcome is the edge the run took (`success`, a gate's choice key such as `s`):
// routing, not words; its line under the title says what it did.
function outcomeText(row: RunNodeRow): string | null {
  const o = row.outcome?.trim();
  if (!o || row.status !== "failed" || o === "failure" || /^[a-z_]{1,2}$/i.test(o)) return null;
  return o;
}

function StepMeta({ row, now }: { row: RunNodeRow; now: number }) {
  // A step over in under a second took no time worth a number.
  const instant = !!row.started_at && !!row.completed_at && row.completed_at - row.started_at < 1000;
  const duration = row.started_at && !instant ? formatRunDuration(row.started_at, row.completed_at, now) : null;
  const outcome = outcomeText(row);
  const tokens = wfFmtTokens(row.tokens);
  const visits = (row.visits ?? 0) > 1 ? row.visits : null;
  const asks = (row.asks ?? 0) > 1 ? row.asks : null;
  if (!duration && !outcome && !tokens && !visits && !asks && !row.lease) return null;
  return (
    <>
      {visits && <span className="tabular-nums flex-shrink-0" title="Times the run entered this step; its time is the last one's" data-step-visits={visits}>{visits} visits</span>}
      {asks && <span className="tabular-nums flex-shrink-0" title="Times this step asked again in place after its wait ran out; its time counts from the first ask" data-step-asks={asks}>asked {asks} times</span>}
      {duration && <span className="tabular-nums flex-shrink-0">{duration}</span>}
      {row.lease && <LeasePlaceText place={row.lease} className="tabular-nums flex-shrink-0 text-sol-cyan/80" />}
      {tokens && <span className="tabular-nums flex-shrink-0">{tokens} tok</span>}
      {outcome && <span className={`truncate ${row.status === "failed" ? "text-sol-red/80" : ""}`}>{outcome}</span>}
    </>
  );
}

function NodeLabelChip({ label }: { label: string }) {
  return (
    <span className="flex-shrink-0 max-w-[10rem] truncate text-meta font-mono px-1 py-px rounded bg-sol-bg-alt text-sol-text-muted border border-sol-border/40">
      {label}
    </span>
  );
}

function SessionNodeRow({ row, now, onOpen }: { row: RunNodeRow; now: number; onOpen: (conv: TaskLinkedSession) => void }) {
  const s = row.session!;
  const snapshot: TaskLinkedSession = {
    _id: s._id,
    session_id: s.session_id,
    title: s.title,
    project_path: s.project_path,
    message_count: s.message_count,
    is_active: s.is_active,
    started_at: s.started_at,
    updated_at: s.updated_at,
    agent_type: s.agent_type,
  };
  const titled = !!(s.title && s.title.trim() && s.title.trim() !== row.label);
  return (
    <TaskSessionRow
      snapshot={titled ? snapshot : { ...snapshot, title: row.label }}
      now={now}
      onOpen={onOpen}
      tone={stepTone(row)}
      leading={<span className="mt-0.5 flex-shrink-0" data-step-status={row.status}><StepMark row={row} /></span>}
      badge={titled ? <NodeLabelChip label={row.label} /> : undefined}
      fallbackLine={scriptLine(runNodeLine(row))}
      meta={<StepMeta row={row} now={now} />}
    />
  );
}

function StepRow({ row, now }: { row: RunNodeRow; now: number }) {
  const TypeIcon = TYPE_ICONS[row.type] ?? Bot;
  const tone = stepTone(row);
  const href = row.session_id ? `/conversation/${row.session_id}` : null;
  // A command's long output (a cut log) reads as how it ended and why, as the run's stage detail says it; the whole of
  // it opens below (never inside a link: a row that opens a session keeps its one line).
  const raw = row.type === "command" && !href && !row.outside ? (row.status === "running" ? row.activity || row.result_preview : row.result_preview || row.activity) : null;
  // A script's JSON result keeps its own reading (scriptLine); a short plain line reads as it is.
  const cut = raw && !raw.trimStart().startsWith("{") ? outputSummary(raw) : null;
  const out = cut?.full ? cut : null;
  const line = out ? out.head : scriptLine(runNodeLine(row));
  const body = (
    <>
      <span className="mt-0.5 flex-shrink-0" data-step-status={row.route ? "route" : row.outside ? "outside" : row.status}><StepMark row={row} /></span>
      <TypeIcon className="w-3.5 h-3.5 mt-0.5 flex-shrink-0 text-sol-text-dim/70" />
      <div className="min-w-0 flex-1">
        <div className={`truncate text-xs leading-tight ${
          row.status === "failed" ? "text-sol-red" : row.status === "pending" && !row.current ? "text-sol-text-dim" : "text-sol-text"
        } ${row.current ? "font-medium" : ""}`}>
          {row.label}
        </div>
        {line && <p className={`mt-0.5 text-meta text-sol-text-muted leading-snug ${out ? "whitespace-pre-line break-words" : "truncate"}`}>{line}</p>}
        {out?.full ? (
          <details className="mt-0.5" data-step-full-output>
            <summary className="cursor-pointer text-meta text-sol-text-dim hover:text-sol-text-muted">Full output</summary>
            <pre className="mt-1 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded bg-sol-bg-alt p-2 text-meta text-sol-text-muted">{out.full}</pre>
          </details>
        ) : null}
        <div className="mt-0.5 flex items-center gap-1.5 text-meta text-sol-text-dim/70 min-w-0 empty:hidden">
          <StepMeta row={row} now={now} />
        </div>
      </div>
    </>
  );
  const cls = `flex items-start gap-2 px-2 py-1.5 rounded-md border-l-2 ${
    tone === "failed" ? "border-l-sol-red/40 bg-sol-red/[0.03]"
      : tone === "current" ? "border-l-sol-cyan/50 bg-sol-cyan/[0.04]"
        : "border-l-transparent"
  }`;
  return (
    <div data-step={row.id}>
      {href ? (
        <Link href={href} className={`${cls} transition-colors hover:bg-sol-bg-alt/70`} onClick={(e) => e.stopPropagation()}>
          {body}
        </Link>
      ) : (
        <div className={cls}>{body}</div>
      )}
    </div>
  );
}

/** `reachedOnly`: what is ahead is drawn elsewhere on the page (a change run's track). `page` heads each phase the way a page heads a section (its title, what
 *  it was for, and how far it got); the default is the compact panel header. */
export function WorkflowRunNodes({ run, workflow, className, headings = "panel", reachedOnly = false }: { run: any; workflow?: any | null; className?: string; headings?: "panel" | "page"; reachedOnly?: boolean }) {
  const now = useCoarseNow(30_000);
  const openLinkedSession = useOpenLinkedSession();
  // An ended run's stations it never reached are side routes it did not take, and none can run now: left out.
  const ended = run?.status === "completed" || run?.status === "failed";
  const past = ended || reachedOnly;
  const groups = runNodeGroups(run, workflow).map((g) => ({ ...g, rows: past ? g.rows.filter(rowReached) : rowsAhead(g.rows, workflow) })).filter((g) => !past || g.rows.length > 0);
  if (groups.every((g) => g.rows.length === 0)) {
    return <div className="px-2 py-2 text-xs text-sol-text-dim">No steps</div>;
  }
  return (
    <div className={className ?? "space-y-2"} data-run-nodes={run?._id ?? ""}>
      {groups.map((g, i) => (
        <section key={g.title ?? `group-${i}`} className="space-y-0.5" data-run-phase={g.title ?? ""}>
          {g.title && (headings === "page" ? (
            <div className="flex items-baseline gap-3 px-2 pb-1.5">
              <h2 className="text-mark font-semibold uppercase tracking-wider text-sol-text-dim flex-shrink-0">{g.title}</h2>
              {g.detail && <span className="min-w-0 truncate text-meta text-sol-text-dim/80" title={g.detail}>{g.detail}</span>}
              <span className="ml-auto flex items-center gap-1.5 self-center text-meta">
                <RailProgress done={g.rows.filter((r) => r.status === "completed").length} total={g.rows.length} bar={g.rows.some((r) => r.status === "failed") ? "bg-sol-red" : "bg-sol-violet"} />
              </span>
            </div>
          ) : (
            <div className="flex items-center gap-1.5 px-2 pt-1" title={g.detail}>
              <span className="text-mark uppercase tracking-wider text-sol-cyan/70 font-semibold">{g.title}</span>
              <span className="text-meta text-sol-text-dim/60 tabular-nums">{g.rows.length}</span>
            </div>
          ))}
          {g.rows.map((row) =>
            row.session
              ? <SessionNodeRow key={row.id} row={row} now={now} onOpen={openLinkedSession} />
              : <StepRow key={row.id} row={row} now={now} />,
          )}
        </section>
      ))}
    </div>
  );
}
