// Temporary sessions, the person's own controls (convex/sessionDelete.ts holds every rule: owner only, never a running agent, a day
// of grace before the rows go). The one home is the `temporarySessions` collection, a row per session whatever its phase, and the
// `temporarySettings` singleton for the idle limit. Each action paints the draft in the same tick and rides dispatch to the
// side effect of the same name (convex/dispatchSettings.ts); a server refusal rolls the draft back.
import { toast } from "sonner";
import { tActive } from "@codecast/shared/i18n";
import { afterCommit } from "@platform/engine";
import { asyncAction, isParkedDispatchError, sync } from "./mutativeMiddleware";
import { offerFields } from "./hostOffer";
import { isConvexId } from "../lib/entityLinks";
import { temporaryErrorText } from "../lib/temporaryErrors";
import type { DeleteNowOutcome } from "./temporaryDelete";
import { DEFAULT_TEMPORARY_IDLE_MS, heldRev, messagesWitness, type TemporaryRow } from "@codecast/shared/contracts/temporarySessions";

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
  /** The server refused Delete now: busy puts the session back on its clock, permanent turns its row into the notice of what kept it
   *  (an answer of expired leaves the paint). The locks the write painted are not touched here: they settle on the answer in every
   *  window (ackSettledLocks), which retires them on the first push after it. Written by makeDispatchBinding through
   *  settleDeleteNowAnswer, never dispatched. */
  settleDeleteNow: (id: string, outcome: DeleteNowOutcome) => void;
  /** The server ignored a Make temporary (sent again, or the session was kept since the person looked) and holds the session
   *  ordinary: the painted row goes. Never dispatched. */
  settleMarkIgnored: (id: string, held: { phase?: string }) => void;
  /** The server answered a Keep: the lock the Keep left on the session's row goes, and the row is the kept one the answer names, so
   *  every later state the feed brings (a Make temporary from another device, a Delete now) shows here as it comes. A row this window
   *  painted since (a Make temporary pressed behind the Keep) stays. Never dispatched. */
  settleKept: (id: string, answer: { rev?: number } | null | undefined) => void;
  /** The Temporary switch's intent on a new session's own row, kept until its create has a real id and the mark has been sent. */
  stampPostCreateTemporary: (id: string) => void;
  clearPostCreateTemporary: (id: string) => void;
  /** Whether any of these rows still carries the intent to be marked, read from the store as it is now (the store a caller holds is a
   *  snapshot from before its create, which a toggle since then has outdated). */
  hasPostCreateTemporary: (ids: string[]) => boolean;
  /** Dismiss the one-line notice of a session that turned ordinary by itself. */
  dismissTemporaryNotice: (id: string) => Promise<unknown>;
  /** How long a temporary session may sit idle before it expires. */
  setTemporaryIdle: (idleMs: number) => Promise<unknown>;
};

type Draft = TemporarySliceState & { sessions: Record<string, any>; conversations: Record<string, any>; pending: Record<string, unknown> };

/** The Temporary switch's intent off a new session's rows: the composer's switch (`_temporary`) and the create's own mark
 *  (`_postCreateTemporary`), on the row of each list, so a create re-issued from the stub or a reload never marks it. Written as
 *  `false`, not deleted: the sync host keeps a field a row it receives lacks (SESSIONS_PRESERVE_FIELDS), so only a written false
 *  turns its copy off. Returns whether anything was on. */
export function dropTemporaryIntent(d: { sessions: Record<string, any>; conversations: Record<string, any> }, id: string): boolean {
  let was = false;
  for (const table of [d.sessions, d.conversations]) {
    const row = table[id];
    if (!row) continue;
    for (const field of ["_temporary", "_postCreateTemporary"]) {
      if (row[field]) { row[field] = false; was = true; }
    }
  }
  return was;
}

/** `dropTemporaryIntent`, and the sync host told of it once this write commits: a follower window's write reaches the host only
 *  through its tee, which a sync() action has none of, and a host that kept the intent marks the session when its row arrives. */
export function dropTemporaryIntentEverywhere(d: { sessions: Record<string, any>; conversations: Record<string, any> }, id: string, action: string, read: () => unknown): void {
  const held = (["sessions", "conversations"] as const).filter((key) => d[key][id]);
  // Only the two intent fields go to the host, never the row: this window's copy of a row can be older than the host's (a newer title
  // that came in since), and a whole row sent over it would put the old one back.
  if (dropTemporaryIntent(d, id)) afterCommit(() => { for (const key of held) offerFields(read(), action, key, id, ["_temporary", "_postCreateTemporary"]); });
}

