// Temporary sessions, the person's own controls (convex/sessionDelete.ts holds every rule: owner only, never a running agent, a day
// of grace before the rows go). The one home is the `temporarySessions` collection, a row per session whatever its phase, and the
// `temporarySettings` singleton for the idle limit. Each action paints the draft in the same tick and rides dispatch to the
// side effect of the same name (convex/dispatchSettings.ts); a server refusal rolls the draft back.
import { toast } from "sonner";
import { tActive } from "@codecast/shared/i18n";
import { asyncAction, isParkedDispatchError, sync } from "./mutativeMiddleware";
import { isConvexId } from "../lib/entityLinks";
import { temporaryErrorText } from "../lib/temporaryErrors";
import type { DeleteNowOutcome } from "./temporaryDelete";
import { DEFAULT_TEMPORARY_IDLE_MS, type TemporaryRow } from "@codecast/shared/contracts/temporarySessions";

const GRACE_MS = 24 * 60 * 60_000;

export type TemporarySettings = { idle_ms: number; default_idle_ms: number };

/** The singleton the store holds itself (the `temporarySessions` collection slot is typed from the registry). */
export type TemporarySettingsState = { temporarySettings: TemporarySettings | null };

export type TemporarySliceState = {
  temporarySessions: Record<string, TemporaryRow>;
  temporarySettings: TemporarySettings | null;
};

export type TemporarySliceActions = {
  /** Make a session of the person's own temporary. `id` must be the real conversation id: a stub waits (awaitConvexId) first. */
  markTemporary: (id: string) => Promise<unknown>;
  /** Keep: the session is an ordinary one from now on, whether it was idle or inside its day after expiry. */
  keepTemporary: (id: string) => Promise<unknown>;
  /** Delete now: hidden at once, its rows go a day later (Keep still works in that day). Rejects while its agent runs. */
  deleteTemporaryNow: (id: string) => Promise<DeleteNowOutcome>;
  /** The server answered Delete now: the write's field locks go, so what it pushes next is what shows (a revival by a new message
   *  included), and a refusal also takes the paint back: busy puts the session back on its clock, permanent turns its row into the
   *  notice of what kept it. Written by `settledDeleteNow`, never dispatched. */
  settleDeleteNow: (id: string, outcome: DeleteNowOutcome) => void;
  /** The Temporary switch's intent on a new session's own row, kept until its create has a real id and the mark has been sent. */
  stampPostCreateTemporary: (id: string) => void;
  clearPostCreateTemporary: (id: string) => void;
  /** Dismiss the one-line notice of a session that turned ordinary by itself. */
  dismissTemporaryNotice: (id: string) => Promise<unknown>;
  /** How long a temporary session may sit idle before it expires. */
  setTemporaryIdle: (idleMs: number) => Promise<unknown>;
};

type Draft = TemporarySliceState & { sessions: Record<string, any>; conversations: Record<string, any>; pending: Record<string, unknown> };

/** The conversation's own hiding (temporary_expired_at) on the rows the lists read, so a Keep or a Delete now moves the lists at once. */
function setHidden(d: Draft, id: string, at: number | null) {
  for (const table of [d.sessions, d.conversations]) if (table[id]) table[id].temporary_expired_at = at;
}

/** Delete now's field locks (what its action painted): the phase of the row and the hiding on the lists' rows. Dropped once the
 *  server has answered, the way a parked create's launch fields yield theirs (yieldLaunchFields). The hiding's painted time is the
 *  client's, the server's differs by the round trip, so the lock would never see its echo and would hold the session hidden through
 *  a revival, or a refusal's paint after it. A push that left before the answer is held by the lock until then; one after it is the
 *  server's own (the mutation's answer reaches the client no earlier than the pushes that include it). */
function releaseDeleteNowLocks(d: Draft, id: string) {
  delete d.pending[`temporarySessions:${id}:phase`];
  for (const table of ["sessions", "conversations"]) delete d.pending[`${table}:${id}:temporary_expired_at`];
}

let reportMarkFailure: (error: unknown) => void = (error) => {
  toast.error(tActive("Could not make this session temporary: {reason}", { reason: temporaryErrorText(error) }));
};

/** Where a refused mark after a create is told: a toast on the web, and the phone, which mounts no toaster, registers an alert. */
export function setTemporaryMarkFailureReporter(report: (error: unknown) => void): void {
  reportMarkFailure = report;
}

/** Whether a new-session stub is a temporary one: its Temporary switch is on (`_temporary`, the web composer), or its create already
 *  carries the intent (`_postCreateTemporary`, which the phone's sheet sets and which every create stamps on its row). The one check for
 *  every line that decides sharing or marking, so a create re-issued from the stub keeps the session private as the first one did. */
export function isTemporaryStub(row: { _temporary?: boolean; _postCreateTemporary?: boolean } | null | undefined): boolean {
  return !!(row?._temporary || row?._postCreateTemporary);
}

const marking = new Set<string>();

/** Mark a session whose create has landed, once however many paths arrive at its real id (the create's own answer, the rekey, a reload).
 *  The intent on its row is spent either way: a refusal is told to the person, and a parked mark rides the outbox on its own. */
