"use client";

import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import { showUndoToast } from "../store/undoStack";
import { undoAsOne } from "../store/undoActions";
import { Plus, X, Tag, Filter, FilterX, EyeOff, Trash2, ChevronRight } from "lucide-react";
import {
  useInboxStore,
  useTrackedStore,
  sortLabels,
  computeReorderUpdates,
  isConvexId,
  chipBucketFilters,
  chipProjectFilters,
  type BucketItem,
} from "../store/inboxStore";
import { clickBucketChip, clickProjectChip } from "../store/chipFilterClicks";
import { axisKeyShowsCount, projectAxisNoun, workProjectIdOfChipKey } from "../store/workProjects";
import { useProjectAxisLabel } from "../hooks/useProjectAxisLabel";
import { ProjectAxisPopoverSections } from "./ProjectAxisPopoverSections";
import { useWorkspaceFeature } from "../lib/teamFeatures";
import type { FolderActivity } from "../lib/railFolderFilter";
import { priorityMenuRows } from "../store/priorityChips";
import { useRouter } from "next/navigation";
import { getLabelColor } from "../lib/labelColors";
import { OWNS_MODIFIER_CLICK } from "../lib/openIntent";
import { ContextMenu, useContextMenu, CtxItem, CtxHeader, CtxSeparator } from "./ui/context-menu";
import { KeyCap } from "./KeyboardShortcutsHelp";
import { isMac } from "../shortcuts";

import { useMountEffect } from "../hooks/useMountEffect";
import { useWatchEffect } from "../hooks/useWatchEffect";
type ChipCtxPayload =
  | { kind: "label"; bucket: BucketItem }
  | { kind: "project"; name: string };

// The session-panel header's filter chips: manual labels (draggable to
// reorder, hover ✕ to delete, drop target for session cards), an inline
// create input, then auto-derived project chips.
//
// Zero-count labels don't render in the row (unless they're the active
// filter) — they live in the +N popover instead, which is their full
// management surface: filter, reorder, delete, AND session drops (the pill
// auto-opens the popover on drag-hover so empty labels stay drop-reachable).
//
// Overflow: the row never scrolls. Chips that don't fit are detected with an
// IntersectionObserver against the row container and hidden outright; a "+N"
// pill opens a popover holding the FULL list — filter, reorder, delete, and
// create all work there too, so nothing clipped is ever out of reach. The pill
// renders outside the clip shell and its width floors the whole component, so
// squeezing the panel (or zooming the desktop app in, which is the same thing
// in CSS pixels) can hide every chip but never the way back to them. When the
// ACTIVE filter's chip is among the hidden, a twin chip is pinned beside the
// row so filter state can't silently disappear.
//
// Reorder UX: dragging a label chip opens a real gap at the insertion point —
// chips at/after it slide right (transform transition, so they glide back and
// forth as you move) and a divider line renders inside the gap. Same pattern
// vertically in the popover.
const REORDER_GAP = 14;