/** The conversation's own hiding (temporary_expired_at) on the rows the lists read, so a Keep or a Delete now moves the lists at once. */
function setHidden(d: Draft, id: string, at: number | null) {
  for (const table of [d.sessions, d.conversations]) if (table[id]) table[id].temporary_expired_at = at;
}

/** Take back a hiding this window painted, and write nothing on a row that holds none (a window that painted nothing has nothing to
 *  tell the sync host). */
function releaseHidden(d: Draft, id: string) {
  for (const table of [d.sessions, d.conversations]) if (table[id]?.temporary_expired_at) table[id].temporary_expired_at = null;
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
 *  Only while the intent is still on the session's rows (`from` names the stub's too, since a switch turned off before the rekey clears
 *  it there): a session whose person turned Temporary off, or one an earlier path already marked, is left as it is. The intent is spent
 *  either way: a refusal is told to the person, and a parked mark rides the outbox on its own. */
export async function markPostCreate(store: Pick<TemporarySliceActions, "markTemporary" | "clearPostCreateTemporary" | "hasPostCreateTemporary">, id: string, from: string[] = []): Promise<void> {
  if (!isConvexId(id) || marking.has(id) || !store.hasPostCreateTemporary([id, ...from])) return;
  marking.add(id);
  try {
    await store.markTemporary(id);
  } catch (error) {
    if (!isParkedDispatchError(error)) reportMarkFailure(error);
  } finally {
    marking.delete(id);
    for (const spent of [id, ...from]) store.clearPostCreateTemporary(spent);
  }
}

/** The intent still on a session's row once its real id is known (a create that was parked in the outbox, or a reload in between). */
export function resumePostCreateTemporary(store: Pick<TemporarySliceActions, "markTemporary" | "clearPostCreateTemporary" | "hasPostCreateTemporary"> & { sessions: Record<string, any>; conversations: Record<string, any> }, id: string): void {
  if (!isConvexId(id)) return;
  if (store.sessions[id]?._postCreateTemporary || store.conversations[id]?._postCreateTemporary) void markPostCreate(store, id);
}

/** A new-session stub whose Temporary switch is on: the intent goes on the session's own row, which carries it through the rekey and a
 *  reload, and once its create has a real conversation id the session is marked temporary (it was created private, so the mark holds).
 *  `created` is returned unchanged. */
export function startedTemporary<T>(store: Pick<TemporarySliceActions, "markTemporary" | "stampPostCreateTemporary" | "clearPostCreateTemporary" | "hasPostCreateTemporary">, stub: { _temporary?: boolean; _postCreateTemporary?: boolean } | undefined, sessionId: string, created: Promise<T>): Promise<T> {
  return isTemporaryStub(stub) ? markWhenCreated(store, sessionId, created) : created;
}

/** The same for a caller that holds the create's promise itself (the phone's sheet). A create that is parked in the outbox rejects
 *  here, and the mark then waits on the row's intent for the real id (resumePostCreateTemporary). */
export function markWhenCreated<T>(store: Pick<TemporarySliceActions, "markTemporary" | "stampPostCreateTemporary" | "clearPostCreateTemporary" | "hasPostCreateTemporary">, sessionId: string, created: Promise<T>): Promise<T> {
  store.stampPostCreateTemporary(sessionId);
  void created.then((id) => (typeof id === "string" ? markPostCreate(store, id, [sessionId]) : undefined), () => undefined);
  return created;
}

/** What a press names (convex lib/temporaryPress): the window (random, one per page load), a seq that goes up with every press of the
 *  window, and what the person was looking at, values the server wrote. Never a time. A value the window does not hold is sent as null,
 *  which the server reads as "saw nothing", so a missing value can only make the press ignored and told, never apply over something
 *  unseen. */
export type Press = { window: string; seq: number; rev?: number | null; messages?: number | null; transcript?: number | null; newest?: { id: string; sig: string } | null };
export type DeleteWitness = { rev: number | null; messages: number | null; transcript: number | null; newest: { id: string; sig: string } | null };

const newWindowId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
/** This page load's id, drawn at its first press (a window that never presses draws none, and a fresh window slot holds none). */
let windowId: string | null = null;
let lastSeq = 0;
/** The revision of each session's row the server last answered with: what a press names when the feed holds no row (a kept session
 *  beyond the feed's newest, or one whose Keep answer is ahead of the feed). Memory only: a reload learns it from the feed or from the
 *  first answer. */
