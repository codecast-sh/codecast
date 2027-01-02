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
import { notePress, serverTimeNow, supersedePresses, type DeleteNowOutcome, type ReadStamp } from "./temporaryDelete";
import { DEFAULT_TEMPORARY_IDLE_MS, heldRev, type KeepAnswer, type TemporaryRow } from "@codecast/shared/contracts/temporarySessions";

const GRACE_MS = 24 * 60 * 60_000;

/** What the Temporary switch leaves on a new session's row (InboxSession), local only. */
export type TemporaryIntentFields = {
  // The composer's switch (components/temporary); the create makes the session temporary.
  _temporary?: boolean;
  // The switch's intent, until the create has a real id and the mark is sent (like _postCreateBucketId, it survives a parked
  // create and a reload).
  _postCreateTemporary?: boolean;
};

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
  /** Delete now: hidden at once, its rows go a day later (Keep still works in that day). Rejects while its agent runs. The session on
   *  screen stays on screen: the press moves the view on (leaveDeletedSession) only once the server has accepted the delete, as the
   *  phone does, so a refusal is read over the session it is about. */
  deleteTemporaryNow: (id: string) => Promise<DeleteNowOutcome>;
  /** The server accepted Delete now: when the session is the one on screen, the view moves on, as Delete for good does. A view the
   *  person has moved to another session meanwhile stays where it is. */
  leaveDeletedSession: (id: string) => void;
  /** The server refused Delete now: busy puts the session back on its clock, permanent turns its row into the notice of what kept it
   *  (an answer of expired leaves the paint). The locks the write painted are not touched here: they settle on the answer in every
   *  window (ackSettledLocks), which retires them on the first push after it. Written by makeDispatchBinding through
   *  settleDeleteNowAnswer, never dispatched. */
  settleDeleteNow: (id: string, outcome: DeleteNowOutcome) => void;
  /** The server ignored a Make temporary (sent again, or the session was kept since the person looked) and holds the session
   *  ordinary: the painted row goes. Never dispatched. */
  settleMarkIgnored: (id: string, held: { phase?: string; rev?: number; reason?: string }) => void;
  /** The server answered a Keep: the lock the Keep left on the session's row goes, and the row is the kept one the answer names, so
   *  every later state the feed brings (a Make temporary from another device, a Delete now) shows here as it comes. A row this window
   *  painted since (a Make temporary pressed behind the Keep) stays. Never dispatched. */
  settleKept: (id: string, answer: KeepAnswer | null | undefined) => void;
  /** The server answered a dismissed notice: the lock the dismissal left on the row goes. Never dispatched. */
  settleDismissed: (id: string) => void;
  /** The server refused a Make temporary for good: the painted row goes and the kept row it replaced comes back. Never dispatched. */
  restoreRefusedMark: (id: string) => void;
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
export type Press = { window: string; seq: number; rev?: number | null; messages?: number | null; transcript?: number | null; tail?: string | null; at?: number };
export type DeleteWitness = { rev: number | null; messages: number | null; transcript: number | null; tail: string | null };
/** What the dialog held: the witness, and the reading of the server's clock its read gave. */
type HeldDelete = DeleteWitness & { stamp?: ReadStamp };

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
const heldDelete = new Map<string, HeldDelete>();
/** What a Make temporary painted over, per session, until the server answers it: the kept row it replaced, or null when nothing was
 *  there. A refusal for good puts it back (restoreRefusedMark). */
const paintedOver = new Map<string, TemporaryRow | null>();

// How a window re-reads the newest messages of a session it shows: registered by the hook that feeds them (useConversationMessages)
// while it is mounted. A Delete now the server refused because the window's messages differ from its own is followed by one such
// read, so that the person's next press names what the server holds.
const tailRefetchers = new Map<string, () => void>();

/** The hook that feeds a conversation's messages offers its re-read; returns what takes it back. */
export function registerTailRefetcher(id: string, refetch: () => void): () => void {
  tailRefetchers.set(id, refetch);
  return () => { if (tailRefetchers.get(id) === refetch) tailRefetchers.delete(id); };
}

