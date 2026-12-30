// Workbenches: the workspace arrangement as a NAMED, switchable thing.
//
// The insight behind these (see the "Workbenches" product direction): you never
// want "a doc beside a session", you want to BE reviewing, or BE triaging. So
// the arrangement is a property of the activity — designed once, given a name,
// and switched wholesale — instead of something you re-assemble by hand out of
// pins, closes and drags before every task.
//
// A workbench is a snapshot of the ENTIRE chrome: every slot's occupant kind,
// presentation and size, plus zen mode, the session panel's whole filter, the
// sidebar sections pinned open or closed, every page's view (WORKBENCH_VIEW_KEYS:
// grouping, sort, filters and folds), and (optionally) the surface it belongs
// on. Applying one restores all of it atomically. Contents stay re-derived — the same rule the ambient workspace
// persistence follows: a snapshot records that the context edge shows comments,
// never WHICH conversation's comments.
//
// Pure functions over WorkspaceState, like store/workspace.ts; inboxStore
// actions are thin wrappers. Saved workbenches persist as saved_views rows
// (page: "workspace"), so naming/sharing/deleting reuses that whole pipeline.
// There are no shipped presets: every workbench starts as "save what I have
// now", and is adjusted the same way — arrange, then update it in place.

import { sameFilterTerms } from "../lib/inboxViewHistory";
import { chipBucketFilters, chipProjectFilters, type BucketFilterTerm, type ChipFilterFields, type ProjectFilterTerm } from "./filterTerms";
import { countLeaves, leavesOf, type StageNode } from "./stageSplit";
import { addressedView, isDecisionsPath, shownPrefs } from "../lib/decisions/decisionRows";
import { VIEW_ID_KEY } from "../lib/savedViews";
import {
  SLOT_IDS,
  NAV_PANE,
  SESSION_LIST_PANE,
  TERMINAL_PANE,
  type Pane,
  type PaneKind,
  type Presentation,
  type SlotId,
  type WorkspaceState,
} from "./workspace";

/**
 * What a snapshot says occupies a slot:
 *  - a restorable PaneKind ("nav", "sessionList", "terminal", "page",
 *    "comments") — apply re-creates the pane, re-deriving any subject;
 *  - "empty"   — the slot is explicitly vacant (apply clears it);
 *  - "subject" — a subject pane (a conversation, a detail) was there. Apply
 *    keeps whatever subject currently occupies the slot rather than conjuring
 *    one: the ARRANGEMENT (presentation, size) is the preference, the subject
 *    is where you are now.
 */
export type WorkbenchOccupant = PaneKind | "empty" | "subject";

export type WorkbenchSlot = {
  pane: WorkbenchOccupant;
  presentation: Presentation;
  size?: number;
};

/**
 * The session panel's filter, as a snapshot records it: every term on both
 * axes (store/filterTerms), each with its polarity. Triaging a single label is
 * a different activity from triaging everything, so the filter belongs to the
 * workbench alongside the panes.
 */
export type WorkbenchFilter = {
  /** id AND name: buckets are per-user today, so a shared layout resolves by
   *  id first, then by name against the applier's own labels. */
  labels?: Array<{ id: string; name: string; exclude: boolean }>;
  /** Workspace, project, machine, priority and folder terms (projectAxisNoun). */
  projects?: ProjectFilterTerm[];
  /** Saves from before the lists held one head term in these instead. */
  bucket?: { id: string; name: string };
  project?: { name: string; path: string | null };
  exclude?: boolean;
};

/**
 * The view prefs a layout carries (clientState.ui keys): how each page's list
 * is grouped, sorted, filtered and folded, and which of its own panels show.
 * Left out on purpose: settings about the person rather than the view (theme,
 * style, simple view, badges, sounds, the diff's split mode), and data a page
 * owns (the inbox's manual order, the session map's piles, the org chart's
 * placed cards, a sheet tab's own filters). Keys outside ClientUI count too:
 * store/__tests__/workbenchViewKeys.guard.test.ts finds every *_view, *_sort,
 * *_filters and *_group key the app writes and fails on one in neither list.
 */
export const WORKBENCH_VIEW_KEYS = [
  // The inbox session list: Group, Sort, folds, the filter menu's scope and
  // old sessions, the view menu's card rows, and what an empty inbox shows.
  "inbox_group", "inbox_sort", "inbox_sort_oldest_first", "inbox_no_project", "inbox_view_mode", "inbox_flat_view",
  "inbox_folds", "inbox_scope", "inbox_show_old", "card_bars", "subagent_rows", "subagent_filter", "inbox_home",
  // Each page's own toolbar.
  "priorities_view", "task_view", "doc_view", "plan_view", "decision_view", "session_map_view",
  "org_view", "org_expand_all", "org_panel", "pages_view", "pages_sort", "people_view", "threads_include_sessions",
  "calls_list_open", "activity_view",
  // Deploys' and Prompts' last filters (lib/rememberedFilters), one bag by page.
  "page_filters",
] as const;
const VIEW_KEYS: ReadonlySet<string> = new Set(WORKBENCH_VIEW_KEYS);