const learnedRev = new Map<string, number>();
const LEARNED_MEMORY = 500;
/** The witness a Delete now's dialog captured when it opened, read by the press that confirms it (a message that arrives behind the
 *  dialog is not seen by the person). */
const heldDelete = new Map<string, DeleteWitness>();

/** The press of a button: made when it is pressed and returned from the action, which the engine keeps unchanged in the outbox and
 *  hands the server on every send, so a write sent again is told from a new press. */
function newPress(witness: Omit<Press, "window" | "seq">): Press {
  return { window: (windowId ??= newWindowId()), seq: ++lastSeq, ...witness };
}

/** What the server answered with for a row's revision (every answer of the three presses carries it). */
export function learnRev(id: string, rev: unknown): void {
  if (typeof rev !== "number") return;
  learnedRev.set(id, Math.max(rev, learnedRev.get(id) ?? 0));
  if (learnedRev.size > LEARNED_MEMORY) learnedRev.delete(learnedRev.keys().next().value as string);
}

type WitnessState = { temporarySessions: Record<string, TemporaryRow>; sessions: Record<string, any>; conversations: Record<string, any>; messages?: Record<string, any[]> };

/** The list row that knows the session best: the open conversation's live count updates `conversations` only and the sessions list
 *  row can lag behind it, so the one with more messages (then the newer transcript) is what the person is looking at. */
export function listRowOf(state: Pick<WitnessState, "sessions" | "conversations">, id: string): Record<string, any> | undefined {
  const [a, b] = [state.sessions?.[id], state.conversations?.[id]];
  if (!a || !b) return a ?? b;
  const [ac, bc] = [a.message_count ?? 0, b.message_count ?? 0];
  return ac !== bc ? (ac > bc ? a : b) : (a.transcript_revision ?? 0) >= (b.transcript_revision ?? 0) ? a : b;
}

/** What a Delete now names right now, from a store state. */
export function deleteWitness(state: WitnessState, id: string): DeleteWitness {
  return { rev: heldRev(state.temporarySessions?.[id], learnedRev.get(id)), ...messagesWitness(listRowOf(state, id), state.messages?.[id]) };
}

/** The dialog of Delete now opened: what the person sees now is what its press names, whenever they confirm. */
export function holdDeleteWitness(state: WitnessState, id: string): void {
  heldDelete.set(id, deleteWitness(state, id));
}

/** The dialog closed without a press. */
export function releaseDeleteWitness(id: string): void {
  heldDelete.delete(id);
}

/** The sim's window seam for the press memory (store/__tests__/sim/windowSlots.ts). */
export function __temporarySimSlots() {
  type Slots = { windowId: string | null; lastSeq: number; learnedRev: Map<string, number>; heldDelete: Map<string, DeleteWitness> };
  return {
    fresh: (): Slots => ({ windowId: null, lastSeq: 0, learnedRev: new Map(), heldDelete: new Map() }),
    get: (): Slots => ({ windowId, lastSeq, learnedRev: new Map(learnedRev), heldDelete: new Map(heldDelete) }),
    set: (s: object) => {
      const slots = s as Slots;
      windowId = slots.windowId; lastSeq = slots.lastSeq;
      learnedRev.clear(); for (const [k, v] of slots.learnedRev) learnedRev.set(k, v);
      heldDelete.clear(); for (const [k, v] of slots.heldDelete) heldDelete.set(k, v);
    },
  };
}

/** A Make temporary the server ignored because the session was kept since the person looked: said in one line, where a refused mark
 *  is said. A replay it ignored by its seq is silent. */
export function reportMarkIgnored(): void {
  reportMarkFailure(new Error("it was kept since you looked"));
}

