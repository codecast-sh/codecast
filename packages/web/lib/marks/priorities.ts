import type { MarkDef } from "./types";

// The priorities page's own glyphs (components/priorities): the ten-day
// strip. Shared meanings keep their shared ids: a session item's state is
// session.*, a task's task.*, a plan entity.plan, a workflow run inbox.flow,
// the page's own glyph entity.priority.
const mark = (id: string, name: string, meaning: string, oneGlyph?: true): MarkDef => ({ id: `priority.${id}`, name, meaning, group: "Priorities", ...(oneGlyph && { oneGlyph }) });

export const priorityMarks: MarkDef[] = [
  mark("ten_days", "Last 10 days", "Messages typed each day; outlined is today", true),
];
