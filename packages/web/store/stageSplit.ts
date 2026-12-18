// Stage splits: a tab's content as a TREE of panes instead of one path.
//
// A tab normally shows one route (AppTab.path). Dropping a second surface onto
// the stage grows the tab a `layout`: a tree of row/col branches whose leaves
// each hold a route path. One leaf is FOCUSED, and the invariant the whole
// shell leans on is `tab.path === focused leaf's path` — every consumer of a
// tab's path (sidebar highlight, breadcrumbs, URL sync, titles, stamping)
// keeps working without knowing splits exist. A tab with no `layout` is
// exactly today's single-path tab, so every persisted tab stays valid.
//
// Pure functions only — the store's actions are thin wrappers, and the drag
// preview calls the same ops on a hypothetical tree, so the preview and the
// real layout can never disagree. A leaf's path is persisted with its tab, so
// it takes the storable spelling (lib/tabSafePath) like the tab's own.

import { tabSafePath } from "../lib/tabSafePath";
import { directConversationId } from "../lib/desktopHandoff";

export type SplitDir = "row" | "col";
export type SplitEdge = "left" | "right" | "top" | "bottom";

/** `pinned`: the pane stays put; what is opened goes beside it (lib/stage). */
export type StageLeaf = { type: "leaf"; id: string; path: string; pinned?: boolean };
export type StageBranch = {
  type: "split";
  id: string;
  dir: SplitDir;
  children: StageNode[];
  /** Percent of this branch per child; kept summing to ~100. */
  sizes: number[];
};
export type StageNode = StageLeaf | StageBranch;

/** Panes stop being useful smaller than this; the cap is a product choice
 *  (a 2x2 grid), not a technical limit. */
export const MAX_STAGE_LEAVES = 4;

let idCounter = 0;
export function newLeafId(): string {
  // Time + counter: unique across a session, stable to persist.
  return `sl_${Date.now().toString(36)}_${(idCounter++).toString(36)}`;
}

/** The leaf a plain tab's content becomes when the tab first splits. The
 *  solo stage renders the plain tab under this same id (lib/stage
 *  stageRenderLayout), so the first split keeps the cell — and the page in
 *  it — instead of remounting it into a new one. */
export function seedLeafId(tabId: string): string {
  return `sl_seed_${tabId}`;
}

export function leafNode(path: string, id?: string): StageLeaf {
  return { type: "leaf", id: id ?? newLeafId(), path: tabSafePath(path) };
}

export function leavesOf(root: StageNode | null | undefined): StageLeaf[] {
  if (!root) return [];
  if (root.type === "leaf") return [root];
  return root.children.flatMap(leavesOf);
}

export function countLeaves(root: StageNode | null | undefined): number {
  return leavesOf(root).length;
}

export function findLeaf(root: StageNode | null | undefined, id: string): StageLeaf | null {
  if (!root) return null;
  if (root.type === "leaf") return root.id === id ? root : null;
  for (const c of root.children) {
    const hit = findLeaf(c, id);
    if (hit) return hit;
  }
  return null;
}

/** Move a split tab's focus to `leafId`, remembering the pane it left so a
 *  close can hand focus back to it (inboxStore stageCloseLeaf). */
export function focusStageLeaf(
  tab: { focusedLeafId?: string; focusTrail?: string[] },
  leafId: string,
): { focusedLeafId: string; focusTrail?: string[] } {
  const from = tab.focusedLeafId;
  if (!from || from === leafId) return { focusedLeafId: leafId, focusTrail: tab.focusTrail };
  const rest = (tab.focusTrail ?? []).filter((id) => id !== from && id !== leafId);
  return { focusedLeafId: leafId, focusTrail: [from, ...rest].slice(0, MAX_STAGE_LEAVES * 2) };
}

/** A navigation to `id` (a notification, a link) with a session pane focused
 *  (`/conversation/<x>`, an unpinned split leaf) moves focus to where `id`
 *  shows: left alone, the store and the URL moved while the pane kept its old
 *  session. Navigation alone calls this; a close or a cleared selection leaves
 *  a pane on its own session. Like lib/stage showInPane, it never doubles a
 *  session or drops the one being read: a pane already showing `id` takes the
 *  focus; else an unpinned inbox leaf does, since it draws the current session
 *  (its `?s=` moves along, and it loads a row the store lacks); else the
 *  focused pane re-points, taking the inbox spelling for a session the store
 *  lacks (only the inbox loads one by id, through pendingNavigateId). Returns
 *  `tabs` itself when nothing moves, so the caller's write is a no-op. */
