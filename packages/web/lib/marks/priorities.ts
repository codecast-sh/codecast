import type { MarkDef } from "./types";

// The priorities page's own glyphs (components/priorities): the ten-day
// strip, and a session-run priority's goal (GoalGlyph), written or not, or
// being evaluated.
// Shared meanings keep their shared ids: a session item's state is
// session.*, a task's task.*, a plan entity.plan, a workflow run inbox.flow,
// the page's own glyph entity.priority.
const mark = (id: string, name: string, meaning: string, oneGlyph?: true): MarkDef => ({ id: `priority.${id}`, name, meaning, group: "Priorities", ...(oneGlyph && { oneGlyph }) });

export const priorityMarks: MarkDef[] = [
  mark("ten_days", "Last 10 days", "Messages typed each day; outlined is today", true),
  mark("goal", "Goal", "What done means for a priority its session runs"),
  mark("no_goal", "No goal agreed yet", "Its session has not written what done means"),
  mark("evaluating", "Being evaluated", "Its work is done: its session checks the goal against real use"),
  mark("finished", "Finished", "A session closed after its work was done"),
];