/** The view prefs as a snapshot records them: every key, null for one never
 *  set, so applying resets it to its default rather than keeping what is up. */
export function captureViews(ui: Record<string, unknown> | undefined): Record<string, unknown> {
  return Object.fromEntries(WORKBENCH_VIEW_KEYS.map((k) => [k, ui?.[k] ?? null]));
}

/** The views on screen, for a save or an update. The Decisions page takes its
 *  tab from its address and opens on Mine without one, so the view it was last
 *  left on is not what it shows: its view is read from the page as it stands in
 *  the active tab (the focused pane first, then any other), else as it would
 *  open. */
export function viewsOnScreen(ui: Record<string, unknown> | undefined, tab: { path?: string; layout?: StageNode | null } | undefined): Record<string, unknown> {
  const views = captureViews(ui);
  const at = [tab?.path ?? "", ...leavesOf(tab?.layout).map((l) => l.path)].find((p) => isDecisionsPath(pathOnly(p)));
  const shown = shownPrefs(addressedView(at ?? ""), ui?.decision_view as Record<string, string> | undefined, VIEW_ID_KEY);
  return { ...views, decision_view: Object.keys(shown).length > 0 ? shown : null };
}

/** The view prefs a snapshot sets: only keys still in WORKBENCH_VIEW_KEYS, and
 *  none for a save from before views rode (beyond the priorities view, which
 *  rode alone for a day). Absent keys are left as they are. */
export function snapshotViews(snap: WorkbenchSnapshot): Record<string, unknown> {
  const views = snap.views ?? (snap.priorities ? { priorities_view: snap.priorities } : {});
  return Object.fromEntries(Object.entries(views).filter(([k]) => VIEW_KEYS.has(k)));
}

/** Just enough of the store's bucket map to resolve a snapshot's label by name. */
export type BucketNames = Record<string, { name?: string } | undefined>;

export type WorkbenchSnapshot = {
  /** The surface this arrangement belongs on ("/inbox", "/tasks"…). Applying a
   *  workbench navigates there — the activity includes where you are. */
  path?: string;
  /** The workspace this layout opens in: a team's id, or null for the person's
   *  own. Absent = a save from before layouts recorded one, whose row's team_id
   *  says instead. Read it through workbenchWorkspace (lib/workbenchList). */
  workspace?: string | null;
  /** Zen hides the whole chrome; it is part of the arrangement like any rail. */
  zen?: boolean;
  /** Absent = no filter was live. A workbench is the WHOLE view, so applying
   *  one without a filter clears whatever filter is up — including for the
   *  older saves that predate this field. */
  filter?: WorkbenchFilter;
  /** The sidebar sections the user pinned open or closed (the chevrons), by
   *  section key. A pin outranks the route default, so it is part of the
   *  arrangement like a rail's width. Absent = nothing pinned; applying such a
   *  snapshot drops the live pins and hands every section back to its route
   *  default, the same rule the chip follows. */
  navSections?: Record<string, boolean>;
  /** Every page's view as the user left it (captureViews over
   *  WORKBENCH_VIEW_KEYS). Applying one replaces each key it names, a null
   *  resetting it to the default; a key it never recorded (a save from before
   *  the key joined) is left alone rather than wiped. */
  views?: Record<string, unknown>;
  /** Saves from one day before `views`: the priorities view alone. */
  priorities?: Record<string, unknown>;
  /** The stage's panes (captureStage): a split, each pane's page, place,
   *  width and pin; null = one pane. Absent = a save from before panes rode,
   *  which leaves the stage as it is and takes a split it finds there as its
   *  own (lib/workbenchSwitch). */
  stage?: StageNode | null;
  slots: Partial<Record<SlotId, WorkbenchSlot>>;
};

/** Kinds a snapshot can re-create. "comments" is here even though it names a
 *  subject: the subject (which conversation) is re-derived at apply time. */
const RESTORABLE_KINDS: ReadonlySet<PaneKind> = new Set<PaneKind>([
  "nav",
  "page",
  "sessionList",
  "terminal",
  "comments",
]);

/** Kinds whose apply can legitimately produce nothing (no subject on screen,
 *  no terminal on this device) — matching excuses their absence. */
const MAY_FAIL_TO_MATERIALIZE: ReadonlySet<PaneKind> = new Set<PaneKind>(["comments", "terminal"]);

function occupantOf(pane: Pane | null): WorkbenchOccupant {
  if (!pane) return "empty";
  return RESTORABLE_KINDS.has(pane.kind) ? pane.kind : "subject";
}