export function LabelChipsRow({
  bucketCounts,
  projectCounts,
  projectPathByName,
  projectActivity,
  machineCounts,
  priorityCounts,
  workspaceCounts,
  dropSessionOnLabel,
}: {
  bucketCounts: Record<string, number>;
  projectCounts: Array<[string, number]>;
  projectPathByName: Record<string, string>;
  projectActivity?: Record<string, FolderActivity>;
  /** `mc:<device>` keys on the same axis; empty when there's one machine. */
  machineCounts: Array<[string, number]>;
  /** `pr:<n>` keys (Top 3, 5, 10); empty when no session serves a top priority. */
  priorityCounts: Array<[string, number]>;
  /** `ws:` keys on the same axis; empty when every session is in one workspace. */
  workspaceCounts: Array<[string, number]>;
  dropSessionOnLabel: (draggedId: string, bucketId: string | null) => void;
}) {
  const s = useTrackedStore([
    st => st.buckets,
    // Titles for project chips (`pj:` keys); the collection changes rarely.
    st => st.projects,
    st => st.activeBucketFilter,
    st => st.activeProjectFilter,
    st => st.chipFilterExclude,
    st => st.extraBucketFilters,
    st => st.activeProjectPath,
    st => st.extraProjectFilters,
  ]);
  const visibleBuckets = useMemo(() => sortLabels(s.buckets), [s.buckets]);
  const router = useRouter();
  const chipLabel = useProjectAxisLabel();
  const workProjects = useMemo(() => projectCounts.filter(([name]) => workProjectIdOfChipKey(name)), [projectCounts]);
  const folders = useMemo(() => projectCounts.filter(([name]) => !workProjectIdOfChipKey(name)), [projectCounts]);
  // Each filter axis as a list (head chip + shift-added terms) — every chip
  // finds its own entry here to know whether it's active and in which polarity.
  const labelFilters = useMemo(
    () => chipBucketFilters(s),
    [s.activeBucketFilter, s.chipFilterExclude, s.extraBucketFilters],
  );
  const projectFilters = useMemo(
    () => chipProjectFilters(s),
    [s.activeProjectFilter, s.activeProjectPath, s.chipFilterExclude, s.extraProjectFilters],
  );
  const priorityRows = useMemo(() => priorityMenuRows(priorityCounts, projectFilters), [priorityCounts, projectFilters]);
  // The priorities grouping needs Priorities on in this workspace; Top N rows
  // show while any workspace has it, so the entry asks for itself.
  const canGroupByPriority = useWorkspaceFeature("priorities");
  // The row's project-axis chips: folders and projects. Machines and Top N
  // live in the popover; one joins the row only while it is in the filter, so
  // the filter stays visible with the popover closed.
  const axisChips = useMemo(
    () => [...projectCounts, ...[...machineCounts, ...priorityRows, ...workspaceCounts].filter(([name]) => projectFilters.some((t) => t.id === name))],
    [projectCounts, machineCounts, priorityRows, workspaceCounts, projectFilters],
  );
  // Rows whose home is the popover (machines, Top N, workspaces): the +N pill
  // counts every one, picked or not, so the number holds still while a person
  // picks from it (ct-103907: it read +483, +485, +484 between opens). A
  // picked one also shows as a row chip, a mirror of the filter, and never
  // counts again as a clipped chip.
  const popoverHomeKeys = useMemo(
    () => new Set([...machineCounts, ...priorityRows, ...workspaceCounts].map(([name]) => `project:${name}`)),
    [machineCounts, priorityRows, workspaceCounts],
  );
  const popoverOnlyCount = popoverHomeKeys.size;

  // Modifier-click hints, rendered as real keycaps (never bare glyphs in text).
  const clickHint = (...mods: string[]) => (
    <span className="flex items-center gap-[3px]">
      {mods.map((m) => <KeyCap key={m} size="xs">{m}</KeyCap>)}
      <KeyCap size="xs">click</KeyCap>
    </span>
  );
  const altClickHint = clickHint(isMac ? "⌥" : "Alt");
  const shiftClickHint = clickHint("⇧");
  const shiftAltClickHint = clickHint("⇧", isMac ? "⌥" : "Alt");

  // Labels created inline THIS session stay row-visible at count 0 — creating
  // a chip that instantly vanishes into +N is broken feedback. The exemption
  // ends when the label is ✕'d (archived labels leave visibleBuckets; the
  // stale set entry is harmless and lets an Undo restore visibility too).
  const [freshLabelIds, setFreshLabelIds] = useState<Set<string>>(() => new Set());

  // Zero-count labels disappear from the row (unless they're the active
  // filter or freshly created) but stay in the +N popover, which remains
  // their management surface — delete, reorder, and session-drop all still
  // work there. The pill counts them so an empty label is never unreachable.
  const rowBucketIds = useMemo(() => {
    const ids = new Set<string>();
    for (const b of visibleBuckets) {
      // Non-Convex ids are optimistic create-stubs — inherently fresh, visible
      // from the instant Enter is pressed until the server row supersedes.
      if ((bucketCounts[b._id] || 0) > 0 || labelFilters.some((t) => t.id === b._id) || freshLabelIds.has(b._id) || !isConvexId(b._id)) ids.add(b._id);
    }
    return ids;
  }, [visibleBuckets, bucketCounts, labelFilters, freshLabelIds]);
  const zeroHiddenCount = visibleBuckets.length - rowBucketIds.size;

  // ── Inline label creation ────────────────────────────────────────────────
  const [creatingLabel, setCreatingLabel] = useState(false);
  const [newLabelName, setNewLabelName] = useState("");
  const commitNewLabel = useCallback(() => {
    const name = newLabelName.trim();
    setCreatingLabel(false);
    setNewLabelName("");
    if (!name) return;
    useInboxStore.getState().createBucket({ name })
      .then((r: any) => {
        if (r?.bucketId) setFreshLabelIds((prev) => new Set(prev).add(r.bucketId));
        toast.success(`Created label "${name}"`);
      })
      .catch(() => toast.error("Couldn't create label"));
  }, [newLabelName]);

  // ── Delete (archive) ─────────────────────────────────────────────────────
  const performDeleteLabel = useCallback((bucket: BucketItem) => {
    const store = useInboxStore.getState();
    // Pull the label out of the filter list first: sole term clears the
    // filter, a multi-term list just loses this entry (head removal promotes).
    const filters = chipBucketFilters(store);
    const term = filters.find((t) => t.id === bucket._id);
    if (term) {
      if (filters.length === 1) store.setActiveBucketFilter(null);
      else store.toggleBucketFilterTerm(bucket._id, term.exclude);
    }
    store.updateBucket(bucket._id, { archived_at: Date.now() });
    // The archive is the newest undo entry; its toast undoes exactly that.
    showUndoToast(`Deleted label "${bucket.name}"`);
  }, []);
  const deleteLabel = useCallback((bucket: BucketItem) => (e: React.MouseEvent) => {
    e.stopPropagation();
    performDeleteLabel(bucket);
  }, [performDeleteLabel]);

  // ── Right-click menu (one instance serves every chip in the row) ─────────
  const ctxMenu = useContextMenu<ChipCtxPayload>();

  // ── Label drag-reorder ───────────────────────────────────────────────────
  // The row (not individual chips) owns reorder dragover: insertion index is
  // derived from pointer position vs chip midpoints, which also covers the
  // gaps between chips. Chips keep their own handlers for session-card drops.
  const [draggingLabelId, setDraggingLabelId] = useState<string | null>(null);
  // Insertion gap: index into visibleBuckets (0..n) + a line coordinate in the
  // positioning container's coordinate space.
  const [rowHint, setRowHint] = useState<{ index: number; x: number } | null>(null);
  const [popHint, setPopHint] = useState<{ index: number; y: number } | null>(null);
  const [dragOverBucketId, setDragOverBucketId] = useState<string | null>(null);

  const clearDragState = useCallback(() => {
    setDraggingLabelId(null);
    setRowHint(null);
    setPopHint(null);
    setDragOverBucketId(null);
  }, []);

  const applyReorder = useCallback((draggedId: string, insertion: number) => {
    const ordered = sortLabels(useInboxStore.getState().buckets);
    const fromIndex = ordered.findIndex((b) => b._id === draggedId);
    if (fromIndex < 0) return;
    const finalIndex = fromIndex < insertion ? insertion - 1 : insertion;
    const updates = computeReorderUpdates(ordered, fromIndex, finalIndex);
    const store = useInboxStore.getState();
    const name = ordered[fromIndex]!.name;
    undoAsOne(`Moved label "${name}"`, () => {
      for (const u of updates) store.updateBucket(u.id, { sort_order: u.sort_order });
    });
  }, []);

  // ── Chip element registry (stable per-key ref callbacks!) ────────────────
  // A fresh ref callback per render makes React detach/reattach every chip on
  // every render — which both thrashes the IntersectionObserver and wiped the
  // hidden-set (the "+N never appears" bug). Callbacks are minted once per key.
  const rowRef = useRef<HTMLDivElement | null>(null);
  const ioRef = useRef<IntersectionObserver | null>(null);
  const chipEls = useRef<Map<string, HTMLElement>>(new Map());
  const refCache = useRef<Map<string, (el: HTMLElement | null) => void>>(new Map());
  const [hiddenKeys, setHiddenKeys] = useState<Set<string>>(() => new Set());

  const chipRef = (key: string) => {
    let cb = refCache.current.get(key);
    if (!cb) {
      cb = (el: HTMLElement | null) => {
        const prev = chipEls.current.get(key);
        if (el) {
          if (prev && prev !== el) ioRef.current?.unobserve(prev);
          el.dataset.chipkey = key;
          chipEls.current.set(key, el);
          ioRef.current?.observe(el);
        } else {
          if (prev) ioRef.current?.unobserve(prev);
          chipEls.current.delete(key);
          setHiddenKeys((cur) => {
            if (!cur.has(key)) return cur;
            const next = new Set(cur);
            next.delete(key);
            return next;
          });
        }
      };
      refCache.current.set(key, cb);
    }
    return cb;
  };

  useMountEffect(() => {
    if (!rowRef.current || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((entries) => {
      setHiddenKeys((prev) => {
        let changed = false;
        const next = new Set(prev);
        for (const entry of entries) {
          const key = (entry.target as HTMLElement).dataset.chipkey;
          if (!key) continue;
          const hidden = entry.intersectionRatio < 0.98;
          if (hidden && !next.has(key)) { next.add(key); changed = true; }
          if (!hidden && next.has(key)) { next.delete(key); changed = true; }
        }
        return changed ? next : prev;
      });
    }, { root: rowRef.current, threshold: [0.98] });
    ioRef.current = io;
    for (const el of chipEls.current.values()) io.observe(el);
    return () => { io.disconnect(); ioRef.current = null; };
  });

  const hiddenCount = [...hiddenKeys].filter((k) => !popoverHomeKeys.has(k)).length;
  // Filter terms whose in-row chip is clipped away — each gets a pinned twin
  // after the row, so a shift-built list never loses a term into the +N pill.
  const hiddenLabelTerms = labelFilters.filter((t) => hiddenKeys.has(`label:${t.id}`));
  const hiddenProjectTerms = projectFilters.filter((t) => hiddenKeys.has(`project:${t.id}`));

  // The first chip that overflows the row's right edge. Unlike the rest of the
  // hidden chips, this one stays PAINTED — clipped in place where it sits (flush
  // after the last fully-visible chip) and dissolved into the +N pill by the
  // row's right-edge mask. So the slack reads as "the list keeps going" — a faded
  // half-label — instead of going blank. It's the first hidden label/project in
  // render order (left→right); the inline create "+" never plays this role.
  const peekKey = useMemo(() => {
    const ordered: string[] = [];
    for (const b of visibleBuckets) if (rowBucketIds.has(b._id)) ordered.push(`label:${b._id}`);
    ordered.push("create");
    for (const [name] of axisChips) ordered.push(`project:${name}`);
    const first = ordered.find((k) => hiddenKeys.has(k));
    if (!first || first === "create") return null;
    // A filter term, when hidden, is already pinned separately above — don't
    // also render it as the faded peek.
    if (labelFilters.some((t) => first === `label:${t.id}`) || projectFilters.some((t) => first === `project:${t.id}`)) return null;
    return first;
  }, [visibleBuckets, rowBucketIds, axisChips, hiddenKeys, labelFilters, projectFilters]);

  // ── Row-level reorder dragover: insertion index from chip midpoints ──────
  const rowDragOver = useCallback((e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes("codecast/label-id")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const labels = sortLabels(useInboxStore.getState().buckets);
    let index = labels.length;
    for (let i = 0; i < labels.length; i++) {
      const el = chipEls.current.get(`label:${labels[i]._id}`);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (e.clientX < rect.left + rect.width / 2) { index = i; break; }
    }
    // Line x in the outer (relative) wrapper's space: the insertion boundary
    // is the target chip's UNSHIFTED left edge (transforms don't move offsets),
    // or just past the last chip when inserting at the end.
    let x: number;
    if (index < labels.length) {
      const el = chipEls.current.get(`label:${labels[index]._id}`);
      x = el ? el.offsetLeft + REORDER_GAP / 2 - 4 : 0;
    } else {
      const last = chipEls.current.get(`label:${labels[labels.length - 1]?._id}`);
      x = last ? last.offsetLeft + last.offsetWidth + 3 : 0;
    }
    setRowHint((cur) => (cur?.index === index && cur.x === x ? cur : { index, x }));
  }, []);

  const rowDrop = useCallback((e: React.DragEvent) => {
    const labelId = e.dataTransfer.getData("codecast/label-id");
    if (labelId && rowHint) {
      e.preventDefault();
      applyReorder(labelId, rowHint.index);
    }
    clearDragState();
  }, [rowHint, applyReorder, clearDragState]);

  const rowDragLeave = useCallback((e: React.DragEvent) => {
    if (e.currentTarget.contains(e.relatedTarget as Node)) return;
    setRowHint(null);
  }, []);

  // Slide chips at/after the insertion point rightward to open the gap. The
  // dragged chip itself dims in place instead of collapsing (no layout jump).
  const chipShift = (labelIndex: number): React.CSSProperties => ({
    transform: rowHint && labelIndex >= rowHint.index ? `translateX(${REORDER_GAP}px)` : undefined,
    transition: "transform 150ms ease",
  });

  // ── Overflow popover ─────────────────────────────────────────────────────
  // Rendered through a portal with fixed positioning: the chips row lives
  // inside a layout panel whose sibling panels form their own stacking
  // contexts, so an absolutely-positioned dropdown gets painted over by a
  // neighboring panel no matter its z-index. Anchored to the row's right edge.
  const [popoverOpen, setPopoverOpen] = useState(false);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const pillRef = useRef<HTMLButtonElement | null>(null);
  const popRowEls = useRef<Map<string, HTMLElement>>(new Map());
  const POPOVER_WIDTH = 256; // w-64
  const GUTTER = 8; // smallest gap the popover keeps from a window edge
  const MIN_POPOVER_HEIGHT = 160;
  // Empty labels (not in rowBucketIds) are tucked behind a collapsed "N empty"
  // row in the popover — the list defaults to labels that hold something.
  // Expanding restores the FULL sortLabels order, so the index-based reorder
  // gap math is untouched. Collapses again on every close.
  const [emptyOpen, setEmptyOpen] = useState(false);
  useWatchEffect(() => {
    if (!popoverOpen) setEmptyOpen(false);
  }, [popoverOpen]);
  // `bottom` instead of `top` means the popover was flipped above the anchor.
  // maxHeight is the room actually available on the chosen side, so a long list
  // scrolls inside the window instead of running past its bottom edge.
  const [popoverPos, setPopoverPos] = useState<{ top?: number; bottom?: number; left: number; maxHeight: number } | null>(null);
  useLayoutEffect(() => {
    if (!popoverOpen) { setPopoverPos(null); return; }
    // Zooming the desktop app in shrinks the window in CSS pixels, so the room
    // under the panel header can be far smaller than the list wants. Measure
    // both sides, take the roomier one, and cap the height to what is there.
    const place = () => {
      // Anchor on the pill itself, not the whole chips row: the row is a
      // shrinkable flex item and can measure zero, which would pin the popover
      // to the window corner instead of under the thing that was clicked.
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
  }, [popoverOpen]);
  useWatchEffect(() => {
    if (!popoverOpen) return;
    const onDown = (e: MouseEvent) => {
      // The pill is the popover's own toggle, and its mousedown lands before
      // its click: closing here would let that click reopen what the user just
      // dismissed, so the pill could never close the popover at all.
      if (pillRef.current?.contains(e.target as Node)) return;
      if (!popoverRef.current?.contains(e.target as Node)) setPopoverOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); setPopoverOpen(false); }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [popoverOpen]);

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
      // Trailing labels can be tucked away (collapsed empties) — anchor the
      // end-of-list line on the last row that is actually rendered.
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
    clearDragState();
  }, [popHint, applyReorder, clearDragState]);

  const popRowShift = (labelIndex: number): React.CSSProperties => ({
    transform: popHint && labelIndex >= popHint.index ? `translateY(${REORDER_GAP}px)` : undefined,
    transition: "transform 150ms ease",
  });

  // ── Chips ────────────────────────────────────────────────────────────────
  // One title per (polarity, list size) so the in-row chip and its pinned twin
  // never describe the same click differently.
  const filterChipTitle = (name: string, excluded: boolean, sole: boolean) =>
    excluded
      ? sole ? `Hiding "${name}" — click to clear` : `Hiding "${name}" — click to focus only it`
      : sole ? `Filtering to "${name}" — click to clear` : `In filter — click to focus only "${name}"`;

  const labelChip = (bucket: BucketItem, index: number) => {
    const bc = getLabelColor(bucket.name);
    const term = labelFilters.find((t) => t.id === bucket._id);
    const active = !!term;
    const excluded = !!term?.exclude;
    const sole = active && labelFilters.length === 1;
    const count = bucketCounts[bucket._id] || 0;
    const key = `label:${bucket._id}`;
    return (
      <button
        key={bucket._id}
        ref={chipRef(key)}
        aria-pressed={active}
        draggable
        onDragStart={(e) => {
          e.dataTransfer.setData("codecast/label-id", bucket._id);
          e.dataTransfer.effectAllowed = "move";
          setDraggingLabelId(bucket._id);
        }}
        onDragEnd={clearDragState}
        onClick={(e) => clickBucketChip(bucket._id, e.altKey, e.shiftKey)}
        onContextMenu={(e) => ctxMenu.open(e, { kind: "label", bucket })}
        onDragOver={(e) => {
          // Session-card drops target the chip itself; label reorders are
          // handled by the row (gap math) and just pass through here.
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
            dropSessionOnLabel(sessionId, bucket._id);
          }
        }}
        style={chipShift(index)}
        className={`group flex-shrink-0 px-2 py-0.5 rounded-full text-meta flex items-center gap-1 modern:h-6 modern:rounded-control modern:py-0 ${
          hiddenKeys.has(key) && key !== peekKey ? "invisible pointer-events-none" : ""
        } ${draggingLabelId === bucket._id ? "opacity-30" : ""} ${
          dragOverBucketId === bucket._id
            ? `ring-1 ring-sol-cyan ${bc.bg} ${bc.text}`
            : active
              ? `${bc.bg} ${bc.text}`
              : count === 0
                ? "bg-sol-text-dim/10 text-sol-text-dim hover:bg-sol-text-dim/20 hover:text-sol-text-muted modern:text-sol-text-muted"
                : "bg-sol-text-dim/10 text-sol-text-muted hover:bg-sol-text-dim/20 hover:text-sol-text modern:text-sol-text"
        }`}
        title={active ? filterChipTitle(bucket.name, excluded, sole) : `Label: ${bucket.name} — click to filter, right-click for more, drag to reorder`}
      >
        {/* Exclude keeps the filter's colors; the dot flattens into a minus
            bar ("without this"). bg-current inherits the chip's label-colored
            text, and the fixed 1.5 width keeps the chip size constant. */}
        <span className={`w-1.5 flex-shrink-0 ${excluded ? "h-[2px] rounded-full bg-current" : `h-1.5 rounded-[2px] ${bc.dot}`} ${active ? "" : "opacity-50"}`} />
        {/* Bold invisible twin reserves the active state's text width so the
            chip is the SAME width in all three filter states — toggling never
            shifts the row under the pointer. */}
        <span className="inline-grid">
          <span aria-hidden className="invisible font-medium col-start-1 row-start-1">{bucket.name}</span>
          <span className={`col-start-1 row-start-1 ${active ? "font-medium" : ""} ${excluded ? "opacity-75" : ""}`}>{bucket.name}</span>
        </span>
        {/* Fixed-width slot: the ✕ overlays the count on hover instead of
            replacing it, so the chip never changes size and the row never
            shifts under the pointer. */}
        <span className="ml-0.5 relative inline-flex items-center justify-center min-w-[10px]">
          <span className="opacity-50 modern:opacity-100 modern:text-sol-text-muted group-hover:opacity-0 tabular-nums">{count}</span>
          <span
            role="button"
            aria-label={`Delete label ${bucket.name}`}
            onClick={deleteLabel(bucket)}
            title={`Delete label "${bucket.name}"`}
            className="absolute inset-0 hidden group-hover:flex items-center justify-center text-current opacity-60 hover:opacity-100 hover:text-sol-red"
          >
            <X className="w-2.5 h-2.5" />
          </span>
        </span>
      </button>
    );
  };

  return (
    // min-w-0 is load-bearing: without it the row's automatic minimum width is
    // its min-content width, and the clip shell contributes every chip's full
    // width to that (a child's own min-w-0 never lowers what it hands its
    // parent). The row then grows to the whole chip list, nothing ever clips,
    // and the panel header runs off the window. The +N pill keeps its room
    // through flex-shrink-0 alone: the shell collapses first, the pill last.
    <div ref={anchorRef} data-sv-label-chips {...OWNS_MODIFIER_CLICK} className="relative flex-1 min-w-0 flex items-center gap-1">
      {/* Clip shell: the chip row and the pinned active chips are hard-clipped
          at the component's edge so nothing can bleed under the panel's icon
          cluster at narrow widths. The +N pill and the popover sit OUTSIDE it:
          the pill is the only way to reach a clipped label, so it must survive
          the shell collapsing, and clipping the popover would cut it off. */}
      <div className="flex-1 min-w-0 flex items-center gap-1 overflow-hidden">
      <div
        ref={rowRef}
        // flex-1 (basis 0): the row claims only the space LEFT OVER after the
        // pinned active chip and the +N pill take their natural width — its
        // chips just hide into +N when squeezed, so it collapses first and the
        // pinned chip ellipsizes only when it and the pill alone don't fit.
        className="flex flex-1 gap-1 overflow-hidden min-w-0 items-center"
        // When a chip overflows, soften the row's right edge so that boundary
        // chip dissolves into the +N pill instead of ending on a hard clip.
        style={peekKey ? {
          WebkitMaskImage: "linear-gradient(to right, #000 calc(100% - 28px), transparent 100%)",
          maskImage: "linear-gradient(to right, #000 calc(100% - 28px), transparent 100%)",
        } : undefined}
        onDragOver={rowDragOver}
        onDragLeave={rowDragLeave}
        onDrop={rowDrop}
      >
        {/* Index stays in full-list space so reorder gap math (rowHint.index)
            lines up even with zero-count chips filtered out. */}
        {visibleBuckets.map((bucket, i) => (rowBucketIds.has(bucket._id) ? labelChip(bucket, i) : null))}
        {creatingLabel ? (
          <input
            autoFocus
            value={newLabelName}
            onChange={(e) => setNewLabelName(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") commitNewLabel();
              if (e.key === "Escape") { setCreatingLabel(false); setNewLabelName(""); }
            }}
            onBlur={() => { setCreatingLabel(false); setNewLabelName(""); }}
            placeholder="new label…"
            className="flex-shrink-0 w-24 px-2 py-0.5 rounded-full text-meta bg-sol-bg border border-sol-cyan/50 text-sol-text placeholder:text-sol-text-dim/60 outline-none modern:h-6 modern:rounded-control modern:bg-sol-card modern:py-0"
          />
        ) : (
          <button
            ref={chipRef("create")}
            onClick={() => setCreatingLabel(true)}
            title="New label"
            aria-label="New label"
            style={rowHint ? { transform: `translateX(${REORDER_GAP}px)`, transition: "transform 150ms ease" } : { transition: "transform 150ms ease" }}
            className={`flex-shrink-0 p-1 rounded-full text-sol-text-dim/50 hover:text-sol-cyan hover:bg-sol-cyan/10 transition-colors modern:inline-flex modern:size-6 modern:items-center modern:justify-center modern:rounded-control modern:p-0 modern:text-sol-text-dim ${hiddenKeys.has("create") ? "invisible pointer-events-none" : ""}`}
          >
            <Plus className="w-2.5 h-2.5" />
          </button>
        )}
        {axisChips.map(([name, count]) => {
          const label = chipLabel(name);
          const pc = getLabelColor(label);
          const term = projectFilters.find((t) => t.id === name);
          const active = !!term;
          const excluded = !!term?.exclude;
          const sole = active && projectFilters.length === 1;
          const key = `project:${name}`;
          return (
            <button
              key={name}
              ref={chipRef(key)}
              aria-pressed={active}
              onClick={(e) => clickProjectChip(name, projectPathByName[name] || null, e.altKey, e.shiftKey)}
              onContextMenu={(e) => ctxMenu.open(e, { kind: "project", name })}
              style={rowHint ? { transform: `translateX(${REORDER_GAP}px)`, transition: "transform 150ms ease" } : { transition: "transform 150ms ease" }}
              className={`flex-shrink-0 px-2 py-0.5 rounded-full text-meta flex items-center gap-1 modern:h-6 modern:rounded-control modern:py-0 ${
                hiddenKeys.has(key) && key !== peekKey ? "invisible pointer-events-none" : ""
              } ${
                active
                  ? `${pc.bg} ${pc.text}`
                  : "bg-sol-text-dim/10 text-sol-text-muted hover:bg-sol-text-dim/20 hover:text-sol-text modern:text-sol-text"
              }`}
              title={active ? filterChipTitle(label, excluded, sole) : `${{ project: "Project", machine: "Machine", priority: "Priorities", workspace: "Workspace", folder: "Folder" }[projectAxisNoun(name)]}: ${label} — click to filter, right-click for more`}
            >
              {/* Same exclude cues + constant-width construction as the label
                  chips above. */}
              <span className={`w-1.5 flex-shrink-0 ${excluded ? "h-[2px] rounded-full bg-current" : `h-1.5 rounded-full ${pc.dot}`} ${active ? "" : "opacity-50"}`} />
              <span className="inline-grid">
                <span aria-hidden className="invisible font-medium col-start-1 row-start-1">{label}</span>
                <span className={`col-start-1 row-start-1 ${active ? "font-medium" : ""} ${excluded ? "opacity-75" : ""}`}>{label}</span>
              </span>
              {axisKeyShowsCount(name) && <span className="ml-0.5 opacity-50 modern:opacity-100">{count}</span>}
            </button>
          );
        })}
      </div>

      {/* Insertion divider — rendered in the gap the sliding chips opened. */}
      {rowHint && (
        <div
          className="absolute top-[3px] bottom-[3px] w-[2px] rounded-full bg-sol-cyan pointer-events-none"
          style={{ left: rowHint.x }}
        />
      )}

      {/* Each filter term's chip, pinned OUTSIDE the clipped row whenever its
          in-row twin is hidden — what's selected is always visible, without
          mutating the user's order. Resizing wider un-hides the in-row chip
          and its pin dissolves automatically. */}
      {hiddenLabelTerms.map((term) => {
        const bucket = visibleBuckets.find((b) => b._id === term.id);
        if (!bucket) return null;
        const bc = getLabelColor(bucket.name);
        const excluded = !!term.exclude;
        return (
          <button
            key={`pin:${bucket._id}`}
            onClick={(e) => clickBucketChip(bucket._id, e.altKey, e.shiftKey)}
            onContextMenu={(e) => ctxMenu.open(e, { kind: "label", bucket })}
            title={filterChipTitle(bucket.name, excluded, labelFilters.length === 1)}
            // Pins share the shell: a long name caps, and at widths too narrow
            // for every name the pins shrink to dot + count (tooltip carries the
            // name) so the +N pill after them always stays reachable.
            className={`group min-w-0 max-w-[8rem] px-2 py-0.5 rounded-full text-meta flex items-center gap-1 font-medium modern:h-6 modern:rounded-control modern:py-0 ${bc.bg} ${bc.text}`}
          >
            <span className={`w-1.5 flex-shrink-0 ${excluded ? "h-[2px] rounded-full bg-current" : `h-1.5 rounded-[2px] ${bc.dot}`}`} />
            <span className={`truncate ${excluded ? "opacity-75" : ""}`}>{bucket.name}</span>
            <span className="ml-0.5 relative inline-flex flex-shrink-0 items-center justify-center min-w-[10px]">
              <span className="opacity-50 modern:opacity-100 group-hover:opacity-0 tabular-nums">{bucketCounts[bucket._id] || 0}</span>
              <span className="absolute inset-0 hidden group-hover:flex items-center justify-center opacity-70">
                <X className="w-2.5 h-2.5" />
              </span>
            </span>
          </button>
        );
      })}
      {hiddenProjectTerms.map((term) => {
        const project = axisChips.find(([name]) => name === term.id);
        if (!project) return null;
        const [name, count] = project;
        const label = chipLabel(name);
        const pc = getLabelColor(label);
        const excluded = !!term.exclude;
        return (
          <button
            key={`pin:project:${name}`}
            onClick={(e) => clickProjectChip(name, projectPathByName[name] || null, e.altKey, e.shiftKey)}
            onContextMenu={(e) => ctxMenu.open(e, { kind: "project", name })}
            title={filterChipTitle(label, excluded, projectFilters.length === 1)}
            className={`min-w-0 max-w-[8rem] px-2 py-0.5 rounded-full text-meta flex items-center gap-1 font-medium modern:h-6 modern:rounded-control modern:py-0 ${pc.bg} ${pc.text}`}
          >
            <span className={`w-1.5 flex-shrink-0 ${excluded ? "h-[2px] rounded-full bg-current" : `h-1.5 rounded-full ${pc.dot}`}`} />
            <span className={`truncate ${excluded ? "opacity-75" : ""}`}>{label}</span>
            {axisKeyShowsCount(name) && <span className="ml-0.5 opacity-50 modern:opacity-100 tabular-nums flex-shrink-0">{count}</span>}
          </button>
        );
      })}

      </div>

      {hiddenCount + zeroHiddenCount + popoverOnlyCount > 0 && (
        <button
          ref={pillRef}
          onClick={() => setPopoverOpen((v) => !v)}
          onDragOver={(e) => {
            // Hidden (clipped or zero-count) labels are still drop targets:
            // hovering the pill mid-drag opens the popover, where every label
            // accepts session drops.
            if (
              e.dataTransfer.types.includes("codecast/session-id") ||
              e.dataTransfer.types.includes("codecast/label-id")
            ) {
              e.preventDefault();
              setPopoverOpen(true);
              // The drag may be headed for an empty label — untuck them.
              setEmptyOpen(true);
            }
          }}
          title={`${hiddenCount + zeroHiddenCount + popoverOnlyCount} more filters`}
          // Outside the clip shell, so the shell can collapse to nothing and
          // the pill still paints and still takes clicks. flex-shrink-0 is what
          // holds its width while the shell (flex-1 min-w-0) gives way first —
          // squeezing the panel hides every chip but never this pill.
          className="flex-shrink-0 px-1.5 py-0.5 rounded-full text-meta tabular-nums transition-colors border border-sol-border/50 bg-sol-bg/70 text-sol-text-dim modern:text-sol-text-muted hover:text-sol-text hover:border-sol-border modern:h-6 modern:rounded-control modern:px-2 modern:py-0 modern:border-sol-border modern:bg-sol-card modern:hover:bg-sol-bg-alt"
        >
          +{hiddenCount + zeroHiddenCount + popoverOnlyCount}
        </button>
      )}

      {popoverOpen && popoverPos && createPortal(
        <div
          ref={popoverRef}
          {...OWNS_MODIFIER_CLICK}
          style={{ top: popoverPos.top, bottom: popoverPos.bottom, left: popoverPos.left, maxHeight: popoverPos.maxHeight }}
          className="fixed z-[9999] w-64 overflow-y-auto rounded-lg border border-sol-border/70 bg-sol-bg shadow-2xl shadow-black/30 py-1 modern:rounded-card modern:border-sol-border modern:bg-sol-card modern:shadow-popover"
        >
          <ProjectAxisPopoverSections
            sections={[["Workspaces", workspaceCounts], ["Projects", workProjects], ["Priorities", priorityRows], ["Folders", folders], ["Machines", machineCounts]]}
            onGroupByPriority={canGroupByPriority ? () => {
              useInboxStore.getState().setInboxViewMode("priorities");
              setPopoverOpen(false);
            } : undefined}
            folderActivity={projectActivity}
            chipLabel={chipLabel}
            projectFilters={projectFilters}
            projectPathByName={projectPathByName}
            onPick={(shift) => { if (!shift) setPopoverOpen(false); }}
            onContextMenu={(e, name) => {
              ctxMenu.open(e, { kind: "project", name });
              setPopoverOpen(false);
            }}
          />
          {/* Labels last, under the axis sections, ruled off when any drew. */}
          <div className={`px-3 pb-1 text-mark font-semibold uppercase tracking-widest text-sol-text-dim/70 flex items-center gap-1.5 modern:text-meta modern:font-medium modern:normal-case modern:tracking-normal modern:text-sol-text-dim ${workspaceCounts.length + workProjects.length + folders.length + machineCounts.length + priorityRows.length > 0 ? "mt-0.5 border-t border-sol-border/40 pt-2" : "pt-1.5"}`}>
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
              // Tucked-away empty label: keep i (full-list index) for the rows
              // that do render so the reorder shift math stays aligned.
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
                  onDragEnd={clearDragState}
                  onClick={(e) => {
                    clickBucketChip(bucket._id, e.altKey, e.shiftKey);
                    if (!e.shiftKey) setPopoverOpen(false);
                  }}
                  // The popover sits at z-9999 and would paint over the menu —
                  // hand the interaction off to the menu instead.
                  onContextMenu={(e) => {
                    ctxMenu.open(e, { kind: "label", bucket });
                    setPopoverOpen(false);
                  }}
                  onDragOver={(e) => {
                    // Session-card drops land on popover rows too — for
                    // zero-count labels (hidden from the row) this is the only
                    // drop target. Label reorders pass through to the
                    // container's gap math.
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
                      setPopoverOpen(false);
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
                  {/* Fixed slot — ✕ appears without shifting the count. */}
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
              onClick={() => setEmptyOpen((v) => !v)}
              onDragOver={(e) => {
                // A dragged session may be headed for an empty label — this
                // popover is its only drop target, so reveal them mid-drag.
                if (e.dataTransfer.types.includes("codecast/session-id")) {
                  e.preventDefault();
                  setEmptyOpen(true);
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
        document.body
      )}

      <ContextMenu state={ctxMenu}>
        {(p) => {
          // Both chip kinds share one menu: the axis decides which filter
          // list and store setters the verbs reach, nothing else. Include and
          // exclude are peers; whichever is currently active swaps for its
          // "clear" counterpart, so exactly one item ever reads as an undo.
          const store = useInboxStore.getState();
          const axis = p.kind === "label"
            ? {
                id: p.bucket._id,
                name: p.bucket.name,
                noun: "label",
                filters: labelFilters,
                set: (id: string | null, exclude?: boolean) => store.setActiveBucketFilter(id, exclude),
                toggle: (exclude: boolean) => store.toggleBucketFilterTerm(p.bucket._id, exclude),
              }
            : {
                id: p.name,
                name: chipLabel(p.name),
                noun: projectAxisNoun(p.name),
                filters: projectFilters,
                set: (id: string | null, exclude?: boolean) => store.setActiveProjectFilter(id, id ? projectPathByName[p.name] || null : null, exclude),
                toggle: (exclude: boolean) => store.toggleProjectFilterTerm(p.name, projectPathByName[p.name] || null, exclude),
              };
          const term = axis.filters.find((t) => t.id === axis.id);
          const sole = !!term && axis.filters.length === 1;
          const inOtherFilter = axis.filters.length > 0 && !term;
          return (
            <>
              <CtxHeader title={axis.name} />
              {term && !term.exclude ? (
                sole ? (
                  <CtxItem icon={FilterX} onSelect={() => axis.set(null)}>
                    Clear filter
                  </CtxItem>
                ) : (
                  <CtxItem icon={FilterX} trailing={shiftClickHint} onSelect={() => axis.toggle(false)}>
                    Remove from filter
                  </CtxItem>
                )
              ) : (
                <CtxItem icon={Filter} onSelect={() => axis.set(axis.id)}>
                  Filter by this {axis.noun}
                </CtxItem>
              )}
              {/* Additive verbs, only while some other filter is on — the
                  menu twin of ⇧-click / ⇧⌥-click. */}
              {inOtherFilter && (
                <CtxItem icon={Filter} trailing={shiftClickHint} onSelect={() => axis.toggle(false)}>
                  Add to filter
                </CtxItem>
              )}
              {term?.exclude ? (
                <CtxItem icon={FilterX} onSelect={() => (sole ? axis.set(null) : axis.toggle(true))}>
                  Stop hiding
                </CtxItem>
              ) : (
                <CtxItem icon={EyeOff} trailing={altClickHint} onSelect={() => axis.set(axis.id, true)}>
                  Hide this {axis.noun}
                </CtxItem>
              )}
              {inOtherFilter && (
                <CtxItem icon={EyeOff} trailing={shiftAltClickHint} onSelect={() => axis.toggle(true)}>
                  Also hide this {axis.noun}
                </CtxItem>
              )}
              {p.kind === "project" && workProjectIdOfChipKey(p.name) && (
                <>
                  <CtxSeparator />
                  <CtxItem icon={ChevronRight} onSelect={() => router.push(`/projects/${s.projects[workProjectIdOfChipKey(p.name)!]?.short_id || workProjectIdOfChipKey(p.name)}`)}>
                    Open project
                  </CtxItem>
                </>
              )}
              {p.kind === "label" && (
                <>
                  <CtxSeparator />
                  <CtxItem danger icon={Trash2} onSelect={() => performDeleteLabel(p.bucket)}>
                    Delete label
                  </CtxItem>
                </>
              )}
            </>
          );
        }}
      </ContextMenu>
    </div>
  );
}