export function followSessionPane<T extends { id: string; path: string; layout?: StageNode; focusedLeafId?: string; focusTrail?: string[] }>(
  tabs: T[],
  activeTabId: string | null,
  id: string,
  cached: boolean,
): T[] {
  const tab = tabs.find((t) => t.id === activeTabId);
  const shown = tab && paneSession(tab.path);
  if (!tab || !shown || shown === id || !tab.layout || !tab.focusedLeafId) return tabs;
  if (findLeaf(tab.layout, tab.focusedLeafId)?.pinned) return tabs;
  const leaves = leavesOf(tab.layout);
  const existing = leaves.find((l) => paneSession(l.path) === id);
  const inbox = existing ? undefined : leaves.find((l) => !l.pinned && l.path.split("?")[0] === "/inbox");
  const leafId = (existing ?? inbox)?.id ?? tab.focusedLeafId;
  const path = existing?.path ?? sessionLeafPath(id, cached && !inbox);
  const layout = existing ? tab.layout : setLeafPath(tab.layout, leafId, path);
  return tabs.map((t) => (t === tab ? { ...tab, path, layout, ...focusStageLeaf(tab, leafId) } : t));
}

/** A session opened from inside the focused session pane (its fork) takes
 *  that pane, pinned or not: the gesture was made there. Moving only the
 *  window's current session left the pane on the parent, whose transcript is
 *  the fork's up to the fork point, so the next message went to the parent
 *  (Dec 15). The pane keeps its own spelling, stub id and all (stubPaneSession),
 *  so it stays a session pane with its pin: an inbox leaf would draw the
 *  window's pointer instead. Returns `tabs` itself when the focused pane is no
 *  session pane. */
export function openInFocusedSessionPane<T extends { id: string; path: string; layout?: StageNode; focusedLeafId?: string }>(
  tabs: T[],
  activeTabId: string | null,
  id: string,
): T[] {
  const tab = tabs.find((t) => t.id === activeTabId);
  const shown = tab && paneSession(tab.path);
  if (!tab || !shown || shown === id || !tab.layout || !tab.focusedLeafId) return tabs;
  const path = `/conversation/${id}`;
  return tabs.map((t) => (t === tab ? { ...tab, path, layout: setLeafPath(tab.layout!, tab.focusedLeafId!, path) } : t));
}

/** A stub's server id lands (inboxStore rekeyId): a pane drawing the stub
 *  (a fork opened in the pane it was made in) follows it, or it is left on
 *  an id no row answers. */
export function rekeySessionLeaves(root: StageNode, oldId: string, newId: string): StageNode {
  let next = root;
  for (const leaf of leavesOf(root)) {
    if (leaf.path === `/inbox?s=${oldId}`) next = setLeafPath(next, leaf.id, `/inbox?s=${newId}`);
    else if (leaf.path === `/conversation/${oldId}`) next = setLeafPath(next, leaf.id, `/conversation/${newId}`);
  }
  return next;
}

/** A tab follows a stub to its server id: its session, its panes and its path. */
export function rekeyTabSession(t: { sessionId?: string; path: string; layout?: StageNode }, oldId: string, newId: string): void {
  if (t.sessionId === oldId) t.sessionId = newId;
  if (t.layout) t.layout = rekeySessionLeaves(t.layout, oldId, newId);
  if (t.path === `/inbox?s=${oldId}`) t.path = `/inbox?s=${newId}`;
  else if (t.path === `/conversation/${oldId}`) t.path = `/conversation/${newId}`;
}

