// The person's controls over their priorities (convex priorities.ts): a move,
// a title, a priority's done, close, snooze, stash, hide from the timeline,
// restore and merge, a session's move and "not this", and corrections.
// Each paints the rows at once (lib/priorities paint*): the `priorities` list
// row, else the detail's own copy of a priority the list does not hold, and
// the detail's corrections. Each rides `dispatch` to the side effect of the
// same name (convex/dispatch.ts), which runs the API's own mutation. The
// list is localFirst (store/clientSyncRegistry): every field a paint writes
// whole holds over pushes from before the server had the write (an edit
// inside a joined object is written whole by heldWhole, so an item holds
// with its count), and the write's acknowledgement settles it on the server's
// next answer (PRIORITY_ACTIONS); a refused write is put back by its caller
// (lib/priorityWrites).
import { asyncAction, sync } from "./mutativeMiddleware";
import { PRIORITY_OBJECT_FIELDS } from "./clientSyncRegistry";
import type { PriorDone, PriorityRow } from "@codecast/shared/contracts/priorities";
import {
  paintArchive, paintCorrection, paintCorrectionDelete, paintDetachedMove, paintedRow, paintMerge, paintMove, paintPriorityDone, paintSessionMove,
  paintCreate, paintSessionNotThis, paintSnooze, paintStatus, paintTaskMove, paintTitle, paintUndoPriorityDone, type PaintState, type PriorityCreate,
  type PriorityMove, paintPass, type PriorityTaker,
} from "../lib/priorities";
import { lookup } from "../lib/liveEntities";

export type PrioritiesSliceActions = {
  movePriority: (shortId: string, to: PriorityMove) => Promise<unknown>;
  setPriorityAside: (shortId: string) => Promise<unknown>;
  restorePriority: (shortId: string) => Promise<unknown>;
  closePriority: (shortId: string) => Promise<unknown>;
  snoozePriority: (shortId: string, until: number | null) => Promise<unknown>;
  archivePriority: (shortId: string, archived: boolean) => Promise<unknown>;
  renamePriorityTitle: (shortId: string, title: string) => Promise<unknown>;
  markPriorityDone: (shortId: string) => Promise<unknown>;
  /** The undo of the person's own done (lib/priorityWrites records it): what the press replaced comes back. */
  undoPriorityDone: (shortId: string, prior: PriorDone) => Promise<unknown>;
  mergePriority: (shortId: string, into: string) => Promise<unknown>;
  /** To a teammate: the server reads `to.id`; the rest is the paint's owner face. */
  passPriority: (shortId: string, to: PriorityTaker) => Promise<unknown>;
  /** `from` is the priority the session shows on (empty: none), for the paint; the server reads the session's own. */
  movePrioritySession: (session: string, from: string, to: string) => Promise<unknown>;
  /** `from` is the priority the task shows on (empty: none), for the paint; the server takes it off every other of the person's. */
  movePriorityTask: (task: string, from: string, to: string) => Promise<unknown>;
  prioritySessionNotThis: (session: string, from: string) => Promise<unknown>;
  /** A new priority of the viewer's own, painted under `clientKey` until the real row supersedes it; one made from a task takes it off `from` (the one of theirs it shows on), for the paint. */
  createPriority: (clientKey: string, init: PriorityCreate & { from?: string }) => Promise<unknown>;
  /** Must-deliver (store/mutativeMiddleware): `clientKey` lets the server store a retried write once. */
  correctPriority: (shortId: string, text: string, clientKey: string) => Promise<unknown>;
  deletePriorityCorrection: (correctionId: string) => Promise<unknown>;
  /** One pass now in a workspace (priorities.run). Paints nothing: the pass writes its rows in a minute. */
  runPriorities: (workspace: string) => Promise<unknown>;
  /** The last live `show` answer for a priority went (its page or card closed): its items' home is the list row again (lib/priorities itemsHome). Local only. */
  releasePriorityItems: (ref: string) => void;
};

const listOf = (s: PaintState): PriorityRow[] => Object.values(s.priorities ?? {});
const listed = (s: PaintState, shortId: string) => listOf(s).some((r) => r.short_id === shortId);

/**
 * Writes each object a painted row joins (items, counts, sessions…) whole.
 * The engine locks only a row's own field writes, so an edit inside items
 * would sit unprotected beside its locked count, and a push from before the
 * server had the write would put the old item back under the new count. A field the paint left alone locks at the value the server
 * already holds, and the next push retires it.
 */
function heldWhole(...rows: Array<PriorityRow | undefined>): void {
  for (const row of rows) {
    if (!row) continue;
    const r = row as unknown as Record<string, unknown>;
    for (const field of Object.keys(PRIORITY_OBJECT_FIELDS)) {
      const v = r[field];
      if (Array.isArray(v)) r[field] = [...v];
      else if (v && typeof v === "object") r[field] = { ...v };
    }
  }
}

