// A priority's goal glyph, web and phone (the phone draws it with WebIcon): a
// flag for a written goal, the same flag dashed while none is written yet, and
// filled while its session evaluates the goal (it is what the priority is
// about now). Its own glyph, so the goal line never reads as one more session.
import { Flag } from "lucide-react";

/** The dashes of "no goal yet": long enough to read as dashed at 14px. */
const NO_GOAL_DASH = "4 3";

export function GoalGlyph({ defined, evaluating, className }: { defined: boolean; evaluating?: boolean; className?: string }) {
  return (
    <Flag
      aria-hidden
      data-goal-glyph={evaluating ? "evaluating" : defined ? "defined" : "none"}
      fill={evaluating ? "currentColor" : "none"}
      strokeDasharray={defined || evaluating ? undefined : NO_GOAL_DASH}
      className={className}
    />
  );
}