/** Re-read the newest messages of a session this window shows (nothing happens when none is mounted). */
export function requestTailRefetch(id: string): void {
  tailRefetchers.get(id)?.();
}

/** The one way out of what a write left on a row of this collection. A Keep, a dismissed notice and a Make temporary that painted a
 *  row each plant a lock on it when they take the row out or put one in, and an answer (or a refusal) is what retires it: a lock left
 *  behind hides every later state of the session in this window. `all` takes the field locks of a Delete now too (a refusal whose
 *  paint is being replaced as a whole). */
function releaseRowLocks(draft: { pending: Record<string, unknown> }, id: string, all = false): void {
  const key = `temporarySessions:${id}`;
  const lock = draft.pending[key] as { type?: string } | undefined;
  if (lock && (all || lock.type === "exclude")) delete draft.pending[key];
  if (all) for (const k of Object.keys(draft.pending)) if (k.startsWith(`${key}:`)) delete draft.pending[k];
}

/** Whether an answer is older than the row the feed already delivered: its revision is below the row's, so the row is newer than what
 *  the server answered and the answer says nothing about it. An answer or a row without one is not compared. */
const behind = (row: { rev?: number } | undefined, answer: { rev?: number } | null | undefined): boolean =>
  typeof row?.rev === "number" && typeof answer?.rev === "number" && answer.rev < row.rev;

/** The press of a button: made when it is pressed and returned from the action, which the engine keeps unchanged in the outbox and
 *  hands the server on every send, so a write sent again is told from a new press. */
function newPress(witness: Omit<Press, "window" | "seq">): Press {
  return { window: (windowId ??= newWindowId()), seq: ++lastSeq, ...witness };
}

/** The server answered a Make temporary: the paint is the row's now (or the ignored answer settled it), so a refusal has nothing to restore. */
export function forgetPaint(id: string): void {
  paintedOver.delete(id);
}

/** What the server answered with for a row's revision (every answer of the three presses carries it). */
export function learnRev(id: string, rev: unknown): void {
  if (typeof rev !== "number") return;
  learnedRev.set(id, Math.max(rev, learnedRev.get(id) ?? 0));
  if (learnedRev.size > LEARNED_MEMORY) learnedRev.delete(learnedRev.keys().next().value as string);
}

/** The dialog of Delete now opened, after the review (store/temporaryReview) read the end of the session: its press names the three
 *  values of that read, whenever the person confirms. A message that arrives behind the dialog is not seen by the person, and the
 *  server refuses it. */
export function holdDeleteWitness(state: { temporarySessions: Record<string, TemporaryRow> }, id: string, witness: { messages: number; transcript: number; tail: string }, stamp?: ReadStamp): void {
  heldDelete.set(id, { rev: heldRev(state.temporarySessions?.[id], learnedRev.get(id)), ...witness, ...(stamp ? { stamp } : {}) });
}

/** The dialog closed without a press. */
export function releaseDeleteWitness(id: string): void {
  heldDelete.delete(id);
}