export function createPrioritiesSlice(): PrioritiesSliceActions {
  return {
    movePriority: asyncAction(function (this: PaintState, shortId: string, to: PriorityMove) {
      if (listed(this, shortId)) paintMove(listOf(this), shortId, to);
      else {
        const row = paintedRow(this, shortId);
        if (row) paintDetachedMove(row, to);
      }
    }) as PrioritiesSliceActions["movePriority"],
    setPriorityAside: asyncAction(function (this: PaintState, shortId: string) {
      paintStatus(listOf(this), shortId, "set_aside");
    }) as PrioritiesSliceActions["setPriorityAside"],
    restorePriority: asyncAction(function (this: PaintState, shortId: string) {
      paintStatus(listOf(this), shortId, "active");
    }) as PrioritiesSliceActions["restorePriority"],
    closePriority: asyncAction(function (this: PaintState, shortId: string) {
      const row = paintedRow(this, shortId);
      if (row) paintPriorityDone(row, Date.now(), true);
    }) as PrioritiesSliceActions["closePriority"],
    snoozePriority: asyncAction(function (this: PaintState, shortId: string, until: number | null) {
      const row = paintedRow(this, shortId);
      if (row) paintSnooze(row, until);
    }) as PrioritiesSliceActions["snoozePriority"],
    archivePriority: asyncAction(function (this: PaintState, shortId: string, archived: boolean) {
      const row = paintedRow(this, shortId);
      if (row) paintArchive(row, archived);
    }) as PrioritiesSliceActions["archivePriority"],
    renamePriorityTitle: asyncAction(function (this: PaintState, shortId: string, title: string) {
      const row = paintedRow(this, shortId);
      if (row) paintTitle(row, title);
    }) as PrioritiesSliceActions["renamePriorityTitle"],
    markPriorityDone: asyncAction(function (this: PaintState, shortId: string) {
      const row = paintedRow(this, shortId);
      if (row) paintPriorityDone(row, Date.now());
    }) as PrioritiesSliceActions["markPriorityDone"],
    undoPriorityDone: asyncAction(function (this: PaintState, shortId: string, prior: PriorDone) {
      const row = paintedRow(this, shortId);
      if (row) paintUndoPriorityDone(row, prior);
    }) as PrioritiesSliceActions["undoPriorityDone"],
    mergePriority: asyncAction(function (this: PaintState, shortId: string, into: string) {
      const from = paintedRow(this, shortId);
      const to = paintedRow(this, into);
      if (from && to && from !== to) paintMerge(this, from, to);
      heldWhole(from, to);
    }) as PrioritiesSliceActions["mergePriority"],
    passPriority: asyncAction(function (this: PaintState, shortId: string, to: PriorityTaker) {
      const row = paintedRow(this, shortId);
      if (row) paintPass(row, to);
    }) as PrioritiesSliceActions["passPriority"],
    movePrioritySession: asyncAction(function (this: PaintState, session: string, from: string, to: string) {
      const a = from ? paintedRow(this, from) : undefined;
      const b = paintedRow(this, to);
      if (b) paintSessionMove(this, session, a, b);
      heldWhole(a, b);
    }) as PrioritiesSliceActions["movePrioritySession"],
    movePriorityTask: asyncAction(function (this: PaintState, task: string, from: string, to: string) {
      const a = from ? paintedRow(this, from) : undefined;
      const b = paintedRow(this, to);
      if (b) paintTaskMove(this, task, a, b);
      heldWhole(a, b);
    }) as PrioritiesSliceActions["movePriorityTask"],
    prioritySessionNotThis: asyncAction(function (this: PaintState, session: string, from: string) {
      const row = paintedRow(this, from);
      if (row) paintSessionNotThis(this, session, row);
      heldWhole(row);
    }) as PrioritiesSliceActions["prioritySessionNotThis"],
    createPriority: asyncAction(function (this: PaintState & { currentUser?: { _id: string; name?: string; image?: string | null } | null }, clientKey: string, init: PriorityCreate & { from?: string }) {
      if (!this.currentUser?._id) return;
      const theirs = listOf(this).filter((r) => r.mine && r.workspace === init.workspace);
      const row = paintCreate(this, clientKey, init, { ...this.currentUser, _id: String(this.currentUser._id) }, theirs);
      const from = init.task && init.from ? paintedRow(this, init.from) : undefined;
      if (init.task) paintTaskMove(this, init.task, from, row);
      heldWhole(from, row);
    }) as PrioritiesSliceActions["createPriority"],
    correctPriority: asyncAction(function (this: PaintState, shortId: string, text: string, clientKey: string) {
      const row = paintedRow(this, shortId);
      // A local id until the server's own list of corrections arrives with the detail's next push.
      if (row && text.trim()) paintCorrection(this, row, { _id: `local-correction-${clientKey}`, text: text.trim(), status: "pending", created_at: Date.now() });
      heldWhole(row);
    }) as PrioritiesSliceActions["correctPriority"],
    deletePriorityCorrection: asyncAction(function (this: PaintState, correctionId: string) {
      paintCorrectionDelete(this, correctionId);
    }) as PrioritiesSliceActions["deletePriorityCorrection"],
    runPriorities: asyncAction(function (this: PaintState, _workspace: string) {}) as PrioritiesSliceActions["runPriorities"],
    releasePriorityItems: sync(function (this: PaintState, ref: string) {
      const detail = lookup(this.priorityDetails, ref) as { items?: unknown } | undefined;
      if (detail?.items) delete detail.items;
    }) as PrioritiesSliceActions["releasePriorityItems"],
  };
}

/** Every priority control: its acknowledgement settles the locks its paint planted (lib/dispatchBinding). */
export const PRIORITY_ACTIONS: ReadonlySet<string> = new Set(Object.keys(createPrioritiesSlice()));
