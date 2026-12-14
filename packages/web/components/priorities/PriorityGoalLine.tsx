// A session-run priority's goal on the list (design doc pl-1202): one line
// under its title, led by its own glyph (GoalGlyph), a flag, dashed with "No
// goal yet" while none is written; cut with an ellipsis, opening the
// priority's page, which holds the goal whole beside all its work. It never
// draws the session's state: the session shows among the work while it needs
// you (lib/priorityList workModel), its title opens it, and otherwise its
// pinned state reads on a line of its own below (SessionPin OwnSessionPin).
import Link from "next/link";
import type { PriorityRow } from "@codecast/shared/contracts/priorities";
import { Mark } from "../Mark";
import { GoalGlyph } from "./GoalGlyph";
import { priorityHref } from "../../lib/priorities";
import { cn } from "../../lib/utils";

const LINE = "-mx-1.5 flex min-h-7 min-w-0 items-start gap-x-2 rounded-control px-1.5 py-1 text-left text-ui leading-5 hover:bg-sol-bg-alt/60 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:py-3";

/** Its goal line; nothing for a priority no session runs. */
export function PriorityGoalLine({ row }: { row: Pick<PriorityRow, "short_id" | "session_run" | "done_when"> }) {
  if (!row.session_run) return null;
  const goal = row.done_when?.trim();
  return (
    <Link href={priorityHref(row.short_id)} data-goal-line={goal ? "defined" : "none"} className={cn(LINE, goal ? "text-sol-text-muted" : "text-sol-text-dim")}>
      <span className="flex h-5 w-4 shrink-0 items-center justify-center">
        <Mark id={goal ? "priority.goal" : "priority.no_goal"} labeled={!goal}><GoalGlyph defined={!!goal} className="size-3.5 text-sol-text-dim" /></Mark>
      </span>
      <span data-goal-text title={goal} className="min-w-0 truncate">{goal || "No goal agreed yet"}</span>
    </Link>
  );
}
