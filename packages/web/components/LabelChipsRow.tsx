"use client";

import { useCallback, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { showUndoToast } from "../store/undoStack";
import { undoAsOne } from "../store/undoActions";
import { Plus, X, Filter, FilterX, EyeOff, Trash2, ChevronRight } from "lucide-react";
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
import { axisKeyShowsCount, projectAxisNoun, workProjectIdOfChipKey, workspaceMenuKeys } from "../store/workProjects";
import { useProjectAxisLabel } from "../hooks/useProjectAxisLabel";
import { LabelChipsPopover } from "./LabelChipsPopover";
import type { FolderActivity } from "../lib/railFolderFilter";
import { priorityMenuRows } from "../store/priorityChips";
import { useRouter } from "next/navigation";
import { getLabelColor } from "../lib/labelColors";
import { OWNS_MODIFIER_CLICK } from "../lib/openIntent";
import { ContextMenu, useContextMenu, CtxItem, CtxHeader, CtxSeparator } from "./ui/context-menu";
import { KeyCap } from "./KeyboardShortcutsHelp";
import { isMac } from "../shortcuts";
import { useMountEffect } from "../hooks/useMountEffect";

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
    st => st.projects,
    st => st.teams,
    st => st.currentUser?._id,
    st => st.activeBucketFilter,
    st => st.activeProjectFilter,
    st => st.bucketFilterExclude, st => st.projectFilterExclude,
    st => st.extraBucketFilters,
    st => st.activeProjectPath,
    st => st.extraProjectFilters,
  ]);
  const visibleBuckets = useMemo(() => sortLabels(s.buckets), [s.buckets]);
  const router = useRouter();
  const chipLabel = useProjectAxisLabel();
  const workProjects = useMemo(() => projectCounts.filter(([name]) => workProjectIdOfChipKey(name)), [projectCounts]);
  const folders = useMemo(() => projectCounts.filter(([name]) => !workProjectIdOfChipKey(name)), [projectCounts]);
  const labelFilters = useMemo(
    () => chipBucketFilters(s),
    [s.activeBucketFilter, s.bucketFilterExclude, s.extraBucketFilters],
  );
  const projectFilters = useMemo(
    () => chipProjectFilters(s),
    [s.activeProjectFilter, s.activeProjectPath, s.projectFilterExclude, s.extraProjectFilters],
  );
  const priorityRows = useMemo(() => priorityMenuRows(priorityCounts, projectFilters), [priorityCounts, projectFilters]);
  // Every workspace the viewer belongs to (even one with 0 sessions), once there are two or one is filtered.
  const viewerId = s.currentUser?._id ? String(s.currentUser._id) : null;
  const workspaceRows = useMemo((): Array<[string, number]> => {
    const countMap = new Map(workspaceCounts);
    return workspaceMenuKeys(workspaceCounts, s.teams, viewerId, projectFilters).map((k) => [k, countMap.get(k) ?? 0]);
  }, [workspaceCounts, s.teams, viewerId, projectFilters]);
  // The row's project-axis chips: folders and projects. Machines, Top N and
  // workspaces live in the popover; one joins the row only while it is in the
  // filter, so the filter stays visible with the popover closed.
  const axisChips = useMemo(
    () => [...projectCounts, ...[...machineCounts, ...priorityRows, ...workspaceRows].filter(([name]) => projectFilters.some((t) => t.id === name))],
    [projectCounts, machineCounts, priorityRows, workspaceRows, projectFilters],
  );
  const popoverOnlyCount = [...machineCounts, ...priorityRows, ...workspaceRows].filter(([name]) => !projectFilters.some((t) => t.id === name)).length;

  const clickHint = (...mods: string[]) => (
    <span className="flex items-center gap-[3px]">
      {mods.map((m) => <KeyCap key={m} size="xs">{m}</KeyCap>)}
      <KeyCap size="xs">click</KeyCap>
    </span>
  );
  const altClickHint = clickHint(isMac ? "⌥" : "Alt");
  const shiftClickHint = clickHint("⇧");
  const shiftAltClickHint = clickHint("⇧", isMac ? "⌥" : "Alt");

  const [freshLabelIds, setFreshLabelIds] = useState<Set<string>>(() => new Set());

  const rowBucketIds = useMemo(() => {
    const ids = new Set<string>();
    for (const b of visibleBuckets) {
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
    const filters = chipBucketFilters(store);
    const term = filters.find((t) => t.id === bucket._id);
    if (term) {
      if (filters.length === 1) store.setActiveBucketFilter(null);
      else store.toggleBucketFilterTerm(bucket._id, term.exclude);
    }
    store.updateBucket(bucket._id, { archived_at: Date.now() });
    showUndoToast(`Deleted label "${bucket.name}"`);
  }, []);
  const deleteLabel = useCallback((bucket: BucketItem) => (e: React.MouseEvent) => {
    e.stopPropagation();
    performDeleteLabel(bucket);
  }, [performDeleteLabel]);

  const ctxMenu = useContextMenu<ChipCtxPayload>();

  // ── Label drag-reorder ───────────────────────────────────────────────────
  const [draggingLabelId, setDraggingLabelId] = useState<string | null>(null);
  const [rowHint, setRowHint] = useState<{ index: number; x: number } | null>(null);
  const [dragOverBucketId, setDragOverBucketId] = useState<string | null>(null);

  const clearDragState = useCallback(() => {
    setDraggingLabelId(null);
    setRowHint(null);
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

  const hiddenCount = hiddenKeys.size;
  const hiddenLabelTerms = labelFilters.filter((t) => hiddenKeys.has(`label:${t.id}`));
  const hiddenProjectTerms = projectFilters.filter((t) => hiddenKeys.has(`project:${t.id}`));

  const peekKey = useMemo(() => {
    const ordered: string[] = [];
    for (const b of visibleBuckets) if (rowBucketIds.has(b._id)) ordered.push(`label:${b._id}`);
    ordered.push("create");
    for (const [name] of axisChips) ordered.push(`project:${name}`);
    const first = ordered.find((k) => hiddenKeys.has(k));
    if (!first || first === "create") return null;
    if (labelFilters.some((t) => first === `label:${t.id}`) || projectFilters.some((t) => first === `project:${t.id}`)) return null;
    return first;
  }, [visibleBuckets, rowBucketIds, axisChips, hiddenKeys, labelFilters, projectFilters]);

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

  const chipShift = (labelIndex: number): React.CSSProperties => ({
    transform: rowHint && labelIndex >= rowHint.index ? `translateX(${REORDER_GAP}px)` : undefined,
    transition: "transform 150ms ease",
  });

  // ── Overflow popover ─────────────────────────────────────────────────────
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [emptyOpen, setEmptyOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const pillRef = useRef<HTMLButtonElement | null>(null);
  const closePopover = useCallback(() => setPopoverOpen(false), []);

  const filterChipTitle = (name: string, excluded: boolean, sole: boolean) =>
    excluded
      ? sole ? `Hiding "${name}" — click to clear` : `Hiding "${name}" — click to focus only it`
      : sole ? `Filtering to "${name}" — click to clear` : `In filter — click to focus only "${name}"`;

  const totalFilters = labelFilters.length + projectFilters.length;
  const labelChip = (bucket: BucketItem, index: number) => {
    const bc = getLabelColor(bucket.name);
    const term = labelFilters.find((t) => t.id === bucket._id);
    const active = !!term;
    const excluded = !!term?.exclude;
    const sole = active && totalFilters === 1;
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
        <span className={`w-1.5 flex-shrink-0 ${excluded ? "h-[2px] rounded-full bg-current" : `h-1.5 rounded-[2px] ${bc.dot}`} ${active ? "" : "opacity-50"}`} />
        <span className="inline-grid">
          <span aria-hidden className="invisible font-medium col-start-1 row-start-1">{bucket.name}</span>
          <span className={`col-start-1 row-start-1 ${active ? "font-medium" : ""} ${excluded ? "opacity-75" : ""}`}>{bucket.name}</span>
        </span>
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
    <div ref={anchorRef} data-sv-label-chips {...OWNS_MODIFIER_CLICK} className="relative flex-1 min-w-0 flex items-center gap-1">
      <div className="flex-1 min-w-0 flex items-center gap-1 overflow-hidden">
        <div
          ref={rowRef}
          className="flex flex-1 gap-1 overflow-hidden min-w-0 items-center"
          style={peekKey ? {
            WebkitMaskImage: "linear-gradient(to right, #000 calc(100% - 28px), transparent 100%)",
            maskImage: "linear-gradient(to right, #000 calc(100% - 28px), transparent 100%)",
          } : undefined}
          onDragOver={rowDragOver}
          onDragLeave={rowDragLeave}
          onDrop={rowDrop}
        >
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
            const sole = active && totalFilters === 1;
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

        {rowHint && (
          <div
            className="absolute top-[3px] bottom-[3px] w-[2px] rounded-full bg-sol-cyan pointer-events-none"
            style={{ left: rowHint.x }}
          />
        )}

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
              title={filterChipTitle(bucket.name, excluded, totalFilters === 1)}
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
              title={filterChipTitle(label, excluded, totalFilters === 1)}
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
            if (
              e.dataTransfer.types.includes("codecast/session-id") ||
              e.dataTransfer.types.includes("codecast/label-id")
            ) {
              e.preventDefault();
              setPopoverOpen(true);
              setEmptyOpen(true);
            }
          }}
          title={`${hiddenCount + zeroHiddenCount + popoverOnlyCount} more: every workspace, project, folder, machine, priority and label`}
          className="flex-shrink-0 px-1.5 py-0.5 rounded-full text-meta tabular-nums transition-colors border border-sol-border/50 bg-sol-bg/70 text-sol-text-dim modern:text-sol-text-muted hover:text-sol-text hover:border-sol-border modern:h-6 modern:rounded-control modern:px-2 modern:py-0 modern:border-sol-border modern:bg-sol-card modern:hover:bg-sol-bg-alt"
        >
          +{hiddenCount + zeroHiddenCount + popoverOnlyCount}
        </button>
      )}

      <LabelChipsPopover
        open={popoverOpen}
        onClose={closePopover}
        emptyOpen={emptyOpen}
        onEmptyOpenChange={setEmptyOpen}
        pillRef={pillRef}
        anchorRef={anchorRef}
        sections={[["Workspaces", workspaceRows], ["Projects", workProjects], ["Folders", folders], ["Machines", machineCounts], ["Priorities", priorityRows]]}
        projectActivity={projectActivity}
        chipLabel={chipLabel}
        projectFilters={projectFilters}
        projectPathByName={projectPathByName}
        visibleBuckets={visibleBuckets}
        rowBucketIds={rowBucketIds}
        zeroHiddenCount={zeroHiddenCount}
        bucketCounts={bucketCounts}
        labelFilters={labelFilters}
        draggingLabelId={draggingLabelId}
        setDraggingLabelId={setDraggingLabelId}
        dragOverBucketId={dragOverBucketId}
        setDragOverBucketId={setDragOverBucketId}
        applyReorder={applyReorder}
        clearDragState={clearDragState}
        dropSessionOnLabel={dropSessionOnLabel}
        deleteLabel={deleteLabel}
        newLabelName={newLabelName}
        setNewLabelName={setNewLabelName}
        commitNewLabel={commitNewLabel}
        onLabelContextMenu={(e, bucket) => ctxMenu.open(e, { kind: "label", bucket })}
        onProjectContextMenu={(e, name) => ctxMenu.open(e, { kind: "project", name })}
      />

      <ContextMenu state={ctxMenu}>
        {(p) => {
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