/** The sim's window seam for the press memory (store/__tests__/sim/windowSlots.ts). */
export function __temporarySimSlots() {
  type Slots = { windowId: string | null; lastSeq: number; learnedRev: Map<string, number>; heldDelete: Map<string, DeleteWitness>; paintedOver: Map<string, TemporaryRow | null>; tailRefetchers: Map<string, () => void> };
  return {
    fresh: (): Slots => ({ windowId: null, lastSeq: 0, learnedRev: new Map(), heldDelete: new Map(), paintedOver: new Map(), tailRefetchers: new Map() }),
    get: (): Slots => ({ windowId, lastSeq, learnedRev: new Map(learnedRev), heldDelete: new Map(heldDelete), paintedOver: new Map(paintedOver), tailRefetchers: new Map(tailRefetchers) }),
    set: (s: object) => {
      const slots = s as Slots;
      windowId = slots.windowId; lastSeq = slots.lastSeq;
      learnedRev.clear(); for (const [k, v] of slots.learnedRev) learnedRev.set(k, v);
      heldDelete.clear(); for (const [k, v] of slots.heldDelete) heldDelete.set(k, v);
      paintedOver.clear(); for (const [k, v] of slots.paintedOver) paintedOver.set(k, v);
      tailRefetchers.clear(); for (const [k, v] of slots.tailRefetchers ?? []) tailRefetchers.set(k, v);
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
      supersedePresses(id);
      const held = this.temporarySessions[id];
      const press = newPress({ rev: heldRev(held, learnedRev.get(id)) });
      // The painted row is the person's own mark, until the feed brings the server's row.
      if (!held || held.phase === "kept") {
        paintedOver.set(id, held ? { ...held } : null);
        this.temporarySessions[id] = { _id: id, conversation_id: id, phase: "active", created_at: Date.now() };
      }
      return { press };
    }) as unknown as TemporarySliceActions["markTemporary"],
    keepTemporary: asyncAction(function (this: Draft, id: string) {
      // The revision this window saw, read before the row goes: a Keep that names it is the window's last change to the row, which its
      // next press follows. A Keep that names another, or none, still applies but is no one's last change.
      supersedePresses(id);
      const press = newPress({ rev: heldRev(this.temporarySessions[id], learnedRev.get(id)) });
      delete this.temporarySessions[id];
      setHidden(this, id, null);
      return { press };
    }) as unknown as TemporarySliceActions["keepTemporary"],
    deleteTemporaryNow: asyncAction(function (this: Draft, id: string) {
      const row = this.temporarySessions[id];
      // What the person was looking at: the dialog's, taken from the server's read when it opened. A press with none (the dialog never
      // opened, or the read never came) names no messages, which the server answers as "the latest messages haven't loaded".
      const held = heldDelete.get(id);
      heldDelete.delete(id);
      const { stamp, ...witness } = held ?? { rev: heldRev(row, learnedRev.get(id)), messages: null, transcript: null, tail: null, stamp: undefined };
      // `at` is the press's own time on the server's clock (store/temporaryDelete ReadStamp): a send the connection held back is refused for it.
      const press = newPress({ ...witness, ...(stamp ? { at: serverTimeNow(stamp) } : {}) });
      notePress(id, `${press.window}:${press.seq}`);
      const now = Date.now();
      if (!row || row.phase !== "active") return { press };
      row.phase = "expired";
      row.expired_at = now;
      row.delete_at = now + GRACE_MS;
      // Gone from the lists. The conversation on screen stays until the server answers (leaveDeletedSession), so a refusal lands on it.
      setHidden(this, id, now);
      return { press };
    }) as unknown as TemporarySliceActions["deleteTemporaryNow"],
    leaveDeletedSession: sync(function (this: Draft, id: string) {
      if ((this as unknown as { currentSessionId?: string | null }).currentSessionId !== id) return;
      deps.leaveSelection(this, id);
    }) as unknown as TemporarySliceActions["leaveDeletedSession"],
    settleDeleteNow: sync(function (this: Draft, id: string, outcome: DeleteNowOutcome) {
      if (!outcome || outcome.status === "expired") return;
      // The server did not expire it (busy, revived by a new message, or permanent), so the hiding this window painted goes first,
      // whether or not the row is still here: a Keep on another device takes the row out of the feed and the hiding would stay.
      releaseHidden(this, id);
      const row = this.temporarySessions[id];
      // An answer older than the row the feed has brought since says nothing about it.
      if (behind(row, outcome)) return;
      // A write that failed for good: the engine put the phase back, and the clock it painted is still on the row.
      if (outcome.status === "changed" && row?.phase === "active") { delete row.expired_at; delete row.delete_at; }
      if (outcome.status === "permanent" && outcome.reason === "kept" && (!row || row.phase === "expired" || row.phase === "permanent")) {
        // The person's own Keep, here or on another device: the kept row, as the feed sends it, and no notice (a kept session has
        // nothing to dismiss). Whole, so the paint's field lock has nothing of its own left to hold.
        this.temporarySessions[id] = { _id: id, conversation_id: id, phase: "kept", ...(typeof outcome.rev === "number" ? { rev: outcome.rev } : {}) } as TemporaryRow;
        releaseRowLocks(this, id);
        return;
      }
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
    settleMarkIgnored: sync(function (this: Draft, id: string, held: { phase?: string; rev?: number; reason?: string }) {
      // The server ignored a Make temporary and holds the session as a permanent one: the row this window painted goes. When it was
      // kept since the person looked, the kept row takes its place (a replay says nothing of what the row is: the Keep's own answer
      // or the feed brings it). The revision the answer carried is learned (learnRev), so the next press names it whether or not the
      // feed holds the row.
      const row = this.temporarySessions[id];
      if (held.phase !== "permanent" || row?.phase !== "active" || behind(row, held)) return;
      if (held.reason === "kept") this.temporarySessions[id] = { _id: id, conversation_id: id, phase: "kept", ...(typeof held.rev === "number" ? { rev: held.rev } : {}) } as TemporaryRow;
      else delete this.temporarySessions[id];
      // The mark's own lock on the row it created: no row of the server's will ever come to retire it.
      releaseRowLocks(this, id, true);
    }) as unknown as TemporarySliceActions["settleMarkIgnored"],
    settleKept: sync(function (this: Draft, id: string, answer: KeepAnswer | null | undefined) {
      // The Keep took the row out of the store, which left an exclude on it that hides the feed's row for good (the feed now sends
      // kept rows too, and an exclude is lifted only by a feed that stops sending the row).
      releaseRowLocks(this, id);
      if (this.temporarySessions[id]) return;
      const rev = typeof answer?.rev === "number" ? { rev: answer.rev } : {};
      // A Keep the server ignored (a resent one the session has moved past: the phone made it temporary again, or it expired) says
      // what the row is now, and it is not kept. Its answer draws that row here, since no push is coming for a feed that did not
      // change while this Keep's lock held it back, and a kept row stored instead would sit over it.
      if (answer?.phase === "active" || answer?.phase === "expired") {
        this.temporarySessions[id] = {
          _id: id, conversation_id: id, phase: answer.phase, created_at: answer.created_at ?? Date.now(), ...rev,
          ...(answer.phase === "expired" ? { expired_at: answer.expired_at, delete_at: answer.delete_at } : {}),
        } as TemporaryRow;
        return;
      }
      // Anything else that is not a kept session (being deleted, or kept by something pointing at it) is the feed's to draw.
      if (typeof answer?.phase === "string" && (answer.phase !== "permanent" || (answer.permanent_reason ?? "kept") !== "kept")) return;
      this.temporarySessions[id] = { _id: id, conversation_id: id, phase: "kept", ...rev } as TemporaryRow;
    }) as unknown as TemporarySliceActions["settleKept"],
    settleDismissed: sync(function (this: Draft, id: string) {
      // Dismissing took the row out of the store, which left the same exclude: a session that comes back (kept rows stay in the feed,
      // and a new mark makes one again) shows from here on.
      releaseRowLocks(this, id);
    }) as unknown as TemporarySliceActions["settleDismissed"],
    restoreRefusedMark: sync(function (this: Draft, id: string) {
      // The server refused this window's Make temporary for good (a session that started a subagent, one something points at): the
      // row it painted goes, and the kept row it painted over comes back, whole and with its revision (a field-by-field rollback
      // leaves a phase lock that hides the next Keep). Only while the paint is still what the store holds: a row the feed brought since
      // has a revision and is the server's word.
      const was = paintedOver.get(id);
      paintedOver.delete(id);
      if (was === undefined) return;
      const row = this.temporarySessions[id];
      if (row && !(row.phase === "active" && row.rev === undefined)) return;
      releaseRowLocks(this, id, true);
      if (was) this.temporarySessions[id] = was;
      else delete this.temporarySessions[id];
    }) as unknown as TemporarySliceActions["restoreRefusedMark"],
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