/** A failed fork's pane goes back to the parent it showed before the fork. */
export function returnStubPanes<T extends { path: string; layout?: StageNode }>(tabs: T[], stubId: string, parentId: string): T[] {
  return tabs.map((t) => {
    if (!t.layout || !leavesOf(t.layout).some((l) => l.path === `/conversation/${stubId}`)) return t;
    const path = t.path === `/conversation/${stubId}` ? `/conversation/${parentId}` : t.path;
    return { ...t, path, layout: rekeySessionLeaves(t.layout, stubId, parentId) };
  });
}

/** How a leaf spells a session: the pane form for a server id the store
 *  holds, else the inbox form. Only the inbox loads a row by id, and only it
 *  draws a local stub (a fork or new session before its server id lands). */
function sessionLeafPath(id: string, cached: boolean): string {
  const pane = `/conversation/${id}`;
  return tabSafePath(cached && directConversationId(pane) ? pane : `/inbox?s=${id}`);
}

/** A pane path's session, its `#msg-<id>` anchor allowed (lib/stage
 *  stageLeafSession, which this module cannot import: it imports the store). */
function paneSession(path: string): string | null {
  return directConversationId(path.split("#")[0]) ?? stubPaneSession(path);
}

/** Whether a pane of `tab` shows one of `ids` by its own address. Such a pane
 *  keeps showing it whatever the store's pointer says; an inbox pane
 *  (/inbox?s=) follows the pointer instead. */
export function tabShowsSession(tab: { path: string; layout?: StageNode | null } | undefined, ids: readonly string[]): boolean {
  if (!tab) return false;
  const paths = tab.layout ? leavesOf(tab.layout).map((l) => l.path) : [tab.path];
  return paths.some((p) => ids.includes(paneSession(p) ?? ""));
}

/** The local stub a pane names (`/conversation/<uuid>`, a fork opened in the
 *  pane it was made in) until rekeySessionLeaves gives it the server id. The
 *  stage draws it only while the store holds the row; anywhere else such a
 *  path is a page entry (lib/stage paneSessionId). */
export function stubPaneSession(path: string): string | null {
  return path.match(/^\/conversation\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/)?.[1] ?? null;
}

export function findBranch(root: StageNode | null | undefined, id: string): StageBranch | null {
  if (!root || root.type === "leaf") return null;
  if (root.id === id) return root;
  for (const c of root.children) {
    const hit = findBranch(c, id);
    if (hit) return hit;
  }
  return null;
}

function edgeDir(edge: SplitEdge): SplitDir {
  return edge === "left" || edge === "right" ? "row" : "col";
}

function edgeBefore(edge: SplitEdge): boolean {
  return edge === "left" || edge === "top";
}

function renormalize(sizes: number[]): number[] {
  const total = sizes.reduce((a, b) => a + b, 0);
  if (total <= 0) return sizes.map(() => 100 / sizes.length);
  return sizes.map((s) => (s / total) * 100);
}

/**
 * Collapse the tree to its canonical form: single-child branches hoist their
 * child, and a branch nested in a same-direction parent melts into it (its
 * children take a share of the slot it occupied). Canonical trees are what
 * every op returns, so depth stays bounded by the leaf cap.
 */
export function normalize(node: StageNode): StageNode {
  if (node.type === "leaf") return node;
  const children: StageNode[] = [];
  const sizes: number[] = [];
  node.children.forEach((rawChild, i) => {
    const child = normalize(rawChild);
    const share = node.sizes[i] ?? 100 / node.children.length;
    if (child.type === "split" && child.dir === node.dir) {
      // Same-direction nesting melts: the child's children split its share.
      child.children.forEach((gc, j) => {
        children.push(gc);
        sizes.push((share * (child.sizes[j] ?? 0)) / 100);
      });
    } else {
      children.push(child);
      sizes.push(share);
    }
  });
  if (children.length === 0) return node; // malformed; caller validates
  if (children.length === 1) return children[0];
  return { ...node, children, sizes: renormalize(sizes) };
}

/** Where a new leaf goes: beside an existing leaf, or along a whole stage edge. */
export type SplitTarget = { leafId: string } | "root";

/**
 * Insert a new leaf into the tree. Beside a leaf whose parent already runs in
 * the split's direction, the leaf's share is halved between the pair; anywhere
 * else the target wraps in a new two-child branch. Returns null when the
 * target leaf doesn't exist. Callers enforce MAX_STAGE_LEAVES.
 */
