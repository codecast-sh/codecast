// A priority's goal glyph, web and phone (the phone draws it with WebIcon): a
// flag for a written goal, the same flag dashed while none is written yet. Its
// own pair, so the goal line never reads as one more session.
import { Flag } from "lucide-react";

/** The dashes of "no goal yet": long enough to read as dashed at 14px. */
const NO_GOAL_DASH = "4 3";

export function GoalGlyph({ defined, className }: { defined: boolean; className?: string }) {
  return <Flag aria-hidden data-goal-glyph={defined ? "defined" : "none"} strokeDasharray={defined ? undefined : NO_GOAL_DASH} className={className} />;
}