/** The current chrome, in full — every slot, zen, the surface and the chip. */
export function captureWorkbench(
  ws: WorkspaceState,
  opts?: { zen?: boolean; path?: string; workspace?: string | null; filter?: WorkbenchFilter; navSections?: Record<string, boolean>; views?: Record<string, unknown>; stage?: StageNode | null },
): WorkbenchSnapshot {
  const slots: Partial<Record<SlotId, WorkbenchSlot>> = {};
  for (const id of SLOT_IDS) {
    const s = ws[id];
    slots[id] = { pane: occupantOf(s.pane), presentation: s.presentation, size: s.size };
  }
  const navSections = opts?.navSections;
  return {
    path: opts?.path,
    ...(opts?.workspace !== undefined ? { workspace: opts.workspace } : {}),
    zen: opts?.zen ?? false,
    filter: opts?.filter,
    // An empty pin bag is the same as none — don't grow every snapshot a {}.
    navSections: navSections && Object.keys(navSections).length ? { ...navSections } : undefined,
    views: opts?.views ? { ...opts.views } : undefined,
    ...(opts?.stage !== undefined ? { stage: opts.stage } : {}),
    slots,
  };
}

/** Pages that read their view from the address while it names one:
 *  usePriorityFiltersState on /priorities, useTaskUrlState on /tasks,
 *  useDecisionView on /decisions, useActivityView on its two tabs,
 *  useRememberedFilters on /deploys, /prompts and /changes. */
