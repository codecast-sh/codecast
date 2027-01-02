// A priority's goal on the list (design doc pl-1202): one line
// under its title, led by its own glyph (GoalGlyph), a flag, dashed with "No
// goal yet" while none is written; cut with an ellipsis, opening the
// priority's page, which holds the goal whole beside all its work. The line
// says the goal's brief (`goal_brief`, display only) when its session wrote
// one, else the done condition itself. An evaluating priority's line wears the
// flag filled in the rank's cyan (what its session is checking now) and, at its end, when its session next checks
// the goal ("in 40m", "check due"). Its session's progress estimate sits at
// its end too, a short bar and its percent (PriorityProgress ProgressMeter).
// It never draws the session's state: the
// session shows among the work while it needs you (lib/priorityList
// workModel), and its title opens it. On its owner's row, hovering the line
// shows Discuss with orchestrator over its end (an item's hover actions'
// look): it opens the priority's own session, a closed one too (writing in it
// brings it back), with its composer started on the goal (lib/composeLink
// `?compose=`), nothing sent. With none ever started it is Start orchestrator
// instead, which opens a composer and starts nothing; with no goal either, that
// is the whole line.
import Link from "next/link";
import { MessageSquare, SquarePen } from "lucide-react";
import type { PriorityRow } from "@codecast/shared/contracts/priorities";
import { Mark } from "../Mark";
import { GoalGlyph } from "./GoalGlyph";
import { ProgressMeter } from "./PriorityProgress";
import { ICON, ITEM_ACTIONS } from "./hoverActions";
import { useNowWhen } from "../../hooks/useCoarseNow";
import { priorityHref, RANK_INK } from "../../lib/priorities";
import { checkLabel } from "../../lib/priorityList";
import { openOrchestratorStart } from "../../lib/openPrioritySession";
import { useCanStartOrchestrator } from "../../hooks/useCanStartOrchestrator";
import { useT } from "../../hooks/useI18n";
import { cn } from "../../lib/utils";

const LINE = "flex min-h-7 min-w-0 items-start gap-x-2 px-1.5 py-1 text-left text-ui leading-5 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:py-3";
const GLYPH = "size-3.5 text-sol-text-dim";
const ACT = "pointer-events-auto flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-meta text-sol-text-dim transition-colors hover:bg-sol-bg-highlight hover:text-sol-text";

/** Where Discuss with orchestrator goes: the session, its composer started on the goal (or on agreeing one). */
const discussHref = (sessionHref: string, goal: boolean) =>
  `${sessionHref}?compose=${encodeURIComponent(goal ? "About the goal: " : "Let's agree on a goal: ")}`;

/** Its goal line; nothing where there is no goal, no session and none to start. `session` is its own session's href, on its owner's row alone. */
export function PriorityGoalLine({ row, session }: { row: Pick<PriorityRow, "short_id" | "mine" | "session_id" | "session_run" | "done_when" | "goal_brief" | "status" | "check_at" | "progress">; session?: string }) {
  const t = useT();
  const canStart = useCanStartOrchestrator(row);
  const goal = row.goal_brief?.trim() || row.done_when?.trim();
  if (!goal && canStart) {
    return (
      <button type="button" data-act="start-orchestrator" onClick={() => openOrchestratorStart(row)} className={cn(LINE, "-mx-1.5 rounded-control text-sol-text-dim hover:bg-sol-bg-alt/60 hover:text-sol-text")}>
        <span className="flex h-5 w-4 shrink-0 items-center justify-center"><SquarePen className={ICON} aria-hidden /></span>
        {t("Start orchestrator")}
      </button>
    );
  }
  if (!goal && !row.session_run && !session) return null;
  const evaluating = row.status === "evaluating";
  return (
    // The hover shade is the wrapper's, as an item row's (Items ROW), so it holds while the pointer is on Discuss.
    <div data-goal className="group/item relative -mx-1.5 rounded-control hover:bg-sol-bg-alt/60">
      <Link href={priorityHref(row.short_id)} data-goal-line={goal ? "defined" : "none"} data-evaluating={evaluating || undefined} className={cn(LINE, goal ? "text-sol-text-muted" : "text-sol-text-dim")}>
        <span className="flex h-5 w-4 shrink-0 items-center justify-center">
          {evaluating
            ? <Mark id="priority.evaluating"><GoalGlyph defined evaluating className={cn("size-3.5", RANK_INK)} /></Mark>
            : <Mark id={goal ? "priority.goal" : "priority.no_goal"} labeled={!goal}><GoalGlyph defined={!!goal} className={GLYPH} /></Mark>}
        </span>
        {/* The text and the check time on one baseline, as an item's title and age (Items). */}
        <span className="flex min-w-0 flex-1 items-baseline gap-x-2">
          <span data-goal-text title={row.done_when?.trim() || undefined} className="min-w-0 truncate">{goal || "No goal agreed yet"}</span>
          {(row.progress || (evaluating && row.check_at != null)) && (
            <span className="ml-auto flex shrink-0 items-baseline gap-2">
              {row.progress && <ProgressMeter progress={row.progress} />}
              {evaluating && row.check_at != null && <CheckAt at={row.check_at} />}
            </span>
          )}
        </span>
      </Link>
      {(session || canStart) && (
        <span data-goal-actions className={ITEM_ACTIONS}>
          {session ? (
            <Link href={discussHref(session, !!goal)} data-act="discuss" className={ACT}>
              <MessageSquare className={ICON} aria-hidden />
              Discuss with orchestrator
            </Link>
          ) : (
            <button type="button" data-act="start-orchestrator" onClick={() => openOrchestratorStart(row)} className={ACT}>
              <SquarePen className={ICON} aria-hidden />
              {t("Start orchestrator")}
            </button>
          )}
        </span>
      )}
    </div>
  );
}

/** When its session next checks the goal, at the line's right end; its own clock, so only it re-renders as the label moves. */
function CheckAt({ at }: { at: number }) {
  const now = useNowWhen((t) => checkLabel(at, t), 30_000);
  const label = checkLabel(at, now);
  return (
    <span data-check-at title={`Its session checks the goal ${new Date(at).toLocaleString()}`} className={cn("ml-auto shrink-0 whitespace-nowrap text-meta tabular-nums", label === "check due" ? "text-sol-text-muted" : "text-sol-text-dim")}>
      {label}
    </span>
  );
}
