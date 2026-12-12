// The person's priority controls as both apps press them: each runs its store
// action (store/prioritiesSlice), which paints at once and rides dispatch. A
// refusal takes back only what that press painted: the store's rows are
// immutable, so the rows changed are the ones whose reference the action
// replaced, and each field it changed goes back to its value before the press
// unless something newer (a server push, another window) has replaced it since.
//
// Checking off a milestone or a priority takes it out of the open
// milestones (or the active list), so each check-off records an undo: its receipt's Undo (sonner
// on web, the phone's undo bar, each the engine's notifier), and ⌘Z on web,
// put back exactly what the press replaced (priorities.undoStepDone and
// undoDone), so a milestone the pass held is the pass's again and a priority
// keeps its rank. A redo presses it again. The entry is hand-written because
// the server's echo stamps its own done_at, which the generic undo would read
// as a change made since.
//
// Imported by the phone, so it reaches nothing DOM-only and imports by
// relative path.
import { getUndoHistory, pushUndo, showUndoToast, type UndoOutcome } from "@platform/engine";
import { useInboxStore } from "../store/inboxStore";
import { isRefusedDispatchError } from "../store/mutativeMiddleware";
import { quoted } from "../store/undo/labels";
import { paintedRow, priorDoneOf, storedMove, writeOrRestore, type PriorityRow, type PriorityWrites } from "./priorities";
import { isOpen } from "./priorityFilters";

const KEYS = ["priorities", "priorityDetails"] as const;
type Rows = Record<string, unknown>;
/** Per collection, each id the press painted: the row before it (undefined: it had none) and the row it painted (undefined: it removed it). */
type Painted = Record<(typeof KEYS)[number], Array<{ id: string; before: unknown; painted: unknown }>>;

function paintedBy(before: Record<string, Rows>, after: Record<string, Rows>): Painted {
  const out = {} as Painted;
  for (const key of KEYS) {
    const a = before[key] ?? {};
    const b = after[key] ?? {};
    out[key] = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((id) => a[id] !== b[id]).map((id) => ({ id, before: a[id], painted: b[id] }));
  }
  return out;
}

/** Presses a check-off and records its undo; the receipt is the new entry's own, with its Undo. */
function doneUndoable(label: string, isDone: () => boolean, press: () => void, undo: () => void): void {
  // A check-off the server refused is open again already: nothing to take back.
  const step = (want: boolean, write: () => void): UndoOutcome => {
    if (isDone() !== want) return { ok: false, reason: "already" };
    write();
    return { ok: true, applied: 1, skipped: 0 };
  };
  press();
  const id = pushUndo({ label, undo: () => step(true, undo), redo: () => step(false, press) });
  // Inside an undo group the entry is the group's, which raises its own receipt.
  if (getUndoHistory().head === id) showUndoToast(label);
}