export function createTemporarySlice(deps: { leaveSelection: (draft: any, id: string) => void; read: () => { sessions: Record<string, any>; conversations: Record<string, any> } }): TemporarySliceActions {
  return {
    markTemporary: asyncAction(function (this: Draft, id: string) {
      // The revision this window saw: the feed's row (a kept session's too), or what the last answer carried.
      const held = this.temporarySessions[id];
      const press = newPress({ rev: heldRev(held, learnedRev.get(id)) });
      // The painted row is the person's own mark, until the feed brings the server's row.
      if (!held || held.phase === "kept") this.temporarySessions[id] = { _id: id, conversation_id: id, phase: "active", created_at: held?.created_at ?? Date.now() };
      return { press };
    }) as unknown as TemporarySliceActions["markTemporary"],
    keepTemporary: asyncAction(function (this: Draft, id: string) {
      delete this.temporarySessions[id];
      setHidden(this, id, null);
      return { press: newPress({}) };
    }) as unknown as TemporarySliceActions["keepTemporary"],
    deleteTemporaryNow: asyncAction(function (this: Draft, id: string) {
      const row = this.temporarySessions[id];
      // What the person was looking at: the dialog's, when it captured one as it opened, else what the window holds now.
      const held = heldDelete.get(id);
      heldDelete.delete(id);
      const press = newPress(held ?? deleteWitness(this as unknown as WitnessState, id));
      if (!row || row.phase !== "active") return { press };
      const now = Date.now();
      row.phase = "expired";
      row.expired_at = now;
      row.delete_at = now + GRACE_MS;
      // Gone from the lists, so the conversation on screen moves on, as Delete for good does.
      deps.leaveSelection(this, id);
      setHidden(this, id, now);
      return { press };
    }) as unknown as TemporarySliceActions["deleteTemporaryNow"],
    settleDeleteNow: sync(function (this: Draft, id: string, outcome: DeleteNowOutcome) {
      if (!outcome || outcome.status === "expired") return;
      // The server did not expire it (busy, revived by a new message, or permanent), so the hiding this window painted goes first,
      // whether or not the row is still here: a Keep on another device takes the row out of the feed and the hiding would stay.
      releaseHidden(this, id);
      const row = this.temporarySessions[id];
      if (!row || row.phase !== "expired") return;
      delete row.expired_at;
      delete row.delete_at;
      if (outcome.status === "permanent") {
        row.phase = "permanent";
        row.permanent_reason = outcome.reason ?? "other";
      } else {
        row.phase = "active";
      }
    }) as unknown as TemporarySliceActions["settleDeleteNow"],
    settleMarkIgnored: sync(function (this: Draft, id: string, held: { phase?: string }) {
      // The server ignored a Make temporary and holds the session as a kept one: the row this window painted goes. The revision the
      // answer carried is learned (learnRev), so the next press names it whether or not the feed holds the row.
      if (held.phase !== "permanent" || this.temporarySessions[id]?.phase !== "active") return;
      delete this.temporarySessions[id];
      // The mark's own lock on the row it created: no row of the server's will ever come to retire it.
      delete this.pending[`temporarySessions:${id}`];
    }) as unknown as TemporarySliceActions["settleMarkIgnored"],
    settleKept: sync(function (this: Draft, id: string, answer: { rev?: number } | null | undefined) {
      // The Keep took the row out of the store, which left an exclude on it that hides the feed's row for good (the feed now sends
      // kept rows too, and an exclude is lifted only by a feed that stops sending the row).
      const lock = this.pending[`temporarySessions:${id}`] as { type?: string } | undefined;
      if (lock?.type === "exclude") delete this.pending[`temporarySessions:${id}`];
      if (this.temporarySessions[id]) return;
      this.temporarySessions[id] = { _id: id, conversation_id: id, phase: "kept", ...(typeof answer?.rev === "number" ? { rev: answer.rev } : {}) } as TemporaryRow;
    }) as unknown as TemporarySliceActions["settleKept"],
    stampPostCreateTemporary: sync(function (this: Draft, id: string) {
      for (const table of [this.sessions, this.conversations]) if (table[id]) table[id]._postCreateTemporary = true;
    }) as unknown as TemporarySliceActions["stampPostCreateTemporary"],
    clearPostCreateTemporary: sync(function (this: Draft, id: string) {
      dropTemporaryIntentEverywhere(this, id, "clearPostCreateTemporary", deps.read);
    }) as unknown as TemporarySliceActions["clearPostCreateTemporary"],
    hasPostCreateTemporary: (ids: string[]) => {
      const now = deps.read();
      // The switch counts too: one turned off and on again while the create was in flight has the switch on and no create's mark.
      return ids.some((id) => isTemporaryStub(now.sessions[id]) || isTemporaryStub(now.conversations[id]));
    },
    dismissTemporaryNotice: asyncAction(function (this: Draft, id: string) {
      delete this.temporarySessions[id];
    }) as unknown as TemporarySliceActions["dismissTemporaryNotice"],
    setTemporaryIdle: asyncAction(function (this: Draft, idleMs: number) {
      this.temporarySettings = { default_idle_ms: DEFAULT_TEMPORARY_IDLE_MS, ...this.temporarySettings, idle_ms: idleMs };
    }) as unknown as TemporarySliceActions["setTemporaryIdle"],
  };
}