export function insertLeaf(
  root: StageNode,
  target: SplitTarget,
  edge: SplitEdge,
  path: string,
  id?: string,
): { root: StageNode; leafId: string } | null {
  return insertNode(root, target, edge, leafNode(path, id));
}

/**
 * Move an existing leaf to a new position in ONE tree operation. The leaf
 * keeps its identity (no remount) and the tree never passes through the
 * collapsed single-pane state — the trap where a two-pane rearrange rewrote
 * the stationary pane's path through the plain-tab conversion. Null when the
 * move is meaningless: unknown leaf, moving onto itself, or the only leaf.
 */
export function moveLeaf(
  root: StageNode,
  leafId: string,
  target: SplitTarget,
  edge: SplitEdge,
): StageNode | null {
  const leaf = findLeaf(root, leafId);
  if (!leaf) return null;
  if (target !== "root" && target.leafId === leafId) return null;
  const without = removeLeaf(root, leafId);
  if (!without) return null;
  const res = insertNode(without, target, edge, leaf);
  return res ? res.root : null;
}

function insertNode(
  root: StageNode,
  target: SplitTarget,
  edge: SplitEdge,
  fresh: StageLeaf,
): { root: StageNode; leafId: string } | null {
  const dir = edgeDir(edge);
  const before = edgeBefore(edge);

  if (target === "root") {
    if (root.type === "split" && root.dir === dir) {
      const share = 100 / (root.children.length + 1);
      const children = before ? [fresh, ...root.children] : [...root.children, fresh];
      const scaled = root.sizes.map((s) => s * (1 - share / 100));
      const sizes = before ? [share, ...scaled] : [...scaled, share];
      return { root: normalize({ ...root, children, sizes: renormalize(sizes) }), leafId: fresh.id };
    }
    // Wrapping a whole arrangement: the newcomer takes a modest share of a
    // multi-pane stage, an even half of a single pane.
    const share = root.type === "split" ? 32 : 50;
    const branch: StageBranch = {
      type: "split",
      id: newLeafId(),
      dir,
      children: before ? [fresh, root] : [root, fresh],
      sizes: before ? [share, 100 - share] : [100 - share, share],
    };
    return { root: normalize(branch), leafId: fresh.id };
  }

  const insert = (node: StageNode): StageNode | null => {
    if (node.type === "leaf") {
      if (node.id !== target.leafId) return null;
      const branch: StageBranch = {
        type: "split",
        id: newLeafId(),
        dir,
        children: before ? [fresh, node] : [node, fresh],
        sizes: [50, 50],
      };
      return branch;
    }
    for (let i = 0; i < node.children.length; i++) {
      const child = node.children[i];
      if (child.type === "leaf" && child.id === target.leafId && node.dir === dir) {
        // Parent already runs this way: the pair shares the leaf's slot.
        const half = (node.sizes[i] ?? 100 / node.children.length) / 2;
        const children = [...node.children];
        const sizes = [...node.sizes];
        children.splice(before ? i : i + 1, 0, fresh);
        sizes[i] = half;
        sizes.splice(before ? i : i + 1, 0, half);
        return { ...node, children, sizes };
      }
      const replaced = insert(child);
      if (replaced) {
        const children = [...node.children];
        children[i] = replaced;
        return { ...node, children };
      }
    }
    return null;
  };

  const next = insert(root);
  return next ? { root: normalize(next), leafId: fresh.id } : null;
}

/**
 * Remove a leaf. Its share flows back to its siblings proportionally; a branch
 * left with one child hoists it. Null when the last leaf was removed — the
 * caller drops the layout and the tab is a plain single-path tab again.
 */
export function removeLeaf(root: StageNode, leafId: string): StageNode | null {
  if (root.type === "leaf") return root.id === leafId ? null : root;
  const strip = (node: StageBranch): StageNode | null => {
    const children: StageNode[] = [];
    const sizes: number[] = [];
    node.children.forEach((child, i) => {
      const share = node.sizes[i] ?? 100 / node.children.length;
      if (child.type === "leaf") {
        if (child.id === leafId) return; // dropped; renormalize spreads its share
        children.push(child);
        sizes.push(share);
        return;
      }
      const next = strip(child);
      if (next) {
        children.push(next);
        sizes.push(share);
      }
    });
    if (children.length === 0) return null;
    return { ...node, children, sizes: renormalize(sizes) };
  };
  const next = strip(root);
  return next ? normalize(next) : null;
}

