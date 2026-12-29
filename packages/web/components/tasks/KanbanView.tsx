"use client";
import { useState, useCallback, useMemo, type ReactNode } from "react";
import { Plus, EyeOff } from "lucide-react";
import type { TeamTaskStatus } from "@codecast/shared/tasks";
import type { TaskItem } from "../../store/inboxStore";
import { dragCarriesPane } from "../../lib/stage";
import { statusVisual } from "../../lib/taskStatuses";
import { taskStatusMarkId } from "../../lib/marks/work";
import { Mark } from "../Mark";
import { KanbanCard } from "./TaskRow";

const COLUMN_DRAG_TYPE = "application/x-codecast-kanban-column";
// A column mounts this many cards, then a "Show more" footer: every card holds
// several store subscriptions, and Done or Backlog can hold thousands.
const KANBAN_COLUMN_PAGE = 50;
// With lanes a column is drawn once per lane, so its lanes share that page.
const KANBAN_LANE_PAGE_MIN = 10;

/** One swimlane of a board grouped by a read-only axis (the tracker): a row of
 *  the same columns holding only its own cards. */
export type KanbanLane = { key: string; label: string; icon?: ReactNode; canAdd?: boolean };

export function KanbanView({
  statuses,
  onFilterLabel,
  grouped,
  keyFor,
  hiddenStatuses,
  onToggleHidden,
  onCardClick,
  onContextMenu,
  onAddTask,
  onStatusChange,
  onReorder,
  parentChipFor,
  lanes,
  laneOf,
  trackerIcon,
  canAdd = true,
}: {
  /** The workspace's status vocabulary — one column per status, board-ordered. */
  statuses: TeamTaskStatus[];
  onFilterLabel: (label: string) => void;
  grouped: Record<string, TaskItem[]>;
  /** A task's current column key (resolved status id). */
  keyFor: (t: TaskItem) => string;
  hiddenStatuses: Set<string>;
  onToggleHidden: (status: string) => void;
  onCardClick: (task: TaskItem) => void;
  onContextMenu: (e: React.MouseEvent, task: TaskItem) => void;
  onAddTask: (status: string) => void;
  onStatusChange: (task: TaskItem, newStatusKey: string) => void;
  /** Persist a new column order (all status ids, board order). */
  onReorder: (order: string[]) => void;
  parentChipFor?: (task: TaskItem) => { short_id: string; title: string } | null;
  /** The board is grouped by a read-only axis (the tracker): one lane per
   *  value, each its own row of the same columns. A card moves between the
   *  columns of its own lane; a drop on another lane's column changes nothing
   *  (the same refusal a list gives a grouping it cannot edit). */
  lanes?: KanbanLane[];
  laneOf?: (task: TaskItem) => string;
  /** As on KanbanCard: the cards name their tracker (mixed) or not (one). */
  trackerIcon?: boolean;
  /** Off when a new task would not show on this board. */
  canAdd?: boolean;
}) {
  const visibleStatuses = statuses.filter((s) => !hiddenStatuses.has(s.id));
  const hiddenWithTasks = statuses.filter((s) => hiddenStatuses.has(s.id));
  const [dragging, setDragging] = useState<string | null>(null);
  const [draggingLane, setDraggingLane] = useState<string | null>(null);
  const [draggingCol, setDraggingCol] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState<string | null>(null);
  const page = lanes?.length ? Math.max(KANBAN_LANE_PAGE_MIN, Math.floor(KANBAN_COLUMN_PAGE / lanes.length)) : KANBAN_COLUMN_PAGE;
  // How many cards each column shows (one page until "Show more").
  const [columnLimits, setColumnLimits] = useState<Record<string, number>>({});

  const onDragStart = useCallback((e: React.DragEvent, shortId: string, lane: string | null) => {
    e.dataTransfer.setData("text/plain", shortId);
    e.dataTransfer.effectAllowed = "move";
    setDragging(shortId);
    setDraggingLane(lane);
  }, []);

  const onDragEnd = useCallback(() => {
    setDragging(null);
    setDraggingLane(null);
    setDragOver(null);
  }, []);

  // Column drags ride a custom type so a drop can tell them apart from card
  // drags (text/plain). Types are readable during dragover, data only on drop.
  const onColDragStart = useCallback((e: React.DragEvent, status: string) => {
    e.dataTransfer.setData(COLUMN_DRAG_TYPE, status);
    e.dataTransfer.effectAllowed = "move";
    setDraggingCol(status);
  }, []);

  const onColDragEnd = useCallback(() => {
    setDraggingCol(null);
    setDragOver(null);
  }, []);

  const onDrop = useCallback((e: React.DragEvent, targetStatus: string, lane: string | null) => {
    e.preventDefault();
    setDragOver(null);
    const colId = e.dataTransfer.getData(COLUMN_DRAG_TYPE);
    if (colId) {
      setDraggingCol(null);
      if (colId === targetStatus) return;
      // Dropping on a column takes its place: moving right lands after it,
      // moving left lands before it. Hidden columns keep their slots.
      const ids = statuses.map((s) => s.id);
      const from = ids.indexOf(colId);
      const to = ids.indexOf(targetStatus);
      if (from < 0 || to < 0) return;
      ids.splice(from, 1);
      // After the removal, index `to` is after the target when moving right
      // and before it when moving left, so the dragged column takes its place.
      ids.splice(to, 0, colId);
      onReorder(ids);
      return;
    }
    const shortId = e.dataTransfer.getData("text/plain");
    if (!shortId) return;
    const allTasks = Object.values(grouped).flat();
    const task = allTasks.find(t => t.short_id === shortId);
    // A card dropped on another lane's column stays where it is.
    if (!task || keyFor(task) === targetStatus || (lane !== null && laneOf?.(task) !== lane)) {
      setDragging(null);
      setDraggingLane(null);
      return;
    }
    onStatusChange(task, targetStatus);
    setDragging(null);
    setDraggingLane(null);
  }, [grouped, keyFor, laneOf, onStatusChange, onReorder, statuses]);

  const handleDragOver = useCallback((e: React.DragEvent, cell: string, lane: string | null) => {
    // Another lane's column is no drop target for the card in hand: no ring,
    // and the pointer says so. (Column drags carry no card, so they pass.)
    if (lane !== null && dragging && draggingLane !== lane) return;
    // A pane/session drag crossing the board belongs to the stage's split
    // layer — lighting the column ring for it promises a drop this column
    // can't perform.
    if (dragCarriesPane(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    setDragOver(cell);
  }, [dragging, draggingLane]);

  const onDragLeave = useCallback(() => {
    setDragOver(null);
  }, []);

  const renderColumns = (lane: string | null, byStatus: Record<string, TaskItem[]>, addHere: boolean) => (
    <>
      {visibleStatuses.map((col) => {
          const status = col.id;
          const cfg = statusVisual(col, statuses);
          const Icon = cfg.icon;
          const cell = lane === null ? status : `${lane}\u0001${status}`;
          const tasks = byStatus[status] || [];
          const limit = columnLimits[cell] ?? page;
          const shown = tasks.length > limit ? tasks.slice(0, limit) : tasks;
          return (
            <div
              key={status}
              onDrop={e => onDrop(e, status, lane)}
              onDragOver={e => handleDragOver(e, cell, lane)}
              onDragLeave={onDragLeave}
              className={`flex flex-col w-[272px] flex-shrink-0 min-h-0 rounded-lg transition-colors ${
                dragOver === cell ? "bg-sol-bg-alt/50 ring-1 ring-sol-yellow/30" : ""
              } ${draggingCol === status ? "opacity-40" : ""}`}
            >
              <div
                draggable
                onDragStart={(e) => onColDragStart(e, status)}
                onDragEnd={onColDragEnd}
                className="flex items-center gap-2 px-1 py-2 mb-2 cursor-grab select-none"
              >
                <Mark id={taskStatusMarkId(col.category)} labeled><Icon className={`w-3.5 h-3.5 flex-shrink-0 ${cfg.color}`} /></Mark>
                <span className="text-sm font-medium text-sol-text">{cfg.label}</span>
                <span className="text-meta text-sol-text-dim tabular-nums">{tasks.length}</span>
                <div className="ml-auto flex items-center">
                  <button
                    onClick={() => onToggleHidden(status)}
                    title="Hide column"
                    aria-label={`Hide ${cfg.label} column`}
                    className="w-6 h-6 flex items-center justify-center rounded hover:bg-sol-bg-alt text-sol-text-dim hover:text-sol-text transition-colors"
                  >
                    <EyeOff className="w-3 h-3" />
                  </button>
                  {addHere && <button
                    onClick={() => onAddTask(status)}
                    title="Add task"
                    aria-label="Add task"
                    className="w-6 h-6 flex items-center justify-center rounded hover:bg-sol-bg-alt text-sol-text-dim hover:text-sol-text transition-colors"
                  >
                    <Plus className="w-3.5 h-3.5" />
                  </button>}
                </div>
              </div>
              <div className={`flex-1 overflow-y-auto space-y-2 pr-1 ${lane === null ? "" : "max-h-[26rem]"}`}>
                {shown.map((task) => (
                  <KanbanCard
                    key={task._id}
                    task={task}
                    onFilterLabel={onFilterLabel}
                    isDragging={dragging === task.short_id}
                    onClick={() => onCardClick(task)}
                    onContextMenu={(e) => onContextMenu(e, task)}
                    onDragStart={(e) => onDragStart(e, task.short_id, lane)}
                    trackerIcon={trackerIcon}
                    onDragEnd={onDragEnd}
                    parentChip={parentChipFor?.(task)}
                  />
                ))}
                {tasks.length > shown.length && (
                  <button
                    onClick={() => setColumnLimits((m) => ({ ...m, [cell]: limit + page }))}
                    className="w-full py-2 text-meta text-sol-text-dim hover:text-sol-text rounded hover:bg-sol-bg-alt transition-colors"
                  >
                    Show {Math.min(page, tasks.length - shown.length)} more · {tasks.length - shown.length} hidden
                  </button>
                )}
                {tasks.length === 0 && (
                  <div className="text-meta text-sol-text-dim text-center py-6">No tasks</div>
                )}
              </div>
            </div>
          );
        })}
    </>
  );

  // One lane per value of the read-only axis, in the order given; a lane with
  // no card yet still draws, so its column heads are where a card would land.
  // No lane at all (nothing matches) is the plain board: its empty columns and Add task.
  const laneBoard = useMemo(() => {
    if (!lanes || !laneOf) return null;
    const out = new Map<string, Record<string, TaskItem[]>>(lanes.map((l) => [l.key, {}]));
    for (const [status, list] of Object.entries(grouped)) {
      for (const task of list) {
        const byStatus = out.get(laneOf(task));
        if (byStatus) (byStatus[status] ??= []).push(task);
      }
    }
    return out;
  }, [lanes, laneOf, grouped]);

  return (
    <div className="flex-1 flex overflow-hidden">
      {lanes?.length && laneBoard ? (
        <div className="flex-1 overflow-auto px-4 py-4 pb-6 space-y-6">
          {lanes.map((lane) => {
            const byStatus = laneBoard.get(lane.key) ?? {};
            const count = Object.values(byStatus).reduce((n, l) => n + l.length, 0);
            return (
              <section key={lane.key} aria-label={lane.label} className="w-max min-w-full">
                <div className="flex items-center gap-2 px-1 pb-2 mb-1 border-b border-sol-border/30 sticky left-0">
                  {lane.icon}
                  <span className="text-sm font-medium text-sol-text">{lane.label}</span>
                  <span className="text-meta text-sol-text-dim tabular-nums">{count}</span>
                </div>
                <div className="flex gap-3">{renderColumns(lane.key, byStatus, lane.canAdd !== false)}</div>
              </section>
            );
          })}
        </div>
      ) : (
        <div className="flex-1 flex gap-3 overflow-x-auto px-4 py-4 pb-6">
          {renderColumns(null, grouped, canAdd)}
        </div>
      )}

      {hiddenWithTasks.length > 0 && (
        <div className="w-44 border-l border-sol-border/20 px-3 py-4 flex-shrink-0 flex flex-col gap-1">
          <p className="text-mark text-sol-text-dim uppercase tracking-widest mb-2 font-medium">Hidden columns</p>
          {hiddenWithTasks.map((col) => {
            const cfg = statusVisual(col, statuses);
            const Icon = cfg.icon;
            return (
              <button
                key={col.id}
                onClick={() => onToggleHidden(col.id)}
                className="w-full flex items-center gap-2 px-2 py-1.5 rounded-lg hover:bg-sol-bg-alt text-sol-text-muted text-xs transition-colors text-left"
              >
                <Mark id={taskStatusMarkId(col.category)} labeled><Icon className={`w-3 h-3 flex-shrink-0 ${cfg.color}`} /></Mark>
                <span className="flex-1 truncate">{cfg.label}</span>
                <span className="text-meta text-sol-text-dim tabular-nums">{grouped[col.id]?.length || 0}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

