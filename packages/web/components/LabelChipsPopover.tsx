"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronRight, Tag, X } from "lucide-react";
import {
  useInboxStore,
  sortLabels,
  type BucketFilterTerm,
  type BucketItem,
  type ProjectFilterTerm,
} from "../store/inboxStore";
import { clickBucketChip } from "../store/chipFilterClicks";
import { ProjectAxisPopoverSections } from "./ProjectAxisPopoverSections";
import type { FolderActivity } from "../lib/railFolderFilter";
import { getLabelColor } from "../lib/labelColors";
import { OWNS_MODIFIER_CLICK } from "../lib/openIntent";
import { useWatchEffect } from "../hooks/useWatchEffect";

const REORDER_GAP = 14;
const POPOVER_WIDTH = 256; // w-64
const GUTTER = 8;
const MIN_POPOVER_HEIGHT = 160;

/**
 * The "+N" overflow popover for LabelChipsRow: lists Workspaces, Projects,
 * Folders, Machines, Priorities, and Labels (with drag-to-reorder, session-card
 * drop targets, empty-label fold, and inline "+ new label…" input). Rendered
 * through a portal with fixed positioning so sibling panel stacking contexts
 * never paint over it.
 */
export function LabelChipsPopover({
  open,
  onClose,
  emptyOpen,
  onEmptyOpenChange,
  pillRef,
  anchorRef,
  sections,
  projectActivity,
  chipLabel,
  projectFilters,
  projectPathByName,
  visibleBuckets,
  rowBucketIds,
  zeroHiddenCount,
  bucketCounts,
  labelFilters,
  draggingLabelId,
  setDraggingLabelId,
  dragOverBucketId,
  setDragOverBucketId,
  applyReorder,
  clearDragState,
  dropSessionOnLabel,
  deleteLabel,
  newLabelName,
  setNewLabelName,
  commitNewLabel,
  onLabelContextMenu,
  onProjectContextMenu,
}: {
  open: boolean;
  onClose: () => void;
  emptyOpen: boolean;
  onEmptyOpenChange: (open: boolean) => void;
  pillRef: React.RefObject<HTMLButtonElement | null>;
  anchorRef: React.RefObject<HTMLDivElement | null>;
  sections: Array<[string, Array<[string, number]>]>;
  projectActivity?: Record<string, FolderActivity>;
  chipLabel: (name: string) => string;
  projectFilters: readonly ProjectFilterTerm[];
  projectPathByName: Record<string, string>;
  visibleBuckets: readonly BucketItem[];
  rowBucketIds: ReadonlySet<string>;
  zeroHiddenCount: number;
  bucketCounts: Record<string, number>;
  labelFilters: readonly BucketFilterTerm[];
  draggingLabelId: string | null;
  setDraggingLabelId: (id: string | null) => void;
  dragOverBucketId: string | null;
  setDragOverBucketId: React.Dispatch<React.SetStateAction<string | null>>;
  applyReorder: (draggedId: string, insertion: number) => void;
  clearDragState: () => void;
  dropSessionOnLabel: (draggedId: string, bucketId: string | null) => void;
  deleteLabel: (bucket: BucketItem) => (e: React.MouseEvent) => void;
  newLabelName: string;
  setNewLabelName: (name: string) => void;
  commitNewLabel: () => void;
  onLabelContextMenu: (e: React.MouseEvent, bucket: BucketItem) => void;
  onProjectContextMenu: (e: React.MouseEvent, name: string) => void;
}) {
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const popRowEls = useRef<Map<string, HTMLElement>>(new Map());
  const [popHint, setPopHint] = useState<{ index: number; y: number } | null>(null);
  const [popoverPos, setPopoverPos] = useState<{ top?: number; bottom?: number; left: number; maxHeight: number } | null>(null);

  useWatchEffect(() => {
    if (!open) {
      onEmptyOpenChange(false);
      setPopHint(null);
    }
  }, [open, onEmptyOpenChange]);

  useLayoutEffect(() => {
    if (!open) { setPopoverPos(null); return; }
    const place = () => {
      const rect = (pillRef.current ?? anchorRef.current)?.getBoundingClientRect();
      if (!rect || (!rect.width && !rect.height)) return;
      const below = window.innerHeight - rect.bottom - GUTTER * 2;
      const above = rect.top - GUTTER * 2;
      const flip = below < MIN_POPOVER_HEIGHT && above > below;
      const room = Math.max(MIN_POPOVER_HEIGHT, flip ? above : below);
      setPopoverPos({
        ...(flip
          ? { bottom: Math.max(GUTTER, window.innerHeight - rect.top + 6) }
          : { top: Math.min(rect.bottom + 6, Math.max(GUTTER, window.innerHeight - MIN_POPOVER_HEIGHT - GUTTER)) }),
        left: Math.min(
          Math.max(GUTTER, rect.right - POPOVER_WIDTH),
          Math.max(GUTTER, window.innerWidth - POPOVER_WIDTH - GUTTER),
        ),
        maxHeight: Math.min(room, window.innerHeight * 0.6),
      });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open, pillRef, anchorRef]);

  useWatchEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      // The pill is the popover's own toggle, and its mousedown lands before
      // its click: closing here would let that click reopen what the user just
      // dismissed, so the pill could never close the popover at all.
      if (pillRef.current?.contains(e.target as Node)) return;
      if (!popoverRef.current?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); onClose(); }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open, onClose, pillRef]);

  const popDragOver = useCallback((e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes("codecast/label-id")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const labels = sortLabels(useInboxStore.getState().buckets);
    let index = labels.length;
    for (let i = 0; i < labels.length; i++) {
      const el = popRowEls.current.get(labels[i]._id);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (e.clientY < rect.top + rect.height / 2) { index = i; break; }
    }
    let y: number;
    if (index < labels.length) {
      const el = popRowEls.current.get(labels[index]._id);
      y = el ? el.offsetTop + REORDER_GAP / 2 - 4 : 0;
    } else {
      let last: HTMLElement | undefined;
      for (let i = labels.length - 1; i >= 0 && !last; i--) last = popRowEls.current.get(labels[i]._id);
      y = last ? last.offsetTop + last.offsetHeight + 3 : 0;
    }
    setPopHint((cur) => (cur?.index === index && cur.y === y ? cur : { index, y }));
  }, []);

  const popDrop = useCallback((e: React.DragEvent) => {
    const labelId = e.dataTransfer.getData("codecast/label-id");
    if (labelId && popHint) {
      e.preventDefault();
      applyReorder(labelId, popHint.index);
    }
    setPopHint(null);
    clearDragState();
  }, [popHint, applyReorder, clearDragState]);

  const popRowShift = (labelIndex: number): React.CSSProperties => ({
    transform: popHint && labelIndex >= popHint.index ? `translateY(${REORDER_GAP}px)` : undefined,
    transition: "transform 150ms ease",
  });

  if (!open || !popoverPos) return null;

  const hasAxisRows = sections.some(([, rows]) => rows.length > 0);

  return createPortal(
    <div
      ref={popoverRef}
      {...OWNS_MODIFIER_CLICK}
      style={{ top: popoverPos.top, bottom: popoverPos.bottom, left: popoverPos.left, maxHeight: popoverPos.maxHeight }}
      className="fixed z-[9999] w-64 overflow-y-auto rounded-lg border border-sol-border/70 bg-sol-bg shadow-2xl shadow-black/30 py-1 modern:rounded-card modern:border-sol-border modern:bg-sol-card modern:shadow-popover"
    >
      <ProjectAxisPopoverSections
        sections={sections}
        folderActivity={projectActivity}
        chipLabel={chipLabel}
        projectFilters={projectFilters}
        projectPathByName={projectPathByName}
        onPick={(shift) => { if (!shift) onClose(); }}
        onContextMenu={(e, name) => {
          onProjectContextMenu(e, name);
          onClose();
        }}
      />
      <div className={`px-3 pb-1 text-mark font-semibold uppercase tracking-widest text-sol-text-dim/70 flex items-center gap-1.5 modern:text-meta modern:font-medium modern:normal-case modern:tracking-normal modern:text-sol-text-dim ${hasAxisRows ? "mt-0.5 border-t border-sol-border/40 pt-2" : "pt-1.5"}`}>
        <Tag className="w-2.5 h-2.5" /> Labels
      </div>
      {visibleBuckets.length === 0 && (
        <div className="px-3 py-1.5 text-meta text-sol-text-dim">No labels yet</div>
      )}
      <div
        className="relative"
        onDragOver={popDragOver}
        onDragLeave={(e) => {
          if ((e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) return;
          setPopHint(null);
        }}
        onDrop={popDrop}
      >
        {visibleBuckets.map((bucket, i) => {
          if (!emptyOpen && !rowBucketIds.has(bucket._id)) return null;
          const bc = getLabelColor(bucket.name);
          const term = labelFilters.find((t) => t.id === bucket._id);
          const active = !!term;
          const excluded = !!term?.exclude;
          return (
            <div
              key={bucket._id}
              ref={(el) => {
                if (el) popRowEls.current.set(bucket._id, el);
                else popRowEls.current.delete(bucket._id);
              }}
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData("codecast/label-id", bucket._id);
                e.dataTransfer.effectAllowed = "move";
                setDraggingLabelId(bucket._id);
              }}
              onDragEnd={() => { setPopHint(null); clearDragState(); }}
              onClick={(e) => {
                clickBucketChip(bucket._id, e.altKey, e.shiftKey);
                if (!e.shiftKey) onClose();
              }}
              onContextMenu={(e) => {
                onLabelContextMenu(e, bucket);
                onClose();
              }}
              onDragOver={(e) => {
                if (e.dataTransfer.types.includes("codecast/session-id")) {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  setDragOverBucketId(bucket._id);
                }
              }}
              onDragLeave={() => setDragOverBucketId((cur) => (cur === bucket._id ? null : cur))}
              onDrop={(e) => {
                const sessionId = e.dataTransfer.getData("codecast/session-id");
                if (sessionId) {
                  e.preventDefault();
                  e.stopPropagation();
                  setDragOverBucketId(null);
                  onClose();
                  dropSessionOnLabel(sessionId, bucket._id);
                }
              }}
              style={popRowShift(i)}
              className={`group flex items-center gap-2 px-3 py-1.5 text-xs cursor-pointer modern:mx-1 modern:min-h-control-sm modern:rounded-control modern:px-2 modern:py-1 modern:text-ui ${
                draggingLabelId === bucket._id ? "opacity-30" : ""
              } ${
                dragOverBucketId === bucket._id
                  ? "ring-1 ring-inset ring-sol-cyan bg-sol-cyan/10 text-sol-text"
                  : active ? "bg-sol-cyan/10 text-sol-text" : "text-sol-text-muted hover:bg-sol-bg-alt/60"
              }`}
              title={excluded ? "Hidden — click to clear" : active ? "Filtering — click to clear" : "Click to filter — right-click to hide, drag to reorder"}
            >
              <span className="text-sol-text-dim/40 cursor-grab select-none leading-none">⠿</span>
              <span className={`w-2 flex-shrink-0 ${excluded ? `h-[2px] rounded-full ${bc.dot}` : `h-2 rounded-[2px] ${bc.dot}`}`} />
              <span className={`flex-1 truncate ${active ? "font-medium" : ""} ${excluded ? "opacity-75" : ""}`}>{bucket.name}</span>
              <span className="text-meta tabular-nums text-sol-text-dim/70">{bucketCounts[bucket._id] || 0}</span>
              <span className="w-3 inline-flex items-center justify-center">
                <span
                  role="button"
                  aria-label={`Delete label ${bucket.name}`}
                  onClick={deleteLabel(bucket)}
                  title={`Delete label "${bucket.name}"`}
                  className="hidden group-hover:inline-flex items-center text-sol-text-dim hover:text-sol-red"
                >
                  <X className="w-3 h-3" />
                </span>
              </span>
            </div>
          );
        })}
        {popHint && (
          <div
            className="absolute left-2 right-2 h-[2px] rounded-full bg-sol-cyan pointer-events-none"
            style={{ top: popHint.y }}
          />
        )}
      </div>
      {zeroHiddenCount > 0 && (
        <button
          onClick={() => onEmptyOpenChange(!emptyOpen)}
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes("codecast/session-id")) {
              e.preventDefault();
              onEmptyOpenChange(true);
            }
          }}
          className="w-full flex items-center gap-2 px-3 py-1.5 text-meta text-sol-text-dim/70 hover:text-sol-text hover:bg-sol-bg-alt/60"
          title={emptyOpen ? "Tuck empty labels away" : "Show labels with no sessions"}
        >
          <ChevronRight className={`w-3 h-3 transition-transform ${emptyOpen ? "rotate-90" : ""}`} />
          <span className="tabular-nums">{zeroHiddenCount} empty</span>
        </button>
      )}
      <div className="px-3 py-1.5">
        <input
          value={newLabelName}
          onChange={(e) => setNewLabelName(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter") commitNewLabel();
          }}
          placeholder="+ new label…"
          className="w-full px-2 py-1 rounded-md text-meta bg-sol-bg-alt/50 border border-sol-border/40 text-sol-text placeholder:text-sol-text-dim/60 outline-none focus:border-sol-cyan/50 modern:h-control-sm modern:rounded-control modern:border-sol-border modern:bg-sol-card modern:py-0 modern:text-ui"
        />
      </div>
    </div>,
    document.body,
  );
}