/** Every priority control, each reporting a refusal through `onError`; a check-off also records its undo. */
export function priorityWrites(onError: (message: string) => void): PriorityWrites {
  const st = () => useInboxStore.getState() as any;
  const held = () => Object.fromEntries(KEYS.map((k) => [k, st()[k] ?? {}])) as Record<string, Rows>;
  const run = (write: () => Promise<unknown>) => {
    const before = held();
    const pending = write();
    const painted = paintedBy(before, held());
    void writeOrRestore(
      () => pending,
      painted,
      (rows) => {
        const now = held();
        for (const key of KEYS) {
          const back: unknown[] = [];
          const gone: string[] = [];
          for (const r of rows[key]) {
            const cur = now[key][r.id] as Rows | undefined;
            // A row the press added goes, and one it removed comes back, unless something newer has been there since.
            if (r.before === undefined) { if (cur === r.painted) gone.push(r.id); continue; }
            if (cur === undefined || r.painted === undefined) { if (cur === r.painted) back.push(r.before); continue; }
            // Field by field: what still holds the press's own value goes back. A field replaced since (a server push)
            // is newer and stays, and the engine's release of the press's locks replaces only the fields it locked.
            const was = r.before as Rows;
            const paint = r.painted as Rows;
            const fields = [...new Set([...Object.keys(was), ...Object.keys(paint)])].filter((f) => paint[f] !== was[f] && cur[f] === paint[f]);
            if (fields.length) back.push({ ...cur, ...Object.fromEntries(fields.map((f) => [f, was[f]])) });
          }
          if (back.length) st().syncTable(key, back, { isDelta: true });
          if (gone.length) st().dropRows(key, gone);
        }
      },
      onError,
      isRefusedDispatchError,
    );
  };
  const row = (id: string) => paintedRow(st(), id);
  const stepDone = (id: string, key: string, done: boolean) => run(() => st().setPriorityStepDone(id, key, done));
  const undoStepDone = (id: string, key: string, setBy: "pass" | "person" | null) => run(() => st().undoPriorityStepDone(id, key, setBy));
  const markDone = (id: string) => run(() => st().markPriorityDone(id));
  const undoDone: PriorityWrites["undoDone"] = (id, prior) => run(() => st().undoPriorityDone(id, prior));
  return {
    // `to` is a displayed rank (open priorities only): the server places by the stored order, completed ones in it.
    move: (id, to) => run(() => st().movePriority(id, storedMove(Object.values(st().priorities ?? {}), id, to))),
    setStepTier: (id, key, tier) => run(() => st().setPriorityStepTier(id, key, tier)),
    setAside: (id) => run(() => st().setPriorityAside(id)),
    restore: (id) => run(() => st().restorePriority(id)),
    // Close records the same undo as Mark done: the priority goes back to its place, not last.
    close: (id) => {
      const before = row(id);
      const prior = before ? priorDoneOf(before) : null;
      const close = () => run(() => st().closePriority(id));
      if (!before || !prior) return close();
      doneUndoable(`Closed ${quoted(before.title, "priority")}`, () => row(id)?.status === "done", close, () => undoDone(id, prior));
    },
    snooze: (id, until) => run(() => st().snoozePriority(id, until)),
    archive: (id, archived) => run(() => st().archivePriority(id, archived)),
    // The last place among its owner's open priorities (storedMove maps it onto the stored order).
    defer: (id) => {
      const rows = Object.values(st().priorities ?? {}) as PriorityRow[];
      const me = rows.find((r) => r.short_id === id);
      if (!me) return;
      const open = rows.filter((r) => isOpen(r) && String(r.user_id) === String(me.user_id) && r.workspace === me.workspace).length;
      if (open > 0) run(() => st().movePriority(id, storedMove(rows, id, open)));
    },
    setStepDone: (id, key, done) => {
      const step = done ? row(id)?.steps.find((s) => s.key === key) : undefined;
      if (!step || step.done) return stepDone(id, key, done);
      const setBy = step.done_set_by === "pass" || step.done_set_by === "person" ? step.done_set_by : null;
      doneUndoable(
        `Marked ${quoted(step.title, "milestone")} done`,
        () => !!row(id)?.steps.find((s) => s.key === key)?.done,
        () => stepDone(id, key, true),
        () => undoStepDone(id, key, setBy),
      );
    },
    renamePriority: (id, title) => run(() => st().renamePriorityTitle(id, title)),
    renameStep: (id, key, title) => run(() => st().renamePriorityStep(id, key, title)),
    dropStep: (id, key) => run(() => st().dropPriorityStep(id, key)),
    markDone: (id) => {
      const before = row(id);
      const prior = before ? priorDoneOf(before) : null;
      if (!before || !prior) return markDone(id);
      doneUndoable(`Marked ${quoted(before.title, "priority")} done`, () => row(id)?.status === "done", () => markDone(id), () => undoDone(id, prior));
    },
    undoStepDone,
    undoDone,
    merge: (id, into) => run(() => st().mergePriority(id, into)),
    moveSession: (session, from, to, key) => run(() => st().movePrioritySession(session, from, to, key)),
    sessionNotThis: (session, from) => run(() => st().prioritySessionNotThis(session, from)),
    correct: (id, text, key) => run(() => st().correctPriority(id, text, key, crypto.randomUUID())),
    deleteCorrection: (cid) => run(() => st().deletePriorityCorrection(cid)),
  };
}
