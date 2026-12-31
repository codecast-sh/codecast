// A stage's state as a glyph (docs/architecture/changes.md CH2): what a track draws in each stage, so color is never the
// only thing that says it. `idle` has none.
import { Ban, Check, CircleDot, CircleHelp, Clock, CornerDownLeft, Minus, UserRound, X, type LucideIcon } from "lucide-react";
import type { StageState } from "@codecast/shared/changeLifecycle";

export const STAGE_GLYPH: Record<StageState, LucideIcon | null> = {
  done: Check,
  active: CircleDot,
  waiting: Clock,
  you: UserRound,
  back: CornerDownLeft,
  failed: X,
  skipped: Minus,
  stopped: Ban,
  unknown: CircleHelp,
  idle: null,
};