export async function markPostCreate(store: Pick<TemporarySliceActions, "markTemporary" | "clearPostCreateTemporary">, id: string): Promise<void> {
  if (!isConvexId(id) || marking.has(id)) return;
  marking.add(id);
  try {
    await store.markTemporary(id);
  } catch (error) {
    if (!isParkedDispatchError(error)) reportMarkFailure(error);
  } finally {
    marking.delete(id);
    store.clearPostCreateTemporary(id);
  }
}

/** The intent still on a session's row once its real id is known (a create that was parked in the outbox, or a reload in between). */
export function resumePostCreateTemporary(store: Pick<TemporarySliceActions, "markTemporary" | "clearPostCreateTemporary"> & { sessions: Record<string, any>; conversations: Record<string, any> }, id: string): void {
  if (!isConvexId(id)) return;
  if (store.sessions[id]?._postCreateTemporary || store.conversations[id]?._postCreateTemporary) void markPostCreate(store, id);
}

/** A new-session stub whose Temporary switch is on: the intent goes on the session's own row, which carries it through the rekey and a
 *  reload, and once its create has a real conversation id the session is marked temporary (it was created private, so the mark holds).
 *  `created` is returned unchanged. */
export function startedTemporary<T>(store: Pick<TemporarySliceActions, "markTemporary" | "stampPostCreateTemporary" | "clearPostCreateTemporary">, stub: { _temporary?: boolean; _postCreateTemporary?: boolean } | undefined, sessionId: string, created: Promise<T>): Promise<T> {
  return isTemporaryStub(stub) ? markWhenCreated(store, sessionId, created) : created;
}

/** The same for a caller that holds the create's promise itself (the phone's sheet). A create that is parked in the outbox rejects
 *  here, and the mark then waits on the row's intent for the real id (resumePostCreateTemporary). */
export function markWhenCreated<T>(store: Pick<TemporarySliceActions, "markTemporary" | "stampPostCreateTemporary" | "clearPostCreateTemporary">, sessionId: string, created: Promise<T>): Promise<T> {
  store.stampPostCreateTemporary(sessionId);
  void created.then((id) => (typeof id === "string" ? markPostCreate(store, id) : undefined), () => undefined);
  return created;
}

export function createTemporarySlice(deps: { leaveSelection: (draft: any, id: string) => void }): TemporarySliceActions {
  return {
    markTemporary: asyncAction(function (this: Draft, id: string) {
      if (this.temporarySessions[id]) return;
      this.temporarySessions[id] = { _id: id, conversation_id: id, phase: "active", created_at: Date.now() };
    }) as unknown as TemporarySliceActions["markTemporary"],
    keepTemporary: asyncAction(function (this: Draft, id: string) {
      delete this.temporarySessions[id];
      setHidden(this, id, null);
    }) as unknown as TemporarySliceActions["keepTemporary"],
    deleteTemporaryNow: asyncAction(function (this: Draft, id: string) {
      const row = this.temporarySessions[id];
      if (!row || row.phase !== "active") return;
      const now = Date.now();
      row.phase = "expired";
      row.expired_at = now;
      row.delete_at = now + GRACE_MS;
      // Gone from the lists, so the conversation on screen moves on, as Delete for good does.
      deps.leaveSelection(this, id);
      setHidden(this, id, now);
    }) as unknown as TemporarySliceActions["deleteTemporaryNow"],
    settleDeleteNow: sync(function (this: Draft, id: string, outcome: DeleteNowOutcome) {
      if (!outcome) return;
      releaseDeleteNowLocks(this, id);
      const row = this.temporarySessions[id];
      if (!row || row.phase !== "expired" || outcome.status === "expired") return;
      delete row.expired_at;
      delete row.delete_at;
      if (outcome.status === "permanent") {
        row.phase = "permanent";
        row.permanent_reason = outcome.reason ?? "other";
      } else {
        row.phase = "active";
      }
      setHidden(this, id, null);
    }) as unknown as TemporarySliceActions["settleDeleteNow"],
    stampPostCreateTemporary: sync(function (this: Draft, id: string) {
      for (const table of [this.sessions, this.conversations]) if (table[id]) table[id]._postCreateTemporary = true;
    }) as unknown as TemporarySliceActions["stampPostCreateTemporary"],
    clearPostCreateTemporary: sync(function (this: Draft, id: string) {
      for (const table of [this.sessions, this.conversations]) if (table[id]?._postCreateTemporary) delete table[id]._postCreateTemporary;
    }) as unknown as TemporarySliceActions["clearPostCreateTemporary"],
    dismissTemporaryNotice: asyncAction(function (this: Draft, id: string) {
      delete this.temporarySessions[id];
    }) as unknown as TemporarySliceActions["dismissTemporaryNotice"],
    setTemporaryIdle: asyncAction(function (this: Draft, idleMs: number) {
      this.temporarySettings = { default_idle_ms: DEFAULT_TEMPORARY_IDLE_MS, ...this.temporarySettings, idle_ms: idleMs };
    }) as unknown as TemporarySliceActions["setTemporaryIdle"],
  };
}