export function setLeafPath(root: StageNode, leafId: string, path: string): StageNode {
  if (root.type === "leaf") {
    if (root.id !== leafId) return root;
    const moved: StageLeaf = { ...root, path: tabSafePath(path) };
    // A pane that becomes one no pin can hold drops its pin, so it never
    // comes back unasked when the pane moves on.
    return canPin(moved) ? moved : { type: "leaf", id: moved.id, path: moved.path };
  }
  let changed = false;
  const children = root.children.map((c) => {
    const next = setLeafPath(c, leafId, path);
    if (next !== c) changed = true;
    return next;
  });
  return changed ? { ...root, children } : root;
}

/** Whether a pin holds this pane. An inbox pane shows the app's current
 *  session, which every open moves, so a pin there could not hold it: an inbox
 *  pane takes no pin. */
export function canPin(leaf: StageLeaf): boolean {
  return leaf.path.split(/[?#]/)[0] !== "/inbox";
}
export function holdsPin(leaf: StageLeaf): boolean {
  return !!leaf.pinned && canPin(leaf);
}

export function setLeafPinned(root: StageNode, leafId: string, pinned: boolean): StageNode {
  if (root.type === "leaf") return root.id === leafId ? { ...root, pinned: pinned || undefined } : root;
  let changed = false;
  const children = root.children.map((c) => {
    const next = setLeafPinned(c, leafId, pinned);
    if (next !== c) changed = true;
    return next;
  });
  return changed ? { ...root, children } : root;
}

/** Replace one branch's sizes (a resize-handle drag). Values renormalize. */
export function setBranchSizes(root: StageNode, branchId: string, sizes: number[]): StageNode {
  if (root.type === "leaf") return root;
  if (root.id === branchId) {
    if (sizes.length !== root.children.length) return root;
    return { ...root, sizes: renormalize(sizes) };
  }
  let changed = false;
  const children = root.children.map((c) => {
    const next = setBranchSizes(c, branchId, sizes);
    if (next !== c) changed = true;
    return next;
  });
  return changed ? { ...root, children } : root;
}

// ---------------------------------------------------------------------------
// Geometry
//
// Leaves render FLAT: absolutely positioned cells whose percent rects come
// from one walk of the tree. Structure changes morph cells via CSS transitions
// instead of remounting content, and the drop preview runs the same function
// over a predicted tree — layout and preview share one geometry.
// ---------------------------------------------------------------------------

export type PctRect = { left: number; top: number; width: number; height: number };

export type StageHandleGeom = {
  branchId: string;
  /** Boundary after child `index` (drag adjusts sizes[index]/sizes[index+1]). */
  index: number;
  dir: SplitDir;
  /** Zero-thickness boundary line; the renderer centers a grab strip on it. */
  rect: PctRect;
  /** The whole branch's cell — a drag's pixel delta converts to a share of
   *  this extent. */
  branchRect: PctRect;
};

export type StageGeometry = {
  leaves: Array<{ id: string; path: string; rect: PctRect }>;
  handles: StageHandleGeom[];
};

export function stageGeometry(root: StageNode): StageGeometry {
  const leaves: StageGeometry["leaves"] = [];
  const handles: StageHandleGeom[] = [];
  const walk = (node: StageNode, rect: PctRect) => {
    if (node.type === "leaf") {
      leaves.push({ id: node.id, path: node.path, rect });
      return;
    }
    let offset = 0;
    node.children.forEach((child, i) => {
      const share = node.sizes[i] ?? 100 / node.children.length;
      const cell: PctRect =
        node.dir === "row"
          ? {
              left: rect.left + (rect.width * offset) / 100,
              top: rect.top,
              width: (rect.width * share) / 100,
              height: rect.height,
            }
          : {
              left: rect.left,
              top: rect.top + (rect.height * offset) / 100,
              width: rect.width,
              height: (rect.height * share) / 100,
            };
      walk(child, cell);
      offset += share;
      if (i < node.children.length - 1) {
        handles.push({
          branchId: node.id,
          index: i,
          dir: node.dir,
          rect:
            node.dir === "row"
              ? { left: rect.left + (rect.width * offset) / 100, top: rect.top, width: 0, height: rect.height }
              : { left: rect.left, top: rect.top + (rect.height * offset) / 100, width: rect.width, height: 0 },
          branchRect: rect,
        });
      }
    });
  };
  walk(root, { left: 0, top: 0, width: 100, height: 100 });
  return { leaves, handles };
}

// ---------------------------------------------------------------------------
// The wide leaf (store.stageWide): one leaf takes the stage, every sibling
// folds to a rail. The tree and its sizes are untouched, so the arrangement
// returns the moment the wide leaf stands down.
// ---------------------------------------------------------------------------

/** A folded sibling's width: a rotated title fits, nothing else. */
export const STAGE_RAIL_PX = 36;

export type StageWideCell = {
  id: string;
  path: string;
  /** Which edge this sibling folds to; null for the wide leaf itself. */
  rail: "left" | "right" | null;
  /** CSS lengths: the wide leaf spans the stage less one rail per sibling. */
  style: { left: string; top: string; width: string; height: string };
};

/**
 * The cells when `leafId` takes the width: siblings before it in reading
 * order fold to rails on the left edge, those after it to rails on the right,
 * each `railPx` wide, and the leaf spans what is left. Null when the leaf is
 * not in the tree or has no sibling (nothing to fold).
 */
export function stageWideCells(root: StageNode, leafId: string, railPx = STAGE_RAIL_PX): StageWideCell[] | null {
  const leaves = leavesOf(root);
  const at = leaves.findIndex((l) => l.id === leafId);
  if (at < 0 || leaves.length < 2) return null;
  const rails = leaves.length - 1;
  return leaves.map((l, i) => {
    if (i === at) return { id: l.id, path: l.path, rail: null, style: { left: `${at * railPx}px`, top: "0%", width: `calc(100% - ${rails * railPx}px)`, height: "100%" } };
    const rail = i < at ? "left" as const : "right" as const;
    const left = rail === "left" ? `${i * railPx}px` : `calc(100% - ${(leaves.length - i) * railPx}px)`;
    return { id: l.id, path: l.path, rail, style: { left, top: "0%", width: `${railPx}px`, height: "100%" } };
  });
}

// ---------------------------------------------------------------------------
// Drop-zone resolution — shared by the drop layer and its preview.
// ---------------------------------------------------------------------------

export type DropZone =
  | { kind: "center"; leafId: string }
  | { kind: "edge"; leafId: string; edge: SplitEdge }
  | { kind: "root"; edge: SplitEdge };

/** Fraction of a pane's span that reads as an edge band. */
const EDGE_BAND = 0.26;
/** Pixels from the stage bounds that read as a whole-stage split. */
const ROOT_BAND_PX = 20;

/**
 * Which drop zone a pointer position means, given the current geometry and the
 * stage's pixel size. `x`/`y` are pixels within the stage.
 */
export function resolveDropZone(
  geo: StageGeometry,
  stage: { width: number; height: number },
  x: number,
  y: number,
): DropZone | null {
  if (stage.width <= 0 || stage.height <= 0) return null;
  const multi = geo.leaves.length > 1;
  if (multi) {
    if (x < ROOT_BAND_PX) return { kind: "root", edge: "left" };
    if (x > stage.width - ROOT_BAND_PX) return { kind: "root", edge: "right" };
    if (y < ROOT_BAND_PX) return { kind: "root", edge: "top" };
    if (y > stage.height - ROOT_BAND_PX) return { kind: "root", edge: "bottom" };
  }
  const px = (x / stage.width) * 100;
  const py = (y / stage.height) * 100;
  const leaf = geo.leaves.find(
    (l) => px >= l.rect.left && px <= l.rect.left + l.rect.width && py >= l.rect.top && py <= l.rect.top + l.rect.height,
  );
  if (!leaf) return null;
  // Position within the leaf, 0..1 per axis.
  const fx = (px - leaf.rect.left) / leaf.rect.width;
  const fy = (py - leaf.rect.top) / leaf.rect.height;
  // Bands rank by aspect-corrected (pixel-space) nearness so a wide pane
  // doesn't make top/bottom unreachable — but ANY band containing the pointer
  // may win: testing only the nearest one carved dead zones out of the long
  // edges of stretched panes (a failed nearer band shadowed a valid one).
  const leafW = (leaf.rect.width / 100) * stage.width;
  const leafH = (leaf.rect.height / 100) * stage.height;
  const bands: Array<{ edge: SplitEdge; depth: number; rawDepth: number }> = [
    { edge: "left", depth: fx, rawDepth: fx },
    { edge: "right", depth: 1 - fx, rawDepth: 1 - fx },
    { edge: "top", depth: fy * (leafH / leafW), rawDepth: fy },
    { edge: "bottom", depth: (1 - fy) * (leafH / leafW), rawDepth: 1 - fy },
  ];
  bands.sort((a, b) => a.depth - b.depth);
  for (const band of bands) {
    if (band.rawDepth <= EDGE_BAND) return { kind: "edge", leafId: leaf.id, edge: band.edge };
  }
  return { kind: "center", leafId: leaf.id };
}

/**
 * The geometry a drop would produce, plus which cell is the newcomer — what
 * the preview animates toward. A center drop keeps the geometry and marks the
 * target. Null when the zone can't apply (missing leaf).
 */
export function predictDrop(
  root: StageNode,
  zone: DropZone,
  path: string,
): { geometry: StageGeometry; newLeafId: string } | null {
  if (zone.kind === "center") {
    const leaf = findLeaf(root, zone.leafId);
    if (!leaf) return null;
    return { geometry: stageGeometry(root), newLeafId: zone.leafId };
  }
  if (countLeaves(root) >= MAX_STAGE_LEAVES) return null;
  const res = insertLeaf(root, zone.kind === "root" ? "root" : { leafId: zone.leafId }, zone.edge, path);
  if (!res) return null;
  return { geometry: stageGeometry(res.root), newLeafId: res.leafId };
}

// ---------------------------------------------------------------------------
// Hydration
// ---------------------------------------------------------------------------

/**
 * Validate a persisted layout (tabs sync across clients and versions). Returns
 * a normalized tree, or undefined for anything malformed — the tab then falls
 * back to its plain path, which is always present.
 */
export function sanitizeLayout(raw: unknown, isValidPath?: (p: string) => boolean): StageNode | undefined {
  const seen = new Set<string>();
  const valid = (node: unknown, depth: number): StageNode | null => {
    if (!node || typeof node !== "object" || depth > 6) return null;
    const n = node as Record<string, unknown>;
    if (n.type === "leaf") {
      if (typeof n.id !== "string" || !n.id || typeof n.path !== "string" || !n.path) return null;
      if (seen.has(n.id)) return null;
      if (isValidPath && !isValidPath(n.path)) return null;
      seen.add(n.id);
      return n.pinned === true
        ? { type: "leaf", id: n.id, path: tabSafePath(n.path), pinned: true }
        : { type: "leaf", id: n.id, path: tabSafePath(n.path) };
    }
    if (n.type === "split") {
      if (typeof n.id !== "string" || !n.id || (n.dir !== "row" && n.dir !== "col") || !Array.isArray(n.children)) return null;
      const children: StageNode[] = [];
      for (const c of n.children) {
        const cc = valid(c, depth + 1);
        if (!cc) return null;
        children.push(cc);
      }
      if (children.length < 1) return null;
      const sizes = Array.isArray(n.sizes) && n.sizes.length === children.length && n.sizes.every((s) => typeof s === "number" && isFinite(s) && s >= 0)
        ? (n.sizes as number[])
        : children.map(() => 100 / children.length);
      return { type: "split", id: n.id, dir: n.dir, children, sizes: renormalize(sizes) };
    }
    return null;
  };
  const root = valid(raw, 0);
  if (!root) return undefined;
  if (countLeaves(root) > MAX_STAGE_LEAVES) return undefined;
  return normalize(root);
}