export const ADDRESS_VIEW_PAGES: ReadonlySet<string> = new Set(["/priorities", "/tasks", "/decisions", "/team/activity", "/feed", "/deploys", "/prompts", "/changes"]);
export const pathOnly = (path: string) => path.split(/[?#]/)[0];

/** A split stage as a layout keeps it, or null for one pane. A view page and
 *  the inbox are kept at their bare address: the view rides `views`, and the
 *  conversation open in the inbox is the moment's, not the layout's. */
export function captureStage(layout: StageNode | null | undefined): StageNode | null {
  if (!layout || countLeaves(layout) <= 1) return null;
  const keep = (n: StageNode): StageNode => {
    if (n.type === "split") return { ...n, children: n.children.map(keep), sizes: [...n.sizes] };
    const page = pathOnly(n.path);
    return { ...n, path: ADDRESS_VIEW_PAGES.has(page) || page === "/inbox" ? page : n.path };
  };
  return keep(layout);
}

/** The panel's live filter in snapshot form, every term on both axes, or
 *  undefined when none is up — a layout saved unfiltered carries no filter. */
export function chipFilterOf(s: ChipFilterFields & { buckets?: BucketNames }): WorkbenchFilter | undefined {
  const labels = chipBucketFilters(s).map((t) => ({ id: t.id, name: s.buckets?.[t.id]?.name ?? "", exclude: !!t.exclude }));
  const projects = chipProjectFilters(s).map((t) => ({ id: t.id, path: t.path ?? null, exclude: !!t.exclude }));
  if (!labels.length && !projects.length) return undefined;
  return { ...(labels.length ? { labels } : {}), ...(projects.length ? { projects } : {}) };
}

/**
 * A snapshot's filter as it applies HERE: the term lists the store writes
 * (writeBucketTerms / writeProjectTerms). A label resolves by id first, then
 * by name (a shared layout names a label this user has under a different id),
 * and is DROPPED when neither hits: filtering by a label you don't have would
 * silently empty the panel.
 */
export function resolveWorkbenchFilter(
  filter: WorkbenchFilter | undefined,
  buckets: BucketNames,
): { labels: BucketFilterTerm[]; projects: ProjectFilterTerm[] } {
  const exclude = !!filter?.exclude;
  const wantLabels = filter?.labels ?? (filter?.bucket ? [{ ...filter.bucket, exclude }] : []);
  const wantProjects = filter?.projects ?? (filter?.project && !filter.bucket ? [{ id: filter.project.name, path: filter.project.path, exclude }] : []);
  const labels: BucketFilterTerm[] = [];
  for (const want of wantLabels) {
    const id = buckets[want.id] ? want.id : Object.keys(buckets).find((b) => buckets[b]?.name === want.name);
    if (id && !labels.some((t) => t.id === id)) labels.push({ id, exclude: !!want.exclude });
  }
  return { labels, projects: wantProjects.map((t) => ({ id: t.id, path: t.path ?? null, exclude: !!t.exclude })) };
}

export type ApplyContext = {
  /** The conversation whose comments the context edge would show. */
  conversationId?: string | null;
  /** Whether this device can host a terminal (a phone cannot). */
  allowTerminal?: boolean;
};

function paneFor(kind: PaneKind, ctx: ApplyContext): Pane | null {
  switch (kind) {
    case "nav": return NAV_PANE;
    case "page": return { kind: "page" };
    case "sessionList": return SESSION_LIST_PANE;
    case "terminal": return ctx.allowTerminal === false ? null : TERMINAL_PANE;
    // Comments without a conversation on screen is nothing to show — the slot
    // stays empty rather than opening a rail with no subject.
    case "comments": return ctx.conversationId ? { kind: "comments", ref: ctx.conversationId } : null;
    default: return null;
  }
}

/**
 * Restore a snapshot wholesale. Every slot the snapshot names is set — pane,
 * presentation and size — and every sticky dismissal is cleared: applying a
 * workbench is the most explicit arrangement gesture there is, so no earlier
 * hand-close outranks it. Slots the snapshot doesn't mention keep their state
 * (only snapshots from older saves omit slots). `primary` always keeps the
 * page: the route owns the stage's contents.
 */
export function applyWorkbench(
  ws: WorkspaceState,
  snap: WorkbenchSnapshot,
  ctx: ApplyContext = {},
): WorkspaceState {
  const next: WorkspaceState = { ...ws };
  for (const id of SLOT_IDS) {
    // The secondary slot is no longer an arrangement anyone declares: its one
    // remaining use is the fleet board's transient drill-in, owned by the
    // board. Old saves pinned companions here; applying that snapshot today
    // would strand a pane in a slot nothing renders.
    if (id === "secondary") continue;
    const want = snap.slots[id];
    if (!want) continue;
    const cur = next[id];
    const pane =
      id === "primary" ? { kind: "page" as const }
      : want.pane === "subject" ? cur.pane
      : want.pane === "empty" ? null
      : paneFor(want.pane, ctx);
    next[id] = {
      pane,
      presentation: want.presentation,
      // A snapshot without a size for this slot leaves the current one alone —
      // sizes are always worth keeping over resetting.
      size: want.size ?? cur.size,
      userClosed: null,
    };
  }
  return next;
}

/** Is the live filter the one this snapshot says? All of a layout the phone
 *  can drift from, and the filter half of matchesWorkbench. */
export function matchesWorkbenchFilter(
  snap: WorkbenchSnapshot,
  opts?: { filter?: WorkbenchFilter; buckets?: BucketNames; inboxScope?: "mine" | "team" },
): boolean {
  // Team's sessions is part of the filter too. Older layouts that never
  // recorded scope leave it alone on apply, so it cannot make them drift.
  if (snap.views && "inbox_scope" in snap.views
    && (snap.views.inbox_scope ?? "mine") !== (opts?.inboxScope ?? "mine")) return false;
  // Both sides go through the same resolution, so a shared layout whose label
  // resolves by name still counts as the one you are in — and a chip you change
  // by hand is drift, exactly what the update affordance exists to surface.
  const buckets = opts?.buckets ?? {};
  const wantFilter = resolveWorkbenchFilter(snap.filter, buckets);
  const haveFilter = resolveWorkbenchFilter(opts?.filter, buckets);
  return sameFilterTerms(wantFilter.labels, haveFilter.labels) && sameFilterTerms(wantFilter.projects, haveFilter.projects);
}

/**
 * Is the live chrome still arranged the way this snapshot says? Compares what
 * occupies each slot, how it presents, and the filter; sizes, sidebar
 * section pins, other page views and subjects are ignored — a pixel of drag, a
 * chevron, a folded heading or a different conversation doesn't deselect the
 * activity.
 */
export function matchesWorkbench(
  ws: WorkspaceState,
  snap: WorkbenchSnapshot,
  opts?: { zen?: boolean; filter?: WorkbenchFilter; buckets?: BucketNames; inboxScope?: "mine" | "team" },
): boolean {
  if ((snap.zen ?? false) !== (opts?.zen ?? false)) return false;
  if (!matchesWorkbenchFilter(snap, opts)) return false;
  for (const id of SLOT_IDS) {
    // Ignored on apply (see applyWorkbench), so ignored here too — an old
    // save's pinned companion must not keep a workbench from ever matching.
    if (id === "secondary") continue;
    const want = snap.slots[id];
    if (!want) continue;
    const cur = ws[id];
    if (want.presentation !== cur.presentation) return false;
    if (want.pane === "subject") continue;
    const have = occupantOf(cur.pane);
    if (want.pane === have) continue;
    // A kind that could not materialize (comments with no conversation on
    // screen, terminal on a phone) leaves the slot empty; that still counts as
    // this workbench — the arrangement is right, the subject merely absent.
    // A slot the user CLOSED is different: userClosed marks the dismissal, and
    // a hand-close is exactly the drift the update affordance must surface.
    if (have === "empty" && !cur.userClosed && MAY_FAIL_TO_MATERIALIZE.has(want.pane as PaneKind)) continue;
    return false;
  }
  return true;
}

