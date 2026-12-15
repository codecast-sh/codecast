// A session-run priority's goal on the list (design doc pl-1202): one line
// under its title, led by its own glyph (GoalGlyph), a flag, dashed with "No
// goal yet" while none is written; cut with an ellipsis, opening the
// priority's page, which holds the goal whole beside all its work; on its
// owner's row with no goal, the page opens with the goal being written
// (PriorityPage GoalSection, `?goal=edit`). It never
// draws the session's state: the session shows among the work while it needs
// you (lib/priorityList workModel), and its title opens it. On its owner's
// row, hovering the line shows Discuss with orchestrator over its end (an
// item's hover actions' look): it opens the priority's own session with its
// composer started on the goal (lib/composeLink `?compose=`), nothing sent.
import Link from "next/link";
import { MessageSquare } from "lucide-react";
import type { PriorityRow } from "@codecast/shared/contracts/priorities";
import { Mark } from "../Mark";
import { GoalGlyph } from "./GoalGlyph";
import { ICON, ITEM_ACTIONS } from "./hoverActions";
import { priorityHref } from "../../lib/priorities";
import { cn } from "../../lib/utils";

const LINE = "flex min-h-7 min-w-0 items-start gap-x-2 px-1.5 py-1 text-left text-ui leading-5 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:py-3";

/** Where Discuss with orchestrator goes: the session, its composer started on the goal (or on agreeing one). */
const discussHref = (sessionHref: string, goal: boolean) =>
  `${sessionHref}?compose=${encodeURIComponent(goal ? "About the goal: " : "Let's agree on a goal: ")}`;

/** Its goal line; nothing for a priority no session runs. `session` is its own session's href, on its owner's row alone. */
export function PriorityGoalLine({ row, session }: { row: Pick<PriorityRow, "short_id" | "session_run" | "done_when" | "mine">; session?: string }) {
  if (!row.session_run) return null;
  const goal = row.done_when?.trim();
  return (
    // The hover shade is the wrapper's, as an item row's (Items ROW), so it holds while the pointer is on Discuss.
    <div data-goal className="group/item relative -mx-1.5 rounded-control hover:bg-sol-bg-alt/60">
      <Link href={!goal && row.mine ? `${priorityHref(row.short_id)}?goal=edit` : priorityHref(row.short_id)} data-goal-line={goal ? "defined" : "none"} className={cn(LINE, goal ? "text-sol-text-muted" : "text-sol-text-dim")}>
        <span className="flex h-5 w-4 shrink-0 items-center justify-center">
          <Mark id={goal ? "priority.goal" : "priority.no_goal"} labeled={!goal}><GoalGlyph defined={!!goal} className="size-3.5 text-sol-text-dim" /></Mark>
        </span>
        <span data-goal-text title={goal} className="min-w-0 truncate">{goal || "No goal agreed yet"}</span>
      </Link>
      {session && (
        <span data-goal-actions className={ITEM_ACTIONS}>
          <Link href={discussHref(session, !!goal)} data-act="discuss" className="pointer-events-auto flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-meta text-sol-text-dim transition-colors hover:bg-sol-bg-highlight hover:text-sol-text">
            <MessageSquare className={ICON} aria-hidden />
            Discuss with orchestrator
          </Link>
        </span>
      )}
    </div>
  );
}
