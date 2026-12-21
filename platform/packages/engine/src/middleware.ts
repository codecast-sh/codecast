import { defaultStampClock, type StampClock } from "./stampClock";
import { watchFieldWrites, type FieldWrite } from "./sameValueWrites";
import { withServerRows } from "./serverRows";
import { create as mutativeCreate, type Patch } from "mutative";
import { revokedDraftPaths } from "./freeze";
import { deriveRegistryMaps, type RegistryMaps } from "./registry";
import { defaultIsServerId } from "./cacheContract";
export { defaultIsServerId };
import {
  SHARD_PENDING_KEY,
  diffShardLocks,
  emptySharded,
  isSharded,
  lockOf,
  forEachLock,
  setLock,
  lockRowId,
  normalizeSharded,
  rowOf,
  shardPos,
  shardedEditor,
  toLogicalPatches,
  withRow,
  type Sharded,
} from "./shards";
import { baseFor, lockSaw, newLockId, sameLock, sameShape, seenValue } from "./syncProtocol";
import { createUndoController, enumerateTouchedCells, type UndoController } from "./undo";
export { enumerateTouchedCells, type TouchedCell, type TouchedCellShape, type CellShapeKind } from "./undo";
import { markUndoOutboxRefused, resetUndoHistory } from "./undoStack";
import { claimAdoption, claimOutboxOwner, defaultLockManager, liveOutboxOwners, newOutboxOwnerId, ownedByAnotherLiveWindow, type LockManagerLike } from "./outboxOwner";
import type {
  ActionFieldLock,
  ActionTeeMeta,
  DispatchFn,
  ReplicatedWrite,
  IDBWriteFn,
  OutboxEnqueueFn,
  OutboxEntry,
  OutboxLoadFn,
  OutboxUpdateFn,
  OutboxRemoveFn,
  PendingEntry,
  PlatformConfig,
} from "./types";

type DispatchBinding = {
  epoch: number;
  fn: DispatchFn;
  owner?: object;
};
type ReceiptWaiter = {
  promise: Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};

export class StaleDispatchBindingError extends Error {
  constructor() {
    super("Dispatch binding changed while work was in flight");
    this.name = "StaleDispatchBindingError";
  }
}

export class CommandReceiptRejectedError extends Error {
  readonly code: string;
  readonly correction?: unknown;

  constructor(rejection: { code: string; message: string; correction?: unknown }) {
    super(rejection.message);
    this.name = "CommandReceiptRejectedError";
    this.code = rejection.code;
    this.correction = rejection.correction;
  }
}

// An asyncAction fired while no dispatch binding exists. `parked: true` means
// the write is durably queued in the outbox and WILL deliver on the next drain
// — callers should treat that as "pending", not "failed" (don't revert local
// state, don't toast). `parked: false` means the write is genuinely gone.
export class DispatchNotWiredError extends Error {
  parked: boolean;
  constructor(action: string, parked: boolean) {
    super(
      parked
        ? `Dispatch not wired — "${action}" parked for later delivery`
        : `Dispatch not wired — "${action}" was dropped (no outbox)`,
    );
    this.name = "DispatchNotWiredError";
    this.parked = parked;
  }
}

// A dispatch held back because an earlier write it must follow is parked in
// the outbox after a failed send. It stays parked too, and the next drain
// delivers both in their causal (ts) order. Pending, not failed.
export class DispatchHeldError extends Error {
  readonly parked = true;
  constructor(action: string) {
    super(`"${action}" held behind an earlier parked write; it delivers on the next drain`);
    this.name = "DispatchHeldError";
  }
}

// A failed send that a later send ordered after it (an undo of it) already
// overtook on the wire. Retrying would land it after its own reversal, so it
// stops: the reversal leaves the server where it was before this write.
export class DispatchOvertakenError extends Error {
  constructor(action: string, readonly cause: unknown) {
    super(`"${action}" failed after a later write that reverses it was sent; not retried`);
    this.name = "DispatchOvertakenError";
  }
}

export function isParkedDispatchError(error: unknown): error is DispatchNotWiredError | DispatchHeldError {
  return (error instanceof DispatchNotWiredError && error.parked) || error instanceof DispatchHeldError;
}

function isBrowserEventLike(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const EventCtor = typeof Event === "function" ? Event : null;
  if (EventCtor && value instanceof EventCtor) return true;
  const nativeEvent = (value as { nativeEvent?: unknown }).nativeEvent;
  return !!EventCtor && nativeEvent instanceof EventCtor;
}

// React passes its event object into a directly-bound callback even when that
// callback declares no arguments. For local actions that is harmless to the
// action body, but the middleware also persists invocation args in IndexedDB;
// a SyntheticEvent's nested PointerEvent is not structured-cloneable. Normalize
// only this provably-extraneous shape. Parameterized actions keep their exact
// args, so no business input is truncated based on Function.length.
function normalizeZeroArgumentEventCall(fn: Function, args: any[]): any[] {
  return fn.length === 0 && args.length === 1 && isBrowserEventLike(args[0])
    ? []
    : args;
}

const ACTION_FLAG = Symbol("action");
const ASYNC_ACTION_FLAG = Symbol("asyncAction");
const RECEIPT_ASYNC_ACTION_FLAG = Symbol("receiptAsyncAction");
const SYNC_FLAG = Symbol("sync");

type ReceiptActionEnvelope = {
  receiptActionVersion: 1;
  commandId: string;
  localResult?: unknown;
};

type PublicCommandReceipt = {
  commandId: string;
  status: "acknowledged" | "rejected";
  result?: unknown;
  rejection?: { code: string; message: string; correction?: unknown };
};

// Outside effects an action body asks for (a message to sibling windows, a
// sound). A body runs on a draft that may never commit: an undo engine's vet
// can throw a redo's draft away after the body ran. So an effect asked for
// while a body runs waits for that body's commit and is dropped with its
// draft; one asked for outside any body runs at once.
const commitEffectFrames: Array<Array<() => void>> = [];

export function afterCommit(effect: () => void): void {
  const frame = commitEffectFrames[commitEffectFrames.length - 1];
  if (frame) frame.push(effect);
  else effect();
}

function runCommitEffects(key: string, effects: Array<() => void>): void {
  for (const effect of effects) {
    try {
      effect();
    } catch (error) {
      console.error(`[local-first] commit effect failed (action=${key})`, error);
    }
  }
}

export function action<T extends (...args: any[]) => any>(fn: T): T {
  (fn as any)[ACTION_FLAG] = true;
  return fn;
}

/** Like action(), but returns a Promise that resolves to the server dispatch result. */
export function asyncAction<T extends (...args: any[]) => any>(fn: T): T {
  (fn as any)[ASYNC_ACTION_FLAG] = true;
  return fn;
}

/**
 * A result-dependent, server-deduplicated action. Unlike ordinary asyncAction,
 * an unwired call remains pending while its durable outbox entry waits for a
 * dispatch binding. The exact command id is persisted with that entry, and the
 * original promise resolves from the durable server receipt after replay.
 */
export function receiptAsyncAction<T extends (...args: any[]) => any>(fn: T): T {
  (fn as any)[ASYNC_ACTION_FLAG] = true;
  (fn as any)[RECEIPT_ASYNC_ACTION_FLAG] = true;
  return fn;
}

export function sync<T extends (...args: any[]) => any>(fn: T): T {
  (fn as any)[SYNC_FLAG] = true;
  return fn;
}

function isAction(fn: any): boolean {
  return typeof fn === "function" && fn[ACTION_FLAG] === true;
}

function isAsyncAction(fn: any): boolean {
  return typeof fn === "function" && fn[ASYNC_ACTION_FLAG] === true;
}

function isReceiptAsyncAction(fn: any): boolean {
  return typeof fn === "function" && fn[RECEIPT_ASYNC_ACTION_FLAG] === true;
}

function isSync(fn: any): boolean {
  return typeof fn === "function" && fn[SYNC_FLAG] === true;
}

/** How a creator entry runs through the middleware. */
export type ActionFlags = { act: boolean; asyncAct: boolean; receipt: boolean; syn: boolean };

export function flagsOf(fn: any): ActionFlags {
  return { act: isAction(fn), asyncAct: isAsyncAction(fn), receipt: isReceiptAsyncAction(fn), syn: isSync(fn) };
}

/**
 * What kind of creator a function is: the raw creator or the wrapped store
 * function (the wrapper carries the same flags). Lets a guard enumerate a
 * store's actions.
 */
export function actionKind(fn: unknown): "action" | "asyncAction" | "receipt" | "sync" | null {
  if (typeof fn !== "function") return null;
  if (isReceiptAsyncAction(fn)) return "receipt";
  if (isAsyncAction(fn)) return "asyncAction";
  if (isAction(fn)) return "action";
  if (isSync(fn)) return "sync";
  return null;
}

function copyActionFlags(from: any, to: any): void {
  for (const flag of [ACTION_FLAG, ASYNC_ACTION_FLAG, RECEIPT_ASYNC_ACTION_FLAG, SYNC_FLAG]) {
    if (from[flag] === true) to[flag] = true;
  }
}

const SINGLETON_KEY = "_";


function setNested(obj: any, path: (string | number)[], value: any): any {
  if (path.length === 0) return value;
  const result = typeof obj === "object" && obj !== null ? { ...obj } : {};
  const [head, ...tail] = path;
  result[head] = setNested(result[head], tail, value);
  return result;
}

export type GroupPatchesContext = {
  tableMap: RegistryMaps["dispatchTableMap"];
  fieldToTable: RegistryMaps["dispatchFieldTableMap"];
  isServerId: (id: string) => boolean;
};

export function groupPatchesByTable(
  patches: Patch[],
  state: any,
  ctx: GroupPatchesContext,
): Record<string, Record<string, Record<string, any>>> {
  const result: Record<string, Record<string, Record<string, any>>> = {};
  const { tableMap: TABLE_MAP, fieldToTable: FIELD_TO_TABLE, isServerId } = ctx;

  for (const patch of patches) {
    if (patch.op !== "replace" && patch.op !== "add" && patch.op !== "remove") continue;
    const path = patch.path as (string | number)[];
    if (path.length < 1) continue;

    // A cleared field must reach the server as an explicit null tombstone:
    // mutative encodes `obj.f = undefined` as replace-with-undefined and
    // `delete obj.f` as a remove op, and the dispatch sanitizer drops undefined
    // keys from the payload — without the null, the clear silently never
    // syncs (the server-side applyPatches turns null into a field removal).
    // Field-level removes pass the op gate above; record-level removes
    // (collection path.length === 2) still fall out at the length checks.
    const value = patch.value === undefined ? null : patch.value;

    const storeKey = String(path[0]);

    const fieldMapping = FIELD_TO_TABLE[storeKey];
    if (fieldMapping && state) {
      result[fieldMapping.table] ??= {};
      result[fieldMapping.table][SINGLETON_KEY] ??= {};
      result[fieldMapping.table][SINGLETON_KEY][storeKey] = state[storeKey] === undefined ? null : state[storeKey];
      continue;
    }

    if (path.length < 2) continue;
    const mapping = TABLE_MAP[storeKey];
    if (!mapping) continue;

    const { table, kind } = mapping;
    result[table] ??= {};

    if (kind === "collection") {
      if (path.length < 3) continue;
      const rowId = String(path[1]);
      // Skip stub ids — server can't act on them. Once the row is rekeyed to
      // its real server id, subsequent patches will dispatch normally.
      if (!isServerId(rowId)) continue;
      const field = String(path[2]);
      if (mapping.fields && !mapping.fields.includes(field)) continue;
      const nested = path.slice(3);

      result[table][rowId] ??= {};
      if (nested.length === 0) {
        result[table][rowId][field] = value;
      } else {
        result[table][rowId][field] = setNested(
          result[table][rowId][field] ?? {},
          nested,
          value
        );
      }
    } else {
      const field = String(path[1]);
      const nested = path.slice(2);

      result[table][SINGLETON_KEY] ??= {};
      if (nested.length === 0) {
        result[table][SINGLETON_KEY][field] = value;
      } else {
        result[table][SINGLETON_KEY][field] = setNested(
          result[table][SINGLETON_KEY][field] ?? {},
          nested,
          value
        );
      }
    }
  }

  return result;
}

const RETRY_DELAYS = [1000, 2000, 4000];

// A rejection from the server client means the backend ANSWERED — network drops
// never reject (a live socket client re-queues those internally across
// reconnects). Answers split two ways:
//  - the function itself threw ("Uncaught Error: …") or the args failed
//    validation ("ArgumentValidationError"): deterministic — replaying the
//    identical payload can only fail the identical way, so the retry ladder and
//    the outbox re-drives just multiply the same refusal.
//  - backend system errors ("Your request timed out…", "Try again later"):
//    transient overload, carry neither marker, and stay retryable.
export function isPermanentDispatchError(error: unknown): boolean {
  if (error instanceof CommandReceiptRejectedError || error instanceof OutboxGaveUpError) return true;
  // A backend that says "retryable" outranks the text match below. A thrown
  // application error reaches the client with its data attached, so a rate
  // limit — the one refusal that WILL accept the identical payload a moment
  // later — would otherwise be read as terminal and dropped from the outbox.
  // Only an explicit `true` counts; everything else keeps the old, stricter
  // reading.
  if ((error as { data?: { retryable?: unknown } })?.data?.retryable === true) return false;
  const msg = String((error as { message?: unknown })?.message ?? error ?? "");
  return /\bUncaught\b|ArgumentValidationError|Could not find public function/.test(msg);
}

// How many boots a failed outbox entry survives before it's given up on.
// Each boot attempt already runs the full in-page retry ladder, so this
// bounds permanently-broken dispatches (they'd otherwise slow every page
// load forever) while letting writes stranded by an outage outlive reloads
// that happen during that same outage.
export const MAX_OUTBOX_BOOT_ATTEMPTS = 5;

/**
 * A parked write the outbox stopped replaying at the boot cap. To the app it
 * is as final as a refusal: nothing will deliver it, so its paint must come
 * back and the person must hear it did not land, the way a refusal is heard.
 */
export class OutboxGaveUpError extends Error {
  constructor(action: string, cause: unknown) {
    super(`"${action}" did not reach the server after ${MAX_OUTBOX_BOOT_ATTEMPTS} tries: ${String((cause as { message?: unknown })?.message ?? cause)}`);
    this.name = "OutboxGaveUpError";
  }
}

// Replay staleness ceiling. "Never drop user content" holds while delivery is
// still meaningful; replaying a message parked for over a week delivers it
// into a thread that has long moved on, which is its own kind of wrong.
// Dropped rows are logged with their content so nothing disappears silently.
export const OUTBOX_MAX_REPLAY_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// Actions carrying user-authored content that MUST reach the server — losing
// one silently drops something the user typed. These are never given up on:
// they ride the outbox until the server acknowledges them, however many
// reloads/outages that takes. The boot cap above only bounds low-stakes
// bookkeeping writes whose loss is recoverable and which must not slow every
// page load forever if permanently broken. A receipt-backed command is
// must-deliver by construction: the server dedups it on its command id, so
// unbounded retry is safe.
export function makeIsMustDeliverEntry(
  mustDeliverActions: ReadonlySet<string>,
  mustDeliverExtra?: (entry: OutboxEntry) => boolean,
): (entry: OutboxEntry) => boolean {
  return (entry: OutboxEntry) => {
    if (mustDeliverActions.has(entry.action)) return true;
    if (isReceiptActionEnvelope(entry.result)) return true;
    // Some must-deliver intents cannot be named by action alone (e.g. one
    // subcommand of a generic command action carries user-authored stakes);
    // the app supplies the predicate for those.
    return mustDeliverExtra ? mustDeliverExtra(entry) : false;
  };
}

// What to do with an outbox entry whose boot-time replay failed: keep it for
// the next boot with the attempt counted, or give up at the cap. Must-deliver
// entries are never dropped.
export function makeOutboxFailureDisposition(
  isMustDeliverEntry: (entry: OutboxEntry) => boolean,
): (entry: OutboxEntry) => { keep: boolean; entry: OutboxEntry } {
  return (entry: OutboxEntry) => {
    const attempts = (entry.attempts ?? 0) + 1;
    return {
      keep: isMustDeliverEntry(entry) || attempts < MAX_OUTBOX_BOOT_ATTEMPTS,
      entry: { ...entry, attempts },
    };
  };
}

function isReceiptActionEnvelope(value: unknown): value is ReceiptActionEnvelope {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<ReceiptActionEnvelope>;
  return candidate.receiptActionVersion === 1 &&
    typeof candidate.commandId === "string" &&
    candidate.commandId.length > 0;
}

function unwrapReceiptActionResponse(
  envelope: ReceiptActionEnvelope,
  response: unknown,
): unknown {
  if (!response || typeof response !== "object") {
    throw new Error("Receipt-aware dispatch returned no command receipt");
  }
  const receipt = response as Partial<PublicCommandReceipt>;
  if (receipt.commandId !== envelope.commandId) {
    throw new Error("Receipt-aware dispatch returned a mismatched command receipt");
  }
  if (receipt.status === "rejected") {
    if (!receipt.rejection?.code || !receipt.rejection.message) {
      throw new Error("Rejected command receipt is missing rejection details");
    }
    throw new CommandReceiptRejectedError(receipt.rejection);
  }
  if (receipt.status !== "acknowledged") {
    throw new Error("Receipt-aware dispatch returned an invalid command status");
  }
  return receipt.result;
}

export function outboxCoalesceKeyFor(
  action: string,
  args: any[],
  coalesceKeys: Record<string, (args: any[]) => string | null>,
): string | null {
  const derive = coalesceKeys[action];
  if (!derive) return null;
  try {
    return derive(args);
  } catch {
    return null;
  }
}

// How long a durable enqueue may stay uncommitted before storage is reported
// unhealthy. The dispatch path no longer waits on storage, so a slow or wedged
// IndexedDB degrades durability only — but silently degraded durability is how
// wedges go unnoticed for hours, so surface it. The target is a wedge — a
// write that never lands — never contention. A cold boot on a large cache
// replays its catch-up into the same database this write queues behind, and
// every window on the origin shares that database, so one enqueue routinely
// waits tens of seconds while every other write still commits. A ten-second
// deadline tripped on exactly that and raised the banner on every boot; a
// full minute is past anything contention explains.
export const STORAGE_WATCHDOG_MS = 60_000;

// When the watchdog timer fires far past its deadline, the event loop itself
// was paused (hidden/frozen tab, system sleep) — the measurement is the pause,
// not IndexedDB. Overshoot beyond this tolerance re-arms a short recheck
// instead of tripping; a genuinely stuck write still trips once the page is
// actually running.
export const STORAGE_WATCHDOG_MAX_TIMER_LAG_MS = 2_000;
export const STORAGE_WATCHDOG_RECHECK_MS = 1_000;

export const CURRENT_OUTBOX_OPERATION_SCHEMA_VERSION = 1;

/** Process-wide counts for soak streams (shared on globalThis across engine module instances): drain holds made by the
 *  args-named create rule, re-puts of rows whose put failed, mirrors dropped for a departed follower, and live sends
 *  held behind older rows. */
export const engineStats: { argCreateHolds: number; failedReputs: number; departedMirrors: number; heldLiveSends: number; afterNamesNewer: number } =
  ((globalThis as any).__engineStats ??= { argCreateHolds: 0, failedReputs: 0, departedMirrors: 0, heldLiveSends: 0, afterNamesNewer: 0 });
(engineStats as { afterNamesNewer?: number }).afterNamesNewer ??= 0;

export class UnsupportedOutboxOperationSchemaError extends Error {
  constructor(readonly entryId: string, readonly schemaVersion: number) {
    super(`Outbox ${entryId} uses unsupported operation schema ${schemaVersion}`);
    this.name = "UnsupportedOutboxOperationSchemaError";
  }
}

// Whether this bundle can send the row (assertSupportedOutboxOperationSchema).
function outboxOperationSchemaSupported(entry: OutboxEntry): boolean {
  const version = entry.operationSchemaVersion ?? 0;
  return version === 0 || version === CURRENT_OUTBOX_OPERATION_SCHEMA_VERSION;
}

function assertSupportedOutboxOperationSchema(entry: OutboxEntry): void {
  // Version 0 is the explicitly supported migration route for rows written
  // before the field existed. Version 1 is the concrete current shape.
  const version = entry.operationSchemaVersion ?? 0;
  if (version !== 0 && version !== CURRENT_OUTBOX_OPERATION_SCHEMA_VERSION) {
    throw new UnsupportedOutboxOperationSchemaError(entry.id, version);
  }
}

// Commands can predate the receipt envelope while their server still returns a
// receipt. Interpret a terminal rejection during replay so an upgraded client
// does not acknowledge it as success and leave the optimistic row protected
// forever.
function unwrapLegacyReceiptActionResponse(
  action: string,
  response: unknown,
  legacyReceiptActions: ReadonlySet<string>,
): unknown {
  if (!legacyReceiptActions.has(action) ||
      !response || typeof response !== "object") {
    return response;
  }
  const receipt = response as Partial<PublicCommandReceipt>;
  if (receipt.status === "rejected") {
    if (!receipt.rejection?.code || !receipt.rejection.message) {
      throw new Error("Rejected command receipt is missing rejection details");
    }
    throw new CommandReceiptRejectedError(receipt.rejection);
  }
  return response;
}

// The server rejects `undefined` anywhere in the payload. Action functions are
// free to leave optional args/return values as `undefined`, so normalize at
// the dispatch boundary instead of forcing every call site to do it.
function sanitizeForTransport(value: any): any {
  if (value === undefined) return null;
  if (Array.isArray(value)) return value.map(sanitizeForTransport);
  if (value && typeof value === "object") {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = sanitizeForTransport(v);
    }
    return out;
  }
  return value;
}

/** patchesNow's answer for a send whose every cell a later send owns. */
const NOTHING_LEFT = Symbol("nothing left to send");
// A refused cell a rollback names only to release the host's mirror on it.
const RELEASE_ONLY = Symbol("release only");

/** `grouped` without `cells` (table\0row\0field, or table\0row for a whole
 *  row value); the same object when none of them is in it. */
function withoutCells(grouped: Record<string, Record<string, any>> | undefined, cells: ReadonlySet<string>): Record<string, Record<string, any>> | undefined {
  if (!grouped || cells.size === 0) return grouped;
  let out: Record<string, Record<string, any>> | null = null;
  for (const [table, rows] of Object.entries(grouped)) {
    for (const [row, fields] of Object.entries(rows ?? {})) {
      const whole = !(fields && typeof fields === "object" && !Array.isArray(fields));
      const drop = whole
        ? cells.has(`${table}\u0000${row}`)
        : Object.keys(fields).some((f) => cells.has(`${table}\u0000${row}\u0000${f}`));
      if (!drop) continue;
      out ??= Object.fromEntries(Object.entries(grouped).map(([t, r]) => [t, { ...r }]));
      if (whole) {
        delete out[table]![row];
      } else {
        const kept = Object.fromEntries(Object.entries(fields).filter(([f]) => !cells.has(`${table}\u0000${row}\u0000${f}`)));
        if (Object.keys(kept).length > 0) out[table]![row] = kept;
        else delete out[table]![row];
      }
      if (Object.keys(out[table]!).length === 0) delete out[table];
    }
  }
  return out ?? grouped;
}

async function dispatchWithRetry(
  fn: DispatchFn,
  action: string,
  args: any,
  grouped: any,
  result: any,
  onError?: (action: string, error: unknown, args?: unknown) => void,
  retryDelays: number[] = RETRY_DELAYS,
  assertCurrent: () => void = () => {},
  // Asked after a transient failure, before the retry: false stops here.
  keepRetrying?: () => boolean,
  // Asked before every attempt: the row patches to send now (a later send may
  // own some of them by then), or NOTHING_LEFT when no cell is left to send.
  patchesNow?: () => any,
  // The locks the send planted, handed to the dispatch function (DispatchFn meta).
  locks?: readonly ActionFieldLock[],
  // Whether the outbox holding this send's row is still the one bound: a
  // success answered while only dispatch was rebound (offline and back) is
  // still a delivery of that row (F33); after an account switch it is stale.
  sameOutbox?: () => boolean,
  // Asked before every retry: true when another copy of this write was
  // acknowledged meanwhile (a drain's copy after a rebind, or the live one).
  // A delivered write never goes on the wire again (F36): the retry stops
  // and the send counts as delivered (outboxwide 286).
  delivered?: () => boolean,
  // Why this copy goes out again when the server already has it (meta.reason).
  reason?: "args-parity",
): Promise<any> {
  const lockMeta = locks?.length ? locks.filter((l) => l.lock !== undefined).map((l) => ({ key: l.key, lock: l.lock! })) : undefined;
  const meta = lockMeta || reason ? { locks: lockMeta ?? [], ...(reason ? { reason } : {}) } : undefined;
  const safeArgs = sanitizeForTransport(args);
  let safeGrouped = grouped !== undefined ? sanitizeForTransport(grouped) : undefined;
  const safeResult = result === undefined ? null : sanitizeForTransport(result);
  // Lifted out of the envelope here, in the one place every dispatch passes
  // through — the first send and every outbox replay. A transport that names
  // the command id as its own field can forward this argument without the app
  // having to remember that `result` also carries it.
  const commandId = isReceiptActionEnvelope(result) ? result.commandId : undefined;
  for (let attempt = 0; ; attempt++) {
    if (attempt > 0 && delivered?.()) return {};
    assertCurrent();
    if (patchesNow) {
      const now = patchesNow();
      if (now === NOTHING_LEFT) return {};
      safeGrouped = now !== undefined ? sanitizeForTransport(now) : undefined;
    }
    try {
      const response = await fn(action, safeArgs, safeGrouped, safeResult, commandId, meta);
      if (!sameOutbox?.()) assertCurrent();
      return response;
    } catch (e) {
      // A refusal is the server's answer, as a success is: it stands though
      // dispatch was rebound meanwhile, while the row's outbox is still bound
      // (mixed G4: a refused write's locks stayed over a row its create lost).
      const refused = isPermanentDispatchError(e);
      if (!(refused && sameOutbox?.())) assertCurrent();
      if (attempt >= retryDelays.length || refused) {
        if (!(refused && sameOutbox?.())) assertCurrent();
        onError?.(action, e, args);
        throw e;
      }
      if (keepRetrying && !keepRetrying()) throw new DispatchOvertakenError(action, e);
      await new Promise(r => setTimeout(r, retryDelays[attempt]));
      assertCurrent();
    }
  }
}

const sameValue = sameShape;
// A server value echoes a lock's value. A server may omit a cleared field
// where the lock holds null, so the two spellings of "clear" agree here.
const echoes = (server: unknown, value: unknown) => (server == null && value == null) || sameShape(server, value);

/**
 * The field locks one action planted: every field entry in `nextPending` that
 * is new or replaced, with the row value and lock it displaced. Kept with the
 * dispatch so a permanent refusal can undo exactly this action.
 */
export function collectActionFieldLocks(
  prevPending: Record<string, PendingEntry>,
  nextPending: Record<string, PendingEntry>,
  prevState: Record<string, any>,
  rowKeyOf: (key: string) => string = () => "_id",
): ActionFieldLock[] {
  const locks: ActionFieldLock[] = [];
  for (const [key, entry] of Object.entries(nextPending)) {
    if (!entry || prevPending[key] === entry) continue;
    const first = key.indexOf(":");
    if (first === -1) continue;
    const storeKey = key.slice(0, first);
    const slice = prevState[storeKey];
    const base = {
      key, storeKey, ts: entry.ts ?? 0,
      ...(entry.lock !== undefined ? { lock: entry.lock } : {}),
      ...(prevPending[key] ? { priorLock: prevPending[key] } : {}),
    };
    if (entry.type === "field") {
      // table:id:field, where the id may itself carry colons.
      const last = key.lastIndexOf(":");
      if (last <= first) continue;
      const recordId = key.slice(first + 1, last);
      const field = key.slice(last + 1);
      const rowKey = rowKeyOf(storeKey);
      const row = lockedRow(slice, recordId, rowKey);
      locks.push({ ...base, recordId, field, value: entry.value, prior: row?.[field], hadPrior: !!row && field in row, rowKey, ...(entry.base !== undefined ? { serverBase: entry.base } : {}), ...(entry.baseStale ? { baseStale: true as const } : {}) });
    } else if (entry.type === "include" || entry.type === "exclude") {
      const recordId = key.slice(first + 1);
      if (!Array.isArray(slice)) {
        // A collection row added or removed. A refusal takes the row back
        // out (or puts it back): on a delta collection the server's next
        // push never would, and the lock would keep a phantom row alive.
        const prior = slice && typeof slice === "object" ? (isSharded(slice) ? rowOf(slice, recordId) : slice[recordId]) : undefined;
        locks.push({
          ...base, recordId, field: "", value: entry.value,
          prior, hadPrior: prior !== undefined, membership: entry.type,
          // A large collection's locks live in shardPending, which this map does not hold: no view is claimed there,
          // and a refusal falls back to dropping the row's version.
          ...(entry.type === "exclude" && prior !== undefined && !isSharded(slice) ? serverViewOf(prior, prevPending, storeKey, recordId) : {}),
        });
        continue;
      }
      // A list row added or removed.
      const rowKey = rowKeyOf(storeKey);
      const index = slice.findIndex((r: any) => r?.[rowKey] === recordId);
      locks.push({
        ...base, recordId, field: "", value: entry.value,
        prior: index === -1 ? undefined : slice[index], hadPrior: index !== -1,
        membership: entry.type, rowKey, index,
      });
    }
  }
  return locks;
}

// The row a delete captured, as the server last showed it to this page: each cell an unconfirmed write held goes
// back to that write's server value (the newest seen, else its base), so a refused delete that puts the row back
// never shows a refused edit's optimistic value as the server's (RC36 soak 100248).
function serverViewOf(row: any, pending: Record<string, PendingEntry>, storeKey: string, recordId: string): Pick<ActionFieldLock, "serverPrior" | "serverView" | "unknownFields"> {
  if (!row || typeof row !== "object") return {};
  const prefix = `${storeKey}:${recordId}:`;
  let out: Record<string, unknown> | null = null;
  const unknown: string[] = [];
  for (const [k, e] of Object.entries(pending)) {
    if (!e || e.type !== "field" || !k.startsWith(prefix)) continue;
    const field = k.slice(prefix.length);
    if (field === "" || field.includes(":")) continue;
    const o = (out ??= { ...row });
    if (e.seen?.length) {
      const v = seenValue(e.seen[e.seen.length - 1]);
      if (v === undefined) delete o[field];
      else o[field] = v;
    } else if (e.base !== undefined && !e.baseStale) {
      const v = seenValue(e.base);
      if (v === undefined) delete o[field];
      else o[field] = v;
    } else unknown.push(field);
  }
  if (!out) return { serverView: "prior" };
  return { serverPrior: out, ...(unknown.length > 0 ? { unknownFields: unknown } : {}) };
}

// The row a refused delete puts back: the server's row (a push seen while it was deleted, else the server view the
// delete captured), with every write of the row still pending laid on, as their locks hold it. With no server view
// (a row an older build wrote, or a cell whose server value nobody knew) the row also drops its version, so the
// next push replaces it even at the version it had.
function restoredRow(lock: ActionFieldLock, prior: any, seenWhileGone: boolean, pending: Record<string, PendingEntry>): any {
  let row: any = seenWhileGone ? prior : lock.serverPrior ?? prior;
  const prefix = `${lock.storeKey}:${lock.recordId}:`;
  const laid = new Set<string>();
  for (const [k, e] of Object.entries(pending)) {
    if (!e || e.type !== "field" || !k.startsWith(prefix)) continue;
    const field = k.slice(prefix.length);
    if (field === "" || field.includes(":")) continue;
    if (row === prior) row = { ...prior };
    if (e.value === undefined) delete row[field];
    else row[field] = e.value;
    laid.add(field);
  }
  const known = seenWhileGone || lock.serverView === "prior" || (lock.serverPrior !== undefined && (lock.unknownFields ?? []).every((f) => laid.has(f)));
  return known ? row : unguessedRow(row, "", undefined);
}

/**
 * Undo a refused action's field locks. A lock a later write has replaced is
 * left alone (that write owns the field now); otherwise the lock goes (or the
 * one it displaced comes back) and the row gets its prior value, so the
 * control stops asserting a value the server refused and the next push is
 * free to land. Returns the next pending map and the rows it rewrote, or null
 * when nothing was still this action's.
 */
export function releaseActionFieldLocks(
  state: Record<string, any>,
  locks: ActionFieldLock[],
  refusedLock?: (key: string, entry: PendingEntry) => ActionFieldLock | undefined,
  // A displaced lock whose own write was settled before this page (no outbox
  // row it knows carries it): its fate is unknown here, so it is not brought
  // back. The cell keeps its value unlocked and the next push decides it.
  settledPrior?: (entry: PendingEntry) => boolean,
  // A displaced include lock whose create the server has settled: acknowledged while another write displaced it,
  // or the server has since shown the row. Brought back, it would never retire: nothing is left to ack it, and the
  // server may already have deleted the row. (An exclude needs no such check: a delete's exclude is a tombstone that
  // stays after its ack and retires when the server's listing leaves the row out, displaced or not.)
  membershipSettled?: (entry: PendingEntry, lock: ActionFieldLock) => boolean,
  // A displaced field lock whose own send the server acknowledged: its value landed, so it counts as an echo and is
  // never brought back. Nothing would echo it again when another write or a delete has since moved the field on
  // (RC43 soak 106499: an acked edit displaced by a later edit of the cell; the later edit was refused and the
  // rollback re-planted the acked lock, which then hid every later server value of the field).
  fieldLanded?: (key: string, entry: PendingEntry) => boolean,
): {
  pending: Record<string, PendingEntry>;
  slices: Record<string, any>;
  rows: Array<{ storeKey: string; recordId: string; row: any }>;
  /** Present when a lock of a large key changed: the next state.shardPending. */
  shardPending?: Record<string, Sharded<PendingEntry>>;
} | null {
  const current = (state.pending ?? {}) as Record<string, PendingEntry>;
  let pending: Record<string, PendingEntry> | null = null;
  // A large key's locks live in state.shardPending[store], placed by row id.
  const shardCurrent = (state[SHARD_PENDING_KEY] ?? {}) as Record<string, Sharded<PendingEntry>>;
  const shardEditors = new Map<string, ReturnType<typeof shardedEditor<PendingEntry>>>();
  const sharded = (lock: ActionFieldLock) => isSharded(state[lock.storeKey]);
  const lockNow = (lock: ActionFieldLock): PendingEntry | undefined => {
    if (!sharded(lock)) return current[lock.key];
    const [s, b] = shardPos(lock.recordId);
    const leaf = shardCurrent[lock.storeKey]?.[s]?.[b];
    return leaf && Object.prototype.hasOwnProperty.call(leaf, lock.key) ? leaf[lock.key] : undefined;
  };
  const shardEditor = (store: string) => {
    let ed = shardEditors.get(store);
    if (!ed) shardEditors.set(store, (ed = shardedEditor<PendingEntry>(shardCurrent[store] ?? emptySharded())));
    return ed;
  };
  const writeLock = (lock: ActionFieldLock, entry: PendingEntry | undefined) => {
    if (sharded(lock)) {
      if (entry === undefined) shardEditor(lock.storeKey).delete(lock.key, lock.recordId);
      else shardEditor(lock.storeKey).set(lock.key, entry, lock.recordId);
      return;
    }
    if (!pending) pending = { ...current };
    if (entry === undefined) delete pending[lock.key];
    else pending[lock.key] = entry;
  };
  let touched = false;
  const slices: Record<string, any> = {};
  const rows: Array<{ storeKey: string; recordId: string; row: any }> = [];
  for (const lock of locks) {
    const now = lockNow(lock);
    if (!sameLock(now, lock)) continue;
    touched = true;
    if (!sharded(lock) && !pending) pending = { ...current };
    // The lock this one displaced may belong to a send the server already
    // refused (two writes of one cell in flight, refused in send order). Its
    // value never reached the server, so step back past it to what it
    // displaced in turn. A lock is visited once, so the walk always ends.
    let { prior, hadPrior, priorLock, index } = lock;
    let fromBase = false;
    let refused: ActionFieldLock | undefined;
    const visited = new Set<ActionFieldLock>([lock]);
    // What the server said while this lock, and every refused lock it stepped
    // past, hid the field: oldest first, so the last is what it holds now.
    let hidden: unknown[] = (now?.seen ?? []).map(seenValue);
    while (priorLock && (refused = refusedLock?.(lock.key, priorLock)) && !visited.has(refused)) {
      visited.add(refused);
      hidden = [...(priorLock.seen ?? []).map(seenValue), ...hidden];
      ({ prior, hadPrior, priorLock } = refused);
      index = refused.index ?? index;
    }
    // Its ack is the server saying its value, after the write was planted and so before anything the current lock
    // saw that was newer: oldest first, so a later server value still wins.
    if (priorLock && priorLock.type === "field" && fieldLanded?.(lock.key, priorLock)) hidden = [priorLock.value, ...hidden];
    // A displaced lock the server echoed while it was displaced has landed; no
    // later echo would clear it, so it is not brought back.
    if (priorLock && priorLock.type === "field" && hidden.some((v) => echoes(v, priorLock!.value))) {
      priorLock = undefined;
    }
    // A lock an earlier page planted whose send no outbox row carries any
    // more was delivered or refused there (F22: refused, the server had
    // deleted the row). Brought back, nothing could retire it.
    let unknownPrior = false;
    // A displaced host mirror of a follower's write is not re-planted: the
    // follower may have settled that lock meanwhile, and nothing would then
    // retire the mirror, which would hide the server's value until the page
    // goes (RC31 soak 881). The cell takes what the server said; a live
    // follower's own write mirrors again when it next tees or lands.
    if (priorLock && priorLock.type === "field" && priorLock.mirror) priorLock = undefined;
    // The row then goes back as the server last showed it, with no lock, and the next push decides it (RC37 soak
    // 105296: a create acked while a delete displaced its include lock; the delete was refused, the rollback
    // re-planted the include, and after another window's delete the row stayed on every screen).
    if (priorLock && priorLock.type === "include" && membershipSettled?.(priorLock, lock)) priorLock = undefined;
    if (priorLock && settledPrior?.(priorLock)) {
      // Its value, which the row goes back to, may never have reached the
      // server: with nothing seen since, the next push decides it (F42).
      unknownPrior = priorLock.type === "field" && hidden.length === 0;
      priorLock = undefined;
    }
    if (priorLock) {
      // It carries on what the server said meanwhile, for its own refusal.
      writeLock(lock, priorLock.type === "field" ? hidden.reduce(lockSaw, priorLock) : priorLock);
    } else {
      writeLock(lock, undefined);
      // The server spoke after this write: its newest value is the row's.
      // Else the lock's base: what the server held when this chain of writes
      // began, never the value of a write it superseded (F42).
      if (hidden.length > 0) {
        prior = hidden[hidden.length - 1];
        hadPrior = prior !== undefined;
      } else if (!lock.membership && now?.type === "field" && now.base !== undefined) {
        prior = seenValue(now.base);
        hadPrior = prior !== undefined;
        unknownPrior = false;
        // The base is what the server held when the write began, and the row may already carry a later server
        // version (the write landed, unseen here: an adopted row re-sent and refused). Keeping that version would
        // claim the server's newer row while showing the older value, and a push at that version is skipped whole
        // (syncEngine sameVersion), so the stale value would stay on screen (RC34 soak 103794).
        fromBase = true;
      } else if (!lock.membership && now?.type === "field" && now.baseStale) {
        unknownPrior = true;
      }
    }
    const slice = lock.storeKey in slices ? slices[lock.storeKey] : state[lock.storeKey];
    const rowKey = lock.rowKey ?? "_id";
    if (lock.membership) {
      if (!Array.isArray(slice)) {
        if (!slice || typeof slice !== "object") continue;
        const present = (isSharded(slice) ? rowOf(slice, lock.recordId) : slice[lock.recordId]) !== undefined;
        if (lock.membership === "include" && present && !hadPrior) {
          if (isSharded(slice)) slices[lock.storeKey] = withRow(slice, lock.recordId, undefined);
          else {
            const { [lock.recordId]: _gone, ...rest } = slice;
            slices[lock.storeKey] = rest;
          }
          rows.push({ storeKey: lock.storeKey, recordId: lock.recordId, row: undefined });
          // The refused create's row is gone: the mirrors this window held on
          // it for other windows' writes go with it (F21). Their writes were
          // to a row the server never had.
          const prefix = `${lock.storeKey}:${lock.recordId}:`;
          if (sharded(lock)) {
            const [s, b] = shardPos(lock.recordId);
            const leaf = shardCurrent[lock.storeKey]?.[s]?.[b] ?? {};
            for (const k in leaf) if (k.startsWith(prefix) && leaf[k]?.mirror) shardEditor(lock.storeKey).delete(k, lock.recordId);
          } else {
            for (const k in current) {
              if (!k.startsWith(prefix) || !current[k]?.mirror) continue;
              if (!pending) pending = { ...current };
              delete pending[k];
            }
          }
        } else if (lock.membership === "exclude" && !present && hadPrior) {
          const back = restoredRow(lock, prior, hidden.length > 0, pending ?? current);
          slices[lock.storeKey] = isSharded(slice) ? withRow(slice, lock.recordId, back) : { ...slice, [lock.recordId]: back };
          rows.push({ storeKey: lock.storeKey, recordId: lock.recordId, row: back });
        }
        continue;
      }
      const at = slice.findIndex((r: any) => r?.[rowKey] === lock.recordId);
      if (lock.membership === "include" && at !== -1) {
        slices[lock.storeKey] = slice.filter((_: any, i: number) => i !== at);
      } else if (lock.membership === "exclude" && at === -1 && hadPrior) {
        const out = [...slice];
        out.splice(Math.min(index ?? out.length, out.length), 0, prior);
        slices[lock.storeKey] = out;
      }
      continue;
    }
    const baseRow = lockedRow(slice, lock.recordId, rowKey);
    if (!baseRow || !sameValue(baseRow[lock.field], lock.value)) continue;
    let row = { ...baseRow };
    if (hadPrior) row[lock.field] = prior;
    else delete row[lock.field];
    if (unknownPrior || fromBase) row = unguessedRow(row, lock.field, undefined);
    slices[lock.storeKey] = withLockedRow(slice, lock.recordId, row, rowKey);
    rows.push({ storeKey: lock.storeKey, recordId: lock.recordId, row });
  }
  if (!touched) return null;
  let shardPending: Record<string, Sharded<PendingEntry>> | undefined;
  for (const [store, ed] of shardEditors) {
    if (!ed.changed()) continue;
    shardPending ??= { ...shardCurrent };
    shardPending[store] = ed.done();
  }
  return { pending: pending ?? current, slices, rows, ...(shardPending ? { shardPending } : {}) };
}

// One cell's value in grouped patches (table -> id -> fields), as JSON; undefined when the patches do not write it.
function cellJSON(p: Record<string, Record<string, any>> | undefined, cell: string): string | undefined {
  const [t, id, f] = cell.split("\u0000");
  const r = p?.[t]?.[id];
  return r && Object.prototype.hasOwnProperty.call(r, f) ? JSON.stringify(r[f] ?? null) : undefined;
}

// Whether two grouped patches (table -> id -> fields) write one cell (table\u0000id\u0000field) to the same value.
function sameCellValue(a: Record<string, Record<string, any>> | undefined, b: Record<string, Record<string, any>> | undefined, cell: string): boolean {
  const [t, id, f] = cell.split("\u0000");
  const ra = a?.[t]?.[id], rb = b?.[t]?.[id];
  if (!ra || !rb || !Object.prototype.hasOwnProperty.call(ra, f) || !Object.prototype.hasOwnProperty.call(rb, f)) return false;
  return JSON.stringify(ra[f] ?? null) === JSON.stringify(rb[f] ?? null);
}

// A row whose cell held a value of unknown fate: the cell takes the newest
// server value seen, if any; otherwise the row loses its version, so the next
// push of it replaces it even at the version it already had (a push at an
// unchanged version is otherwise skipped whole, syncEngine sameVersion).
const VERSION_FIELDS = ["updated_at", "updatedAt"] as const;
function unguessedRow(row: any, field: string, seen: readonly unknown[] | undefined): any {
  const next = { ...row };
  if (seen && seen.length > 0) {
    const v = seenValue(seen[seen.length - 1]);
    if (v === undefined) delete next[field];
    else next[field] = v;
    return next;
  }
  for (const f of VERSION_FIELDS) delete next[f];
  return next;
}

// A lock names its row the same way for every store shape: a collection by
// key, a list by the row's identity field, a singleton by the empty id.
function lockedRow(slice: any, recordId: string, rowKey = "_id"): any {
  if (recordId === "") return slice && typeof slice === "object" && !Array.isArray(slice) ? slice : undefined;
  if (Array.isArray(slice)) return slice.find((r: any) => r?.[rowKey] === recordId);
  if (isSharded(slice)) return rowOf(slice, recordId);
  return slice?.[recordId];
}

function withLockedRow(slice: any, recordId: string, row: any, rowKey = "_id"): any {
  if (recordId === "") return row;
  if (Array.isArray(slice)) return slice.map((r: any) => (r?.[rowKey] === recordId ? row : r));
  if (isSharded(slice)) return withRow(slice, recordId, row);
  return { ...slice, [recordId]: row };
}

/**
 * Scan mutative patches from an action() and auto-generate pending entries
 * for synced collections. Returns null if no pending changes needed.
 *
 * A local-first list or singleton is compared before and after the action
 * (a splice, an unshift or a `list[i] = {...}` patches positions, not rows).
 * Locks use the collection key shape: a list row is named by its identity
 * field (rowKeyOf, default `_id`), a row the action added is an include, one
 * it removed an exclude, and each top-level field it changed a field lock. A
 * singleton is the empty id: store::field.
 */
export function generateAutoPending(
  patches: Patch[],
  currentPending: Record<string, any>,
  isProtectedSyncCollection: (key: string) => boolean,
  hideAckFields: ReadonlySet<string>,
  isUnprotectedField?: (key: string, field: string) => boolean,
  shape?: {
    kindOf: (key: string) => "collection" | "list" | "singleton" | "scalar";
    relayedBaseOf?: (lockKey: string) => { base?: unknown } | undefined;
    rowKeyOf?: (key: string) => string;
    prevState: Record<string, any>;
    nextState: Record<string, any>;
  },
): Record<string, any> | null {
  let result: Record<string, any> | null = null;
  const now = Date.now();
  // The hide value is the server acknowledgement identity; `now` below is
  // merely this middleware pass's freshness stamp and need not equal it.
  const hideAcks = new Map<string, number>();
  if (hideAckFields.size > 0) {
    for (const patch of patches) {
      const path = patch.path as (string | number)[];
      if (path.length < 3) continue;
      const storeKey = String(path[0]);
      const field = String(path[2]);
      if (
        !isProtectedSyncCollection(storeKey) ||
        !hideAckFields.has(field) ||
        typeof patch.value !== "number"
      ) continue;
      hideAcks.set(`${storeKey}:${String(path[1])}`, patch.value);
    }
  }

  // Only exact depth-3 field writes lock a collection field, never deeper: a
  // deeper patch's value is a LEAF of the field (one pushed array element, one
  // nested key), and recording it under the field's pending key would
  // re-assert that leaf AS the whole field on every server push — an array
  // field then degrades into a bare element object, permanently (the
  // mismatched shape never echoes, so the lock never retires). Assigning the
  // whole field is the protection gesture; a deep mutation is an
  // optimistic-only write the server's next authoritative payload reconciles.
  // A cleared field (remove op) protects as undefined, which matches the
  // server echo once the null tombstone lands.
  const cells = enumerateTouchedCells(
    patches,
    {
      kindOf: (key) => (shape ? shape.kindOf(key) : "collection"),
      rowKeyOf: shape?.rowKeyOf,
      include: isProtectedSyncCollection,
    },
    shape?.prevState,
    shape?.nextState,
  );
  for (const cell of cells) {
    if (!cell.lockable) continue;
    if (cell.field === undefined) {
      // A row added (include, kept until the server acknowledges it) or
      // removed (exclude, blocks the server from re-adding it).
      if (cell.op === "set") continue;
      if (!result) result = { ...currentPending };
      result[`${cell.store}:${cell.id}`] = { type: cell.op === "add" ? "include" : "exclude", ts: now, lock: newLockId() };
      continue;
    }
    if (isUnprotectedField?.(cell.store, cell.field)) continue;
    if (!result) result = { ...currentPending };
    const ack = cell.shape === "collection" ? hideAcks.get(`${cell.store}:${cell.id}`) : undefined;
    const lockKey = `${cell.store}:${cell.id}:${cell.field}`;
    const prevRow = shape?.prevState ? lockedRow(shape.prevState[cell.store], cell.id, shape.rowKeyOf?.(cell.store)) : undefined;
    // The lock this one replaces, as it stood before the action (an undo
    // rewrites the cell's lock in its own draft).
    const prevShard = (shape?.prevState?.[SHARD_PENDING_KEY] as Record<string, Sharded<PendingEntry>> | undefined)?.[cell.store];
    const [ps, pb] = prevShard ? shardPos(cell.id) : ["", ""];
    const replaced = (shape?.prevState?.pending as Record<string, PendingEntry> | undefined)?.[lockKey]
      ?? (prevShard ? prevShard[ps]?.[pb]?.[lockKey] : undefined)
      ?? currentPending[lockKey];
    // Over no lock here but a value a relay named unconfirmed (another
    // window's write the host holds), the base is the one the host sent, or
    // unknown: never the shown value (F45).
    const relayed = replaced === undefined ? shape?.relayedBaseOf?.(lockKey) : undefined;
    const base = relayed ? relayed.base : baseFor(replaced, !!prevRow && cell.field in prevRow, prevRow?.[cell.field]);
    const baseStale = (relayed && relayed.base === undefined) || (replaced?.type === "field" && replaced.base === undefined && replaced.baseStale) ? true : undefined;
    result[lockKey] = {
      type: "field",
      value: cell.lockValue,
      ts: now,
      lock: newLockId(),
      ...(ack !== undefined ? { hideAck: ack } : {}),
      ...(base !== undefined ? { base } : {}),
      ...(base === undefined && baseStale ? { baseStale } : {}),
    };
  }
  return result;
}

/** What one committed action call looked like, for the undo capture. */
export type ActionCommit = {
  state: any;
  finalState: any;
  patches: Patch[];
  outboxId: string;
  returnValue: unknown;
};

type RunActionOpts = {
  onCommitted?: (commit: ActionCommit) => void;
  /**
   * Outbox ids this call's dispatch must not overtake (an undo after the
   * write it reverses). The send waits for those still on the wire; if one
   * failed and sits parked, this one parks behind it for the drain.
   */
  after?: readonly string[];
  /**
   * The ids in `after` this call wholly writes back. Only these may it
   * overtake while on their first attempt; the rest it waits for.
   */
  reverses?: readonly string[];
  /**
   * Judges the drafted write before anything commits: false drops it whole
   * (no state, locks, persistence or dispatch). A redo's re-invoke uses it to
   * refuse writing over a cell changed since the undo.
   */
  vet?: (commit: { state: any; nextState: any; patches: Patch[] }) => boolean;
};

export type MiddlewareOptions = {
  retryDelays?: number[];
  // Test seams for the storage watchdog — production always uses the exported
  // constants; tests shrink them to avoid real multi-second sleeps.
  storageWatchdogMs?: number;
  storageWatchdogMaxLagMs?: number;
  storageWatchdogRecheckMs?: number;
  // Reuse maps already derived from the same registry.
  registryMaps?: RegistryMaps;
  // Test seam for the outbox owner locks (outboxOwner.ts); production uses
  // navigator.locks. null = no lock manager: every row is drainable.
  lockManager?: LockManagerLike | null;
  // The clock every window of the origin mints outbox stamps past (stampClock.ts);
  // production uses localStorage. null = this window's own clock only.
  stampClock?: StampClock | null;
};

export function mutativeMiddleware(
  creator: any,
  platformConfig: PlatformConfig,
  opts?: MiddlewareOptions,
): any {
  const retryDelays = opts?.retryDelays ?? RETRY_DELAYS;
  const stampClock = opts?.stampClock !== undefined ? opts.stampClock : defaultStampClock(platformConfig.dbName ?? "default");
  const watchdogMs = opts?.storageWatchdogMs ?? STORAGE_WATCHDOG_MS;
  const watchdogMaxLagMs = opts?.storageWatchdogMaxLagMs ?? STORAGE_WATCHDOG_MAX_TIMER_LAG_MS;
  const watchdogRecheckMs = opts?.storageWatchdogRecheckMs ?? STORAGE_WATCHDOG_RECHECK_MS;
  const maps = opts?.registryMaps ?? deriveRegistryMaps(platformConfig.registry);
  const isServerId = platformConfig.isServerId ?? defaultIsServerId;
  // Read once into sets: an app may hand either option as any iterable (an
  // array from plain config), and a lookup must never throw inside a drain.
  const patchOnlyActions = new Set(platformConfig.patchOnlyActions ?? []);
  const forceSameValue = platformConfig.forceSameValueWrites !== false;
  // The local-first collections whose records an action's same-value writes are watched in (sameValueWrites).
  // The rows a server push has delivered to this page since it booted (serverRows).
  const confirmedRows = new Set<string>();
  // Cells a peer window wrote (the fields its write names), with the value, until
  // a server push shows that value: a write in flight that this page set knows
  // of. A same-value edit of such a cell is sent (RC23, 459).
  const peerPending = new Map<string, Map<string, unknown>>();
  // Rows a host relayed as not confirmed in its page (ReplicationUpdate.unconfirmed).
  const relayUnconfirmed = new Set<string>();
  // Rows a host applied from a follower's replicated write: the follower's optimistic rows, which no server push has
  // confirmed yet. Confirmed only once a server push carries them (RC35 rc35s5: a host took a follower's in-flight
  // create for a server row and sent a delete of it first, 300026).
  const peerUnconfirmed = new Set<string>();
  let applyingRelayed = false;
  const rowConfirmed = (key: string, id: string) => confirmedRows.has(`${key}\u0000${id}`) && !relayUnconfirmed.has(`${key}\u0000${id}`) && !peerUnconfirmed.has(`${key}\u0000${id}`);
  const pushedRows: Array<[string, string]> = [];
  const noteConfirmedRows = (field: string, ids: readonly string[]) => {
    if (!watchedCollections.has(field)) return;
    for (const id of ids) {
      if (applyingRelayed) {
        if (!confirmedRows.has(`${field}\u0000${id}`)) peerUnconfirmed.add(`${field}\u0000${id}`);
        continue;
      }
      peerUnconfirmed.delete(`${field}\u0000${id}`);
      confirmedRows.add(`${field}\u0000${id}`);
      if (peerPending.has(`${field}\u0000${id}`)) pushedRows.push([field, id]);
    }
  };
  const watchedCollections = new Set(Object.entries(platformConfig.registry ?? {}).filter(([, r]: [string, any]) => r?.localFirst && r?.persistence?.kind === "collection").map(([k]) => k));
  const dedupedCreateActions = new Set(platformConfig.dedupedCreateActions ?? []);
  const restoreActions = new Set(platformConfig.restoreActions ?? []);
  const deleteActions = new Set(platformConfig.deleteActions ?? []);
  const hideAckFields = platformConfig.hideAckFields ?? new Set<string>();
  const acceptReplicatedField = platformConfig.acceptReplicatedField;
  const replicatedFieldLocks = platformConfig.replicatedFieldLocks;
  const landOnAck = platformConfig.landLocksOnAck !== false;
  const mustDeliverActions = platformConfig.mustDeliverActions ?? new Set<string>();
  const legacyReceiptActions = platformConfig.legacyReceiptActions ?? new Set<string>();
  const coalesceKeys = platformConfig.outboxCoalesceKeys ?? {};
  const transformReplayPatches = platformConfig.transformReplayPatches ?? ((p: any) => p);
  const storageWatchdogHint = platformConfig.storageWatchdogHint;
  const receiptContinuations = platformConfig.receiptContinuations;
  const viewGuard = platformConfig.viewGuard;
  const syncKindOf = (key: string) =>
    maps.syncKindOf?.(key) ?? platformConfig.syncRegistry?.[key]?.kind ?? "collection";
  const syncRowKeyOf = (key: string) =>
    maps.rowKeyOf?.(key) ?? platformConfig.syncRegistry?.[key]?.rowKey ?? "_id";
  const isLarge = (key: string) => maps.isLarge?.(key) ?? false;
  const largeKeys: readonly string[] = maps.largeKeys ?? [];
  const flatProtected = largeKeys.length > 0
    ? (key: string) => maps.isProtectedSyncCollection(key) && !isLarge(key)
    : maps.isProtectedSyncCollection;
  const largeProtected = (key: string) => isLarge(key) && maps.isProtectedSyncCollection(key);
  // A large key always holds a container (shards.ts): a flat value written
  // to it (an initial {}, a reset, a raw setState) is resharded at once.
  const normalizeLarge = (prev: any, next: any): any => {
    let out = next;
    for (const key of largeKeys) {
      if (prev && next[key] === prev[key]) continue;
      const value = normalizeSharded(next[key]);
      if (value === next[key]) continue;
      if (out === next) out = { ...next };
      out[key] = value;
    }
    return out;
  };
  const groupCtx: GroupPatchesContext = {
    tableMap: maps.dispatchTableMap,
    fieldToTable: maps.dispatchFieldTableMap,
    isServerId,
  };
  const isMustDeliverEntry = makeIsMustDeliverEntry(
    mustDeliverActions,
    platformConfig.mustDeliverExtra,
  );
  const outboxFailureDisposition = makeOutboxFailureDisposition(isMustDeliverEntry);

  return (set: any, get: any, api: any) => {
    // This window's outbox rows carry its owner id; a drain leaves rows another
    // live window owns to that window (outboxOwner.ts).
    const lockManager = opts?.lockManager !== undefined ? opts.lockManager : defaultLockManager();
    const outboxOwner = newOutboxOwnerId();
    claimOutboxOwner(outboxOwner, lockManager);
    let dispatchBinding: DispatchBinding | null = null;
    let dispatchEpoch = 0;
    let lastOutboxTs = 0;
    let idbWriteFn: IDBWriteFn | null = null;
    let dispatchErrorFn: ((action: string, error: unknown, args?: unknown) => void) | undefined;
    let outboxEnqueueFn: OutboxEnqueueFn | null = null;
    let outboxRemoveFn: OutboxRemoveFn | null = null;
    let outboxLoadFn: OutboxLoadFn | null = null;
    let outboxUpdateFn: OutboxUpdateFn | null = null;
    // The outbox rows as of this page's last read of them (any owner's), kept so a delete can decide at once whether an
    // older create of its row is known to be pending, without awaiting a read before its send.
    const diskSnapshot = new Map<string, OutboxEntry>();
    let previousEnqueue: unknown = null;
    let storageHealthFn: ((healthy: boolean, elapsedMs: number) => void) | null = null;
    // Follower-mode replication tee: called with every action()'s patches (never
    // sync()'s), so a window that does not own persistence can still offer its
    // optimistic writes to the sync host. See replication.ts.
    let actionTeeFn: ((actionName: string, patches: Patch[], state: any, meta?: ActionTeeMeta) => void) | null = null;
    const receiptWaiters = new Map<string, ReceiptWaiter>();
    // Outbox ids whose server dispatch already settled the command (ack or
    // terminal rejection) — the row is garbage the moment it commits. Dispatch
    // runs in parallel with the durable enqueue, so the ack can win that race:
    // retirement waits for the enqueue to settle, then deletes the row. While
    // an id is in this set, drainOutbox must not re-dispatch it.
    const retiredOutboxIds = new Set<string>();
    // Outbox ids whose DIRECT dispatch is still on the wire. The row is parked
    // before the send, so a drain that runs mid-flight (reconnect, foreground,
    // or a connection-state tick from the send itself) would deliver the same
    // command a second time before its receipt has settled. The server only
    // replays a settled receipt; a running one runs again, which for a chat
    // message means two agent turns. Skip these until the send resolves.
    const inFlightOutboxIds = new Set<string>();
    // How each live send settled, for the dispatches ordered after it
    // (RunActionOpts.after): delivered, refused for good, or parked in the
    // outbox after a transient failure. A parked id leaves the set when the
    // row is retired.
    type LiveSend = {
      settled: Promise<"ok" | "refused" | "parked">;
      /** Failed once and waiting to retry: a later send could overtake it. */
      retrying: boolean;
      /** Not sent yet: held behind the sends it follows. */
      waiting: boolean;
      /** Resolves when it goes on the wire (or settles without going). */
      sent: Promise<void>;
      /** A delete waiting live for this page's own creates of its rows (branch 1): sent live once they land. */
      createWait: boolean;
      /** A send ordered after it went out while this one was on its first attempt. */
      overtaken: boolean;
      receipt: boolean;
      /** The cells it writes, so a later write of one goes behind it while it is held. */
      writes: ReadonlySet<string>;
      /** Its action, and whether it creates or deletes a row: an adopter drops it only when it is neither (overtakableSend). */
      action: string;
      membership: boolean;
    };
    const liveSends = new Map<string, LiveSend>();
    // What each live send of this page was put behind (parkBehind, a create-wait), as this page knows it now. The
    // row on disk learns it from a second put, and a drain that reads the row before that put lands would see an
    // older after (RC37 stream 300024: a delete read with after=[] went out ahead of its create).
    const liveAfter = new Map<string, readonly string[]>();
    const withLiveAfter = (e: OutboxEntry): OutboxEntry => {
      const known = liveAfter.get(e.id);
      if (!known || known.every((id) => e.after?.includes(id))) return e;
      return { ...e, after: [...new Set([...(e.after ?? []), ...known])] };
    };
    const parkedOutboxIds = new Set<string>();
    // The cells (table, row, field) each parked row of this page wrote. A
    // later live send of any of them goes behind the row (as if it named it in
    // `after`), so the drain cannot land the older value last.
    const parkedCells = new Map<string, ReadonlySet<string>>();
    const cellsOf = (grouped: Record<string, Record<string, Record<string, any>>> | undefined) => {
      const cells = new Set<string>();
      for (const [table, rows] of Object.entries(grouped ?? {})) {
        for (const [row, fields] of Object.entries(rows ?? {})) {
          if (fields && typeof fields === "object" && !Array.isArray(fields)) {
            const names = Object.keys(fields);
            for (const field of names) cells.add(`${table}\u0000${row}\u0000${field}`);
            // A row with no fields (a create's patches are {}) still writes the
            // row: a row cell, which every field of that row overlaps.
            if (names.length === 0) cells.add(`${table}\u0000${row}`);
          } else cells.add(`${table}\u0000${row}`);
        }
      }
      return cells;
    };
    // The field cells a send writes only through array elements (pushTag,
    // removeTag: a field grouped as an object of indexes, never an array).
    // Element ops on one array do not replace each other: both are the user's
    // intent, so a later one never trims an earlier one; only a later write of
    // the whole field does (note/tag 235). They still go out in stamp order.
    const elementCellsOf = (grouped: Record<string, Record<string, Record<string, any>>> | undefined) => {
      const cells = new Set<string>();
      for (const [table, rows] of Object.entries(grouped ?? {})) {
        for (const [row, fields] of Object.entries(rows ?? {})) {
          if (!fields || typeof fields !== "object" || Array.isArray(fields)) continue;
          for (const [field, v] of Object.entries(fields)) {
            if (!v || typeof v !== "object" || Array.isArray(v)) continue;
            const keys = Object.keys(v);
            if (keys.length > 0 && keys.every((k) => /^\d+$/.test(k))) cells.add(`${table}\u0000${row}\u0000${field}`);
          }
        }
      }
      return cells;
    };
    // The cells of `cells` a write supersedes: all but those it wrote only by element.
    const wholeCells = (cells: ReadonlySet<string>, patches: Record<string, Record<string, Record<string, any>>> | undefined) => {
      const elems = elementCellsOf(patches);
      return elems.size === 0 ? cells : new Set([...cells].filter((c) => !elems.has(c)));
    };
    // The locks of a row that still protect a cell: its membership locks, and
    // the field locks of cells its patches still write. A trim that takes a
    // cell out of a row (a later write owns it) leaves that cell's lock
    // protecting nothing: it is no write of the row's any more, so it plants
    // nothing on adoption and settles as an orphan (soak 100209). A stub row's
    // patches name nothing until it is created, so its locks all stand.
    const sentLocks = (patches: Record<string, Record<string, Record<string, any>>> | undefined, locks: readonly ActionFieldLock[] | undefined): ActionFieldLock[] => {
      if (!locks?.length) return [];
      const cells = cellsOf(patches);
      return locks.filter((l) => {
        if (l.membership || l.recordId === "" || !groupCtx.isServerId(l.recordId)) return true;
        const table = groupCtx.tableMap[l.storeKey]?.table;
        return !table || cells.has(`${table}\u0000${l.recordId}\u0000${l.field}`);
      });
    };
    // The field locks on cells a row carried (`before`) and no longer does
    // (`after`): what a trim took out of it.
    const trimmedLocks = (before: ReadonlySet<string>, after: ReadonlySet<string>, locks: readonly ActionFieldLock[] | undefined) =>
      (locks ?? []).filter((l) => {
        if (l.membership || l.recordId === "") return false;
        const table = groupCtx.tableMap[l.storeKey]?.table;
        const cell = `${table}\u0000${l.recordId}\u0000${l.field}`;
        return !!table && before.has(cell) && !after.has(cell);
      });
    // The cells a send writes: its row patches, plus a row cell for each row
    // it adds or removes (a create's grouped patches can carry no row at all;
    // its include lock names the row).
    const cellsOfSend = (grouped: Record<string, Record<string, Record<string, any>>> | undefined, locks: readonly ActionFieldLock[] | undefined) => {
      const cells = cellsOf(grouped);
      for (const l of locks ?? []) {
        if (!l.membership || l.recordId === "") continue;
        const table = groupCtx.tableMap[l.storeKey]?.table;
        if (table) cells.add(`${table}\u0000${l.recordId}`);
      }
      return cells;
    };
    // Two cell sets overlap on a shared cell, or where one writes a whole row
    // (a row cell) and the other any cell of that row.
    const rowCellOf = (c: string) => {
      const second = c.indexOf("\u0000", c.indexOf("\u0000") + 1);
      return second === -1 ? c : c.slice(0, second);
    };
    const shares = (a: ReadonlySet<string>, b: ReadonlySet<string>) => {
      let rowCells = false;
      for (const c of a) {
        if (b.has(c) || b.has(rowCellOf(c))) return true;
        if (rowCellOf(c) === c) rowCells = true;
      }
      if (rowCells) for (const c of b) if (a.has(rowCellOf(c))) return true;
      return false;
    };
    // Which sends of this page wrote each cell, by outbox ts, until refused.
    // A send's retry (or its drain replay) leaves out every cell a send
    // ordered after it in call order, but not held behind it, wrote: that
    // send carries the newer value and may land first, and a retry landing
    // after it would put the older value back on the server for good. A send
    // held behind this one (its `after`) lands after it anyway.
    // `local` is false only for a row an earlier page left: one already on
    // disk, from another owner, when this page first read the outbox. Such a
    // row predates every write of this page, whatever the clocks say (a
    // reload inside one millisecond, or a clock stepped back, can give this
    // page's first write the ts of a row it is newer than). Rows of windows
    // still alive (written after that first read) and this page's own rows
    // are ordered by ts.
    // `elem`: wrote the cell only by element. `peer`: a relayed peer write of
    // an array, which may have been one element of it (this window cannot
    // know), so it supersedes no write of the array.
    // `same`: a peer's unlocked cell (a same-value edit) and its value, as JSON: it owns the cell only in rows of
    // another value; a row restating its value keeps the cell (254; RC32 soak 100760, 100436).
    type CellWriter = { ts: number; local: boolean; after?: readonly string[]; id?: string; elem?: true; peer?: true; same?: string };
    // One order every window shares: the outbox stamp. Stamps follow the
    // replication stream (a write made after seeing another is stamped after
    // it), and this page's rows stamped no later than a row it finds on disk
    // at its first read are stamped again past it (noteFirstRead).
    // Two windows can mint one stamp: the shared clock's read and write are
    // not one step across processes, and without the clock two windows write
    // in the same millisecond. Their order is not knowable then, so every
    // window breaks the tie the same way, by outbox id: exactly one of the two
    // is later everywhere, and only the earlier is ever trimmed (F39).
    const isLater = (a: { ts: number; local?: boolean; id?: string }, b: { ts: number; local?: boolean; id?: string }) =>
      a.ts > b.ts || (a.ts === b.ts && a.id !== undefined && b.id !== undefined && a.id > b.id);
    // Sends that went out ahead of a send still on its first attempt, naming
    // it in `after` without waiting for it (settledInOrder): they do not land
    // after it. Bounded; only recent sends can still be replayed.
    const overtakenIds = new Set<string>();
    // Rows retired without being delivered (overtaken, superseded, too stale): they own no cell (ownsCell), and their
    // writer entries are dropped so the index never carries a row that will not be sent. Bounded.
    const undeliveredIds = new Set<string>();
    const dropUnsentWriter = (id: string) => {
      undeliveredIds.add(id);
      for (const old of undeliveredIds) {
        if (undeliveredIds.size <= 1024) break;
        undeliveredIds.delete(old);
      }
      const r = knownRows.get(id);
      if (r) forgetWriter(r.ts, r.cells, id);
    };
    const noteOvertaken = (id: string) => {
      overtakenIds.add(id);
      for (const old of overtakenIds) {
        if (overtakenIds.size <= 1024) break;
        overtakenIds.delete(old);
      }
    };
    const cellWriters = new Map<string, CellWriter[]>();
    // `elems`: the cells it wrote only by element (elementCellsOf), which it does not own.
    // A forced cell's writer keeps the value it restates (`same`), so it owns no older write of that value after
    // its row is acked and gone (forcedOf and the row's patches go with it). Without that, a row sent ahead of an
    // adopted delete and restore took the title off the adopted edit waiting behind them, and the restore's older
    // value landed last (a mixed row in the RC42 soak 100679 shape).
    const forcedValues = (patches: Record<string, Record<string, any>> | undefined, forced: ReadonlySet<string> | undefined) => {
      if (!forced?.size) return undefined;
      const out = new Map<string, string>();
      for (const c of forced) { const v = cellJSON(patches, c); if (v !== undefined) out.set(c, v); }
      return out.size > 0 ? out : undefined;
    };
    const noteWriter = (ts: number, cells: ReadonlySet<string>, after?: readonly string[], local = true, id?: string, elems?: ReadonlySet<string>, peer = false, same?: string, forcedVals?: ReadonlyMap<string, string>) => {
      const writer: CellWriter = { ts, local, ...(after?.length ? { after } : {}), ...(id !== undefined ? { id } : {}), ...(peer ? { peer: true as const } : {}), ...(same !== undefined ? { same } : {}) };
      const elemWriter: CellWriter = { ...writer, elem: true };
      for (const c of cells) {
        const list = cellWriters.get(c) ?? [];
        cellWriters.delete(c);
        // Bounded to the newest writers by stamp, never by arrival: registering a dead page's older rows after
        // this page's own newer writes evicted those, and an older row's send then found no later owner of the
        // cell (soak 135906).
        const fv = forcedVals?.get(c);
        let next = [...list, elems?.has(c) ? elemWriter : fv !== undefined ? { ...writer, same: fv } : writer];
        if (next.length > 8) {
          const oldest = next.reduce((o, w) => (isLater(o, w) ? w : o));
          next = next.filter((w) => w !== oldest);
        }
        cellWriters.set(c, next);
      }
      for (const c of cellWriters.keys()) {
        if (cellWriters.size <= 4096) break;
        cellWriters.delete(c);
      }
    };
    const forgetWriter = (ts: number, cells: ReadonlySet<string>, id?: string) => {
      for (const c of cells) {
        const list = cellWriters.get(c)?.filter((w) => (id !== undefined && w.id !== undefined ? w.id !== id : w.ts !== ts));
        if (list?.length) cellWriters.set(c, list);
        else cellWriters.delete(c);
      }
    };
    // Whether a later write `w` owns cell `c` of row `id` (whose patches are `mine`): the one rule every path that
    // takes a cell off an older row asks (laterOwned at send, the drain's stale scan on disk), so they cannot drift
    // apart (RC30b 366, RC32 100760, RC33 869). A write owns nothing when:
    // - it restates this row's own value: a same-value cell, a peer's unlocked one (`same`) or a forced one, makes no
    //   older write of that value stale (254);
    // - its row will never be sent: overtaken (its reversal already on the server) or retired undelivered. Such a row
    //   delivers nothing, so it must not strand the older write's cell (RC33 869: an undone row dropped whole as
    //   overtaken kept owning its forced cells through a stripped writer entry).
    const ownsCell = (w: { id?: string; same?: string }, id: string, mine: Record<string, Record<string, any>> | undefined, c: string): boolean => {
      if (w.id !== undefined && w.id !== id && (overtakenIds.has(w.id) || undeliveredIds.has(w.id))) return false;
      if (w.same !== undefined) return cellJSON(mine, c) !== w.same;
      if (w.id !== undefined && w.id !== id && forcedOf.get(w.id)?.has(c) && sameCellValue(mine, knownRows.get(w.id)?.patches, c)) return false;
      return true;
    };
    const laterOwned = (ts: number, id: string, cells: ReadonlySet<string>, local = true): Set<string> => {
      const out = new Set<string>();
      const me = { ts, local, id };
      const heldBehind = (w: CellWriter) => !!w.after?.includes(id) && !overtakenIds.has(id);
      // Another row's forced cell restating this row's own value owns nothing
      // here: it makes no older locked write of that value stale (RC30b 366).
      // A forced cell of another value still does (outbox1 35).
      const mine = knownRows.get(id)?.patches;
      for (const c of cells) if (cellWriters.get(c)?.some((w) => isLater(w, me) && !heldBehind(w) && !w.elem && !w.peer && ownsCell(w, id, mine, c))) out.add(c);
      return out;
    };
    // A held write of this page (waiting for the first read, or parked behind older rows) gives up the cells a
    // later-stamped write already owns, a peer's included (notePeerWrite), before its row is parked again: the row
    // re-parked whole put the older value back on disk, and a page that adopted it after this one closed sent it
    // over the newer acked write (RC45 soak mid-boot 98 2f.n). The rest of the row still goes.
    const trimHeldRow = (id: string, entry: OutboxEntry) => {
      const before = cellsOf(entry.patches);
      const owned = laterOwned(knownRows.get(id)?.ts ?? entry.ts, id, before);
      if (owned.size === 0) return;
      const patches = withoutCells(entry.patches, owned);
      if (patches === entry.patches) return;
      const left = patches && Object.keys(patches).length > 0 ? patches : undefined;
      const locks = sentLocks(left, entry.locks);
      settleDroppedLocks(trimmedLocks(before, cellsOf(left), entry.locks));
      entry.patches = left;
      entry.locks = locks;
      const r = knownRows.get(id);
      if (r) { r.cells = cellsOfSend(left, locks); r.patches = left; r.locks = locks; }
    };
    const replayAction = platformConfig.undo?.replayAction;
    // The row patches a send of `raw` (outbox ts `ts`) sends now: without the
    // cells a later send owns. Its locks on those cells are noted as never
    // landed, so a refusal of that later send rolls back past them to what
    // the server holds.
    const patchesNowFor = (action: string, id: string, ts: number, raw: Record<string, Record<string, any>> | undefined, locks: ActionFieldLock[] | undefined, local = true) => {
      const trimmed = new Set<string>();
      return () => {
        const owned = laterOwned(knownRows.get(id)?.ts ?? ts, id, cellsOf(raw), local);
        // A forced cell never outranks a newer intent: any later write of it
        // known here, another window's included, takes it off (RC23, 459),
        // held behind this row or not. A forced cell has no lock, so no ack
        // refuses its replay, while the newer write's replay is refused by
        // its acked locks (mid 473).
        const forced = forcedOf.get(id);
        if (forced) {
          const me = { ts: knownRows.get(id)?.ts ?? ts, local, id };
          for (const c of forced) if (cellWriters.get(c)?.some((w) => w.id !== id && isLater(w, me))) owned.add(c);
        }
        if (owned.size === 0) {
          noteSent(id, raw, raw);
          return raw;
        }
        const fresh = (locks ?? []).filter((l) => {
          if (l.membership || trimmed.has(l.key)) return false;
          const path = l.recordId === "" ? [l.storeKey, l.field] : [l.storeKey, l.recordId, l.field];
          const lockCells = cellsOf(groupPatchesByTable([{ op: "replace", path, value: l.value }], get(), groupCtx));
          return [...lockCells].some((c) => owned.has(c));
        });
        for (const l of fresh) trimmed.add(l.key);
        if (fresh.length > 0) {
          noteNeverLanded(fresh);
          settleDroppedLocks(fresh);
        }
        const left = withoutCells(raw, owned);
        noteSent(id, raw, left);
        // Nothing left: a replay, or a patch-only write whose every cell a newer
        // write owns, writes nothing, so it is retired instead of sent. An
        // action with a server side effect still runs from its args, which no
        // trim reaches, so it goes out with no patch (ct-100597).
        if (!left || Object.keys(left).length === 0) return action === replayAction || patchOnlyActions.has(action) ? NOTHING_LEFT : undefined;
        return left;
      };
    };
    // The cells each send last carried, for its acknowledgement: a lock the
    // row names on a cell the send no longer carried (a trim, on disk by
    // another window or in the send) is retired by no acknowledgement, and
    // settles then (soak 823b). Bounded; a send is acknowledged soon after.
    // What it wrote is the row as this window recorded it, so a cell another
    // window's trim took off the disk row still counts; a lock on a cell the
    // row never carried (local state awaiting another echo) is not touched.
    const sentCells = new Map<string, { wrote: Set<string>; sent: Set<string>; locks: readonly ActionFieldLock[] }>();
    function noteSent(id: string, raw: Record<string, Record<string, any>> | undefined, patches: Record<string, Record<string, any>> | undefined) {
      (globalThis as any).__engineHoldHook?.({ ev: "send", id });
      const known = knownRows.get(id);
      sentCells.delete(id);
      sentCells.set(id, { wrote: new Set([...cellsOf(raw), ...(known?.cells ?? [])]), sent: cellsOf(patches), locks: known?.locks ?? [] });
      for (const old of sentCells.keys()) { if (sentCells.size <= 1024) break; sentCells.delete(old); }
    }
    const settleUnsent = (id: string, locks: readonly ActionFieldLock[] | undefined) => {
      const noted = sentCells.get(id);
      sentCells.delete(id);
      if (noted) settleDroppedLocks(trimmedLocks(noted.wrote, noted.sent, [...(locks ?? []), ...noted.locks]));
    };
    // The sends a new write of `cells` must follow: every parked row, and
    // every live send not yet out (held behind its own `after`) or retrying,
    // that wrote one of them. Live sends otherwise leave in call order, so
    // only a held or retrying one could land after the new write.
    // Whether `writes` creates a row a write of `cells` writes (its row cell).
    // The row cells a write's exclude (row removal) locks name.
    const deletedRowsOf = (locks: readonly ActionFieldLock[] | undefined): Set<string> => {
      const out = new Set<string>();
      for (const l of locks ?? []) {
        if (l.membership !== "exclude" || l.recordId === "") continue;
        const table = groupCtx.tableMap[l.storeKey]?.table;
        if (table) out.add(`${table}\u0000${l.recordId}`);
      }
      return out;
    };
    // The rows on disk, older than `before`, that create a row in `deleted` (row cells) or, for a write with no locks,
    // a row its args name in any collection (`named`, as the drain's args-named rule reads a lockless row), and that
    // this page does not know landed: no ack seen (acked, or retired by an ack or refusal), and no server push of the
    // row since. Any owner's.
    const createsAmong = (rows: Iterable<OutboxEntry>, deleted: ReadonlySet<string>, named: ReadonlySet<string>, before: { ts: number; id: string }): string[] => {
      const out: string[] = [];
      for (const o of rows) {
        if (o.id === before.id || o.acked || ackedOutboxIds.has(o.id) || retiredOutboxIds.has(o.id)) continue;
        if (!isLater(before, { ts: knownRows.get(o.id)?.ts ?? o.ts, id: o.id })) continue;
        for (const l of knownRows.get(o.id)?.locks ?? o.locks ?? []) {
          if (l.membership !== "include") continue;
          const table = groupCtx.tableMap[l.storeKey]?.table;
          if (((table && deleted.has(`${table}\u0000${l.recordId}`)) || named.has(l.recordId)) && !serverHoldsRow(l)) { out.push(o.id); break; }
        }
      }
      return out;
    };
    // What this page already holds of the outbox: its last read of the disk, and every row it registered.
    const knownOutboxRows = (): OutboxEntry[] => {
      const rows = new Map(diskSnapshot);
      for (const [id, r] of knownRows) if (!rows.has(id)) rows.set(id, { id, ts: r.ts, locks: r.locks } as OutboxEntry);
      return [...rows.values()];
    };
    const olderCreatesOf = async (deleted: ReadonlySet<string>, named: ReadonlySet<string>, before: { ts: number; id: string }): Promise<string[]> => {
      const load = outboxLoadFn;
      if (!load) return [];
      return createsAmong(withMemoryRows(await load()), deleted, named, before);
    };
    const createsRowOf = (writes: ReadonlySet<string>, cells: ReadonlySet<string>): boolean => {
      for (const c of cells) { const row = rowCellOf(c); if (row !== c && writes.has(row)) return true; }
      return false;
    };
    // Whether a held row was made before this page's write (ts, then id): an earlier page's row always was (this
    // page's stamps follow every row on disk), and this page's own rows compare by the stamps it made them with.
    const madeBefore = (id: string, ts: number, ownId: string): boolean => {
      const row = knownRows.get(id);
      if (!row?.mine) return true;
      return isLater({ ts, id: ownId }, { ts: row.ts, id });
    };
    const heldOverlapping = (cells: ReadonlySet<string>, elems: ReadonlySet<string> = new Set()): string[] => {
      if (cells.size === 0) return [];
      const out: string[] = [];
      for (const [id, parked] of parkedCells) {
        if (!parkedOutboxIds.has(id)) continue;
        // A row whose send left and has no outcome yet holds no newer write of
        // its cells: the newer write leaves after it, and a later re-send of it
        // is trimmed of the cells the newer write owns (laterOwned in
        // patchesNowFor). A row never sent, or whose attempt ended in an error
        // (markUnsent), holds it, so it lands after the row's retry (soak
        // 103814: a send with no outcome stranded every write behind it). A
        // create still holds an edit of the row it makes: the edit is refused
        // while the server lacks the row, and no trim stands in for the create
        // (F40).
        // An element write (pushTag) owns no cell it appends to, so no trim
        // keeps a re-send of the older whole-array write off it: a sent row
        // still holds it, or the re-send lands over the element (400217).
        if (knownRows.get(id)?.sent && !createsRowOf(parked, cells) && ![...elems].some((c) => parked.has(c))) continue;
        // A held row's forced (same-value) cells hold nothing: a newer write
        // of the cell drops them at send (patchesNowFor), so following such a
        // row only strands the newer write behind a row that may never be
        // delivered (mid per-row 300284).
        const forced = forcedOf.get(id);
        const wrote = forced ? new Set([...parked].filter((c) => !forced.has(c))) : parked;
        // Another window's parked create of the row (its row cell) does not
        // hold this window's edit: a window on an older build that takes over
        // sends its own edits at once and drains such rows later, so a held
        // edit would land after its newer ones (mixed G1). Only the same field
        // written by another window's row holds it. An edit that reaches the
        // server before the row's create is refused and rolled back, as on main.
        if (!knownRows.get(id)?.mine) {
          let field = false;
          for (const c of wrote) if (c !== rowCellOf(c) && cells.has(c)) { field = true; break; }
          if (!field) continue;
        } else if (!shares(cells, wrote)) continue;
        out.push(id);
      }
      for (const [id, s] of liveSends) {
        // A retrying send's attempt ended in an error: it holds, as a parked one does.
        if (!(s.waiting || s.retrying)) continue;
        const forced = forcedOf.get(id);
        if (shares(cells, forced ? new Set([...s.writes].filter((c) => !forced.has(c))) : s.writes)) out.push(id);
      }
      return out;
    };
    // A row's `after` target it shares only forced cells with (on either side):
    // nothing to follow, whatever page wrote the `after` (an earlier build
    // parked rows behind forced ones, 300284, 162). A target this page knows
    // nothing of, or shares no cell with (an explicit order, an undo's), still
    // holds the row.
    const forcedOnlyAfter = (entry: OutboxEntry, targetId: string): boolean => {
      // Except a row its forced cells follow on purpose: its own page's write of the row (forcedAfter, 101043).
      if (entry.forcedAfter?.includes(targetId)) return false;
      const target = knownRows.get(targetId);
      if (!target) return false;
      const mine = knownRows.get(entry.id)?.cells ?? cellsOfSend(entry.patches, entry.locks);
      if (!shares(mine, target.cells)) return false;
      return !shares(realCellsOf(entry.id, mine), realCellsOf(targetId, target.cells));
    };
    // A row's real cells: its cells without its forced (same-value) ones.
    const realCellsOf = (id: string, cells: ReadonlySet<string>): ReadonlySet<string> => {
      const forced = forcedOf.get(id);
      return forced ? new Set([...cells].filter((c) => !forced.has(c))) : cells;
    };
    // Live sends still on their first attempt whose every cell the new write
    // writes again. They left first, but a transient failure would retry one
    // after the new write landed and put its older value back. The new write
    // carries the newer value of every cell they wrote, so it supersedes them:
    // they are overtaken, and a failure of theirs is dropped, at no cost to
    // the new write. (A send the new write covers only in part keeps its
    // retry; waiting for it up front would hold every later edit of the cell
    // behind a request that may hang.) Sends the caller already named, an undo
    // step's own `after` judged with what the step means, keep that judgement.
    const stampFields = platformConfig.undo?.stampFields;
    // Whether a page that adopts the outbox may drop an overtaken send for
    // good (OutboxEntry.overtakes): only a patch-only action with no create or
    // delete, whose whole effect is the cells it writes, which the overtaking
    // write carries. A create, a delete, a restore or an action the server
    // runs from its args (a task, note or doc edit, ct-100597) does more than
    // its cells show: the adopter sends it, in order, before the newer write.
    const overtakableSend = (id: string): boolean => {
      const s = liveSends.get(id);
      return !!s && !s.membership && patchOnlyActions.has(s.action);
    };
    const supersededInFlight = (cells: ReadonlySet<string>, named: readonly string[] = []): string[] => {
      const out: string[] = [];
      if (cells.size === 0) return out;
      for (const [id, s] of liveSends) {
        if (named.includes(id) || s.waiting || s.retrying || s.receipt || s.writes.size === 0) continue;
        let all = true;
        for (const c of s.writes) {
          // A stamp ("updated_at") is restamped by every write, never the
          // value the user cares about: it does not keep a send alive.
          if (!cells.has(c) && !stampFields?.has(c.slice(c.lastIndexOf("\u0000") + 1))) { all = false; break; }
        }
        if (all) out.push(id);
      }
      return out;
    };
    // How a send ordered after `after` goes out. Sends leave in call order,
    // so one still on its first attempt cannot be overtaken: the follower
    // goes at once and marks it overtaken, so a failure of it is not retried
    // after the follower landed. One already retrying (or a receipt, whose
    // ambiguous failures replay) is waited for. One parked in the outbox
    // holds the follower there too (false), so the drain keeps ts order.
    // Null: send now.
    // Only a send the follower wholly writes back (`reverses`) can be
    // overtaken: a dropped failure of any other would leave a write of it
    // the follower never makes, so those are waited for too.
    const settledInOrder = (
      after: readonly string[] | undefined,
      reverses: readonly string[] | undefined,
    ): Promise<boolean> | null => {
      if (!after?.length) return null;
      const overtakable = new Set(reverses ?? []);
      const live = after
        .map((id) => [id, liveSends.get(id)] as const)
        .filter((e): e is readonly [string, LiveSend] => !!e[1]);
      const parked = () => after.some((id) => parkedOutboxIds.has(id));
      // A delete waiting live for its own page's creates (branch 1) is followed as a live send is once it goes on
      // the wire, not held until its answer: its restore leaves right after it, in call order (RC35 391 6n.n).
      if (live.some(([, s]) => s.waiting && s.createWait) && !live.some(([id, s]) => s.retrying || s.receipt || !overtakable.has(id) || (s.waiting && !s.createWait))) {
        return Promise.all(live.map(([, s]) => s.sent)).then(() => {
          if (parked()) return false;
          const again = settledInOrder(after, reverses);
          return again ? again : true;
        });
      }
      if (live.some(([id, s]) => s.retrying || s.waiting || s.receipt || !overtakable.has(id))) {
        return Promise.all(live.map(([, s]) => s.settled)).then(() => !parked());
      }
      if (parked()) return Promise.resolve(false);
      for (const [id, s] of live) {
        s.overtaken = true;
        noteOvertaken(id);
      }
      return null;
    };
    // coalesceKey → newest enqueued row for that key (by entry ts — enqueue
    // COMPLETIONS can invert order under slow storage). A newer row retires
    // the older one; an older row that completes late retires itself.
    const coalescedOutboxIds = new Map<string, { id: string; ts: number }>();

    // Sends the server acknowledged, by outbox id (bounded). Such a write
    // landed: no drain sends its row again, however long its removal from
    // disk takes or whatever pass read it first (F36).
    const ackedOutboxIds = new Set<string>();
    // When each send was settled (acknowledged or retired), on one counter:
    // the drain asks whether a row settled after it read the outbox.
    let settleClock = 0;
    const settledAt = new Map<string, number>();
    // Sends the server refused, or that a later write reversing them overtook (DispatchOvertakenError: thrown only
    // after a failed attempt, never after an ack, so such a write never landed). Bounded. Neither gets an args-parity
    // copy: that copy is for a row the server acknowledged, and a copy of a refused write would land what the server
    // refused (RC39 soak 101471: a refused 3.done=true copied in the same op, answered ok, held for 164 ops).
    const refusedOutboxIds = new Set<string>();
    const noteRefused = (id: string) => {
      refusedOutboxIds.delete(id);
      refusedOutboxIds.add(id);
      for (const old of refusedOutboxIds) { if (refusedOutboxIds.size <= 4096) break; refusedOutboxIds.delete(old); }
    };
    const noteSettledAt = (id: string) => {
      settledAt.delete(id);
      settledAt.set(id, ++settleClock);
      for (const old of settledAt.keys()) { if (settledAt.size <= 4096) break; settledAt.delete(old); }
    };
    // Rows whose create this page sent and saw acknowledged: the server holds them, as a push would show. Read only by
    // the delete decision (RC35 rc35s5 soak 300118 shrink: a page's own acked create, then a delete before any push).
    // Rows relayed from a follower are not in it: this page never saw their ack. Bounded.
    const ackedCreateRows = new Set<string>();
    // The locks of sends the server acknowledged (bounded): a displaced row lock among them is never re-planted.
    const ackedLockIds = new Set<string>();
    const noteAcked = (id: string) => {
      for (const l of knownRows.get(id)?.locks ?? []) if (l.lock !== undefined) { ackedLockIds.delete(l.lock); ackedLockIds.add(l.lock); }
      for (const old of ackedLockIds) { if (ackedLockIds.size <= 8192) break; ackedLockIds.delete(old); }
      for (const l of knownRows.get(id)?.locks ?? []) {
        if (l.membership !== "include" || l.recordId === "") continue;
        ackedCreateRows.add(`${l.storeKey}\u0000${l.recordId}`);
      }
      for (const old of ackedCreateRows) { if (ackedCreateRows.size <= 4096) break; ackedCreateRows.delete(old); }
      noteSettledAt(id);
      ackedOutboxIds.delete(id);
      ackedOutboxIds.add(id);
      for (const old of ackedOutboxIds) { if (ackedOutboxIds.size <= 4096) break; ackedOutboxIds.delete(old); }
      // On disk too, before the removal: a page that reloads or dies first
      // leaves a row the next page's drain removes rather than sends. Only an
      // atomic update can, since a put would bring back a row already removed.
      const update = outboxUpdateFn;
      if (update) void Promise.resolve(update(id, (e) => (e.acked ? undefined : { ...e, acked: true }))).catch(() => {});
    };
    // A live write held behind earlier pages' parked rows (heldOverlapping) is
    // sent as soon as they are, ahead of the drain backlog: the drain takes
    // the rows it names first, in their own order, then the write (rank 0,
    // then 1). Without this a host that dies before its drain reaches them
    // leaves the write unsent for good, while main sends it at once (soak
    // mid-doc 103814: three hosts in a row died behind the same backlog).
    const urgentRows = new Map<string, 0 | 1>();
    const noteHeldBehind = (writer: string, behind: readonly string[]) => {
      const earlier = behind.filter((id) => { const r = knownRows.get(id); return !!r && !r.mine; });
      if (earlier.length === 0) return;
      for (const id of earlier) if (!urgentRows.has(id)) urgentRows.set(id, 0);
      urgentRows.set(writer, 1);
    };
    // The row ids a row's action args name (every string in them, bounded). A write of a row its page never
    // held records no cell for it, as its state diff touched nothing there, but the call the server runs from
    // its args still writes that row (100405: a deleteMany named a row whose create, made on a page that had
    // left, was still on disk unsent; hoisted ahead of the create, the delete found nothing and the create
    // then made the row again). Such a write waits behind the older unsent create of a row it names, as one
    // whose cells show the row does.
    const argIdsMemo = new WeakMap<object, ReadonlySet<string>>();
    const argIdsOf = (e: OutboxEntry): ReadonlySet<string> => {
      const args = e.args as unknown;
      if (args === null || typeof args !== "object") return typeof args === "string" ? new Set([args]) : new Set();
      let ids = argIdsMemo.get(args as object);
      if (ids) return ids;
      const out = new Set<string>();
      const walk = (v: unknown, depth: number) => {
        if (out.size >= 4096) return;
        if (typeof v === "string") { out.add(v); return; }
        if (v === null || typeof v !== "object" || depth > 6) return;
        if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1); return; }
        for (const k in v as Record<string, unknown>) walk((v as Record<string, unknown>)[k], depth + 1);
      };
      walk(args, 0);
      ids = out;
      argIdsMemo.set(args as object, ids);
      return ids;
    };
    // The ids at the arg positions where a row's locked record ids sit: the structural record positions of its
    // call. An index in a list of records (an array of arrays or objects, or of ids: two or more locked ids in it)
    // is any index; an index in other arrays of plain values (a tuple's slots, [id, text]) stays exact, so a text
    // slot never reads as the id slot beside it. Empty when no locked id sits in its args.
    const structuralArgIds = (e: OutboxEntry, lockIds: ReadonlySet<string>): ReadonlySet<string> => {
      const at = new Map<string, string[]>();
      const walk = (v: unknown, path: string, depth: number) => {
        if (typeof v === "string") { const list = at.get(path); if (list) list.push(v); else at.set(path, [v]); return; }
        if (v === null || typeof v !== "object" || depth > 6) return;
        if (Array.isArray(v)) {
          // A list of records: an array of arrays or objects, or an array of plain values that holds two or more of
          // the row's locked ids (a list of ids, as docEditMany's).
          const records = v.length > 0 && (v.every((x) => x !== null && typeof x === "object") || v.filter((x) => typeof x === "string" && lockIds.has(x)).length >= 2);
          v.forEach((x, i) => walk(x, path + "/" + (records ? "*" : String(i)), depth + 1));
          return;
        }
        for (const k in v as Record<string, unknown>) walk((v as Record<string, unknown>)[k], path + "/" + k, depth + 1);
      };
      walk(e.args as unknown, "", 0);
      const out = new Set<string>();
      for (const values of at.values()) if (values.some((x) => lockIds.has(x))) for (const x of values) out.add(x);
      return out;
    };
    // Whether `creator` creates, unconfirmed by the server, a row `named` names.
    // Only a create in a collection the waiting row itself writes counts: ids are unique per collection, not across them
    // (soak 300041: a doc edit naming doc "k" was held behind an unrelated create of task "k", and a newer edit of its doc
    // overtook it). A row with no locks names no collection, so it keeps waiting on any create its args name.
    const storesOf = (e: OutboxEntry): ReadonlySet<string> => new Set((knownRows.get(e.id)?.locks ?? e.locks ?? []).map((l) => l.storeKey));
    const createsNamedRow = (creatorLocks: readonly ActionFieldLock[] | undefined, named: ReadonlySet<string>, stores: ReadonlySet<string>): boolean =>
      named.size > 0 && (creatorLocks ?? []).some((l) => l.membership === "include" && (stores.size === 0 || stores.has(l.storeKey)) && named.has(l.recordId) && !serverHoldsRow(l));
    // The cells a row writes, for drain order: its patch cells, and a key per
    // field lock, so a collection whose writes carry no patch (args-only,
    // ct-100597) still shows which rows write the same field.
    const orderCells = (e: OutboxEntry): Set<string> => {
      const out = new Set<string>(knownRows.get(e.id)?.cells ?? cellsOf(e.patches));
      for (const l of e.locks ?? []) if (l.recordId !== "" && !l.membership) out.add(`lock\u0000${l.key}`);
      return out;
    };
    // Urgent rows first (rank 0, then 1), the rest in stamp order. An urgent
    // row never goes ahead of an older row still to send that writes one of
    // its cells: that row goes first (and, before it, any older row sharing
    // its own cells), so the order of every cell's writes stays the stamp
    // order, as on main, whatever the urgency (condition 2). A trim of the
    // older re-send would cover a patch, not a call the server runs from its
    // args.
    function* drainOrder(entries: readonly OutboxEntry[]) {
      const left = [...entries];
      const cells = new Map<string, Set<string>>();
      const cellsOfRow = (e: OutboxEntry) => { let c = cells.get(e.id); if (!c) { c = orderCells(e); cells.set(e.id, c); } return c; };
      while (left.length > 0) {
        let i = left.findIndex((e) => urgentRows.get(e.id) === 0);
        if (i < 0) i = left.findIndex((e) => urgentRows.get(e.id) === 1);
        if (i > 0) {
          for (;;) {
            const mine = cellsOfRow(left[i]);
            let j = left.findIndex((o, k) => k < i && shares(mine, cellsOfRow(o)));
            if (j < 0) {
              const named = argIdsOf(left[i]);
              const stores = storesOf(left[i]);
              j = left.findIndex((o, k) => k < i && createsNamedRow(knownRows.get(o.id)?.locks ?? o.locks, named, stores));
              if (j >= 0) engineStats.argCreateHolds++;
            }
            if (j < 0) break;
            i = j;
          }
        }
        const [e] = left.splice(i < 0 ? 0 : i, 1);
        yield e;
      }
    }
    // The older rows on disk that create a row this row writes (as
    // waitsOnCreate tests for one).
    const creatorsOnDisk = (entry: OutboxEntry, rows: ReadonlyMap<string, OutboxEntry>): string[] => {
      const me = knownRows.get(entry.id);
      const myRows = new Set([...(me?.cells ?? cellsOf(entry.patches))].map(rowCellOf));
      const named = argIdsOf(entry);
      const stores = storesOf(entry);
      if (myRows.size === 0 && named.size === 0) return [];
      const self = me ?? { ts: entry.ts, local: entry.owner === outboxOwner };
      const out: string[] = [];
      for (const id of rows.keys()) {
        if (id === entry.id || retiredOutboxIds.has(id)) continue;
        const r = knownRows.get(id);
        if (!r || !isLater(self, r)) continue;
        if ((r.locks ?? []).some((l) => { const table = l.membership === "include" ? groupCtx.tableMap[l.storeKey]?.table : undefined; return !!table && myRows.has(`${table}\u0000${l.recordId}`) && !serverHoldsRow(l); })) out.push(id);
        else if (createsNamedRow(r.locks, named, stores)) { out.push(id); engineStats.argCreateHolds++; }
      }
      return out;
    };
    // An earlier page's row whose every lock has landed here (an answer to
    // the lock, or the server's echo of its value under that lock) was
    // delivered: it is never sent again (F36) and holds nothing. A lock this
    // window no longer holds (a newer write took the cell) shows no landing,
    // so the row is not taken as delivered on that account.
    // Per drain pass (keyed by its row list): each cell to the rows of other live windows that write it and are
    // not sent, built once, so the hold costs a lookup per cell, not a scan of the outbox per row (a 164-row
    // per-row edit over a 500-row outbox: ~40 ms per pass by scan in Chrome, ~0.2 ms with the index).
    // A row's locked rows, as collection and id: what an args-only row (a doc edit, its text in the args and no
    // patch) writes, since it has no cells to compare (RC35 m30soak 300038).
    const lockRowsOf = (e: OutboxEntry): Set<string> =>
      new Set((knownRows.get(e.id)?.locks ?? e.locks ?? []).filter((l) => l.recordId !== "").map((l) => `${l.storeKey}\u0000${l.recordId}`));
    const unsentByCell = new WeakMap<readonly OutboxEntry[], { cells: Map<string, OutboxEntry[]>; lockRows: Map<string, OutboxEntry[]> }>();
    const heldByOlderElsewhere = (entry: OutboxEntry, ts: number, all: readonly OutboxEntry[], live: ReadonlySet<string> | null): boolean => {
      if (live === null) return false;
      let built = unsentByCell.get(all);
      if (!built) {
        built = { cells: new Map(), lockRows: new Map() };
        for (const o of all) {
          if (o.owner === undefined || o.owner === outboxOwner || !live.has(o.owner) || o.sentAt !== undefined || o.acked) continue;
          // Keyed by row, so a create's row cell meets an edit of a field of that row; shares() then decides.
          const rows = new Set([...cellsOf(o.patches)].map(rowCellOf));
          for (const r of rows) { const list = built.cells.get(r); if (list) list.push(o); else built.cells.set(r, [o]); }
          for (const r of lockRowsOf(o)) { const list = built.lockRows.get(r); if (list) list.push(o); else built.lockRows.set(r, [o]); }
        }
        unsentByCell.set(all, built);
      }
      const index = built.cells;
      const me = { ts, id: entry.id };
      const mine = cellsOf(entry.patches);
      const skip = (o: OutboxEntry) => o.id === entry.id || o.owner === entry.owner || retiredOutboxIds.has(o.id) || ackedOutboxIds.has(o.id) || inFlightOutboxIds.has(o.id);
      // An args-only row waits behind another live window's older unsent row of a row it names by lock: the server
      // runs each from its args, so whichever lands last decides the row, and without this a newer edit could go
      // first and the older one land over it.
      if (mine.size === 0) {
        for (const r of lockRowsOf(entry)) {
          for (const o of built.lockRows.get(r) ?? []) {
            if (skip(o)) continue;
            if (isLater(me, { ts: knownRows.get(o.id)?.ts ?? o.ts, id: o.id })) return true;
          }
        }
        return false;
      }
      if (index.size === 0) return false;
      const seen = new Set<string>();
      for (const r of new Set([...mine].map(rowCellOf))) {
        for (const o of index.get(r) ?? []) {
          if (seen.has(o.id)) continue;
          seen.add(o.id);
          if (skip(o)) continue;
          if (!shares(mine, cellsOf(o.patches))) continue;
          if (isLater(me, { ts: knownRows.get(o.id)?.ts ?? o.ts, id: o.id })) return true;
        }
      }
      return false;
    };
    const deliveredByLanding = (entry: OutboxEntry): boolean => {
      if (entry.owner === outboxOwner) return false;
      // A row never sent (no sentAt): a landing read off the server for it
      // was made by another writer, and says nothing of a call the server
      // runs from its args (400470: an offline note edit, its text in the
      // args, retired because another page had made the note).
      const sent = entry.sentAt !== undefined;
      if (!sent) {
        // Never sent: only an action whose whole effect is that its rows exist
        // (a deduplicated create, or a declared restore) counts, by the rows
        // it makes, each on the server by a push: that effect holds whoever
        // made the row, and a stale restore never resurrects a row deleted
        // later (400197). Its field locks are those rows' fields. An upsert or
        // any action carrying more in its args has effects beyond existence,
        // and another writer's landing never delivers it (400470).
        if (!dedupedCreateActions.has(entry.action) && !restoreActions.has(entry.action)) return false;
        const locks0 = (entry.locks ?? []).filter((l) => l.membership !== "exclude" && l.recordId !== "");
        const made = new Set(locks0.filter((l) => l.membership === "include").map((l) => `${l.storeKey}\u0000${l.recordId}`));
        if (made.size === 0) return false;
        const state0 = get();
        return locks0.every((l) => made.has(`${l.storeKey}\u0000${l.recordId}`) && rowConfirmed(l.storeKey, l.recordId) && rowOf((state0 as any)[l.storeKey], l.recordId) !== undefined);
      }
      const state = get();
      // A field lock lands on its value; a create's include lock lands when the
      // row it made comes back from the server. An exclude (a delete) is left
      // to its own send.
      const locks = (entry.locks ?? []).filter((l) => l.membership !== "exclude" && l.recordId !== "" && l.lock !== undefined);
      if (locks.length === 0) return false;
      return locks.every((l) => {
        const e = lockOf(state, l.storeKey, l.recordId, l.key);
        if (e) return e.type !== "exclude" && e.lock === l.lock && !!e.landed;
        // A create's include lock this window no longer holds, on a row a
        // server push delivered to this page: the server holds it, and the
        // create did what it came to do. A row known only from a local stub or
        // the shared cache is no landing (rowConfirmed). Only an action whose
        // whole effect is that its rows exist (a deduplicated create, or a
        // declared restore) is delivered by the row being there, as for a row
        // never sent: an upsert or any action carrying more in its args may
        // have reached the server only as the row another writer made, and its
        // own call must still go (RC33 soak 604: a killed host's note edit,
        // its text in the args, retired because the note existed).
        return l.membership === "include" && (dedupedCreateActions.has(entry.action) || restoreActions.has(entry.action)) && rowConfirmed(l.storeKey, l.recordId) && rowOf((state as any)[l.storeKey], l.recordId) !== undefined;
      });
    };
    const retireOutboxEntry = async (
      id: string,
      enqueued: Promise<unknown> | null,
    ) => {
      retiredOutboxIds.add(id);
      urgentRows.delete(id);
      noteSettledAt(id);
      if (draining()) retiredSinceDrainLoad.add(id);
      parkedOutboxIds.delete(id);
      parkedCells.delete(id);
      knownRows.delete(id);
      releaseBehind();
      try {
        // Wait for the row to exist (or for its write to have failed) before
        // deleting it, so the delete can't lose the race with its own commit.
        if (enqueued) await enqueued.catch(() => {});
        await removeRow(outboxRemoveFn, id);
      } catch {
        // The id stays in retiredOutboxIds; the next drain skips dispatching
        // it and retries the removal there.
        return;
      }
      retiredOutboxIds.delete(id);
    };

    // Every outbox row this page knows (enqueued here, or loaded by a drain),
    // with the cells it writes. A delivered row takes its cells out of every
    // older row still parked, on disk, before its own row is removed: a parked
    // row must never carry a cell a later delivered write owns. The in-page
    // writer index (laterOwned) trims a replay only while this page lives;
    // after a reload the delivered row is gone and nothing else remembers it.
    type KnownRow = {
      /** Its outbox id: breaks a stamp tie the same way in every window. */
      id?: string;
      ts: number;
      local: boolean;
      /** Written by this page. */
      mine: boolean;
      cells: ReadonlySet<string>;
      enqueued: Promise<unknown> | null;
      patches?: Record<string, Record<string, any>>;
      locks?: readonly ActionFieldLock[];
      /** Its send went out at least once (OutboxEntry.sentAt, or this page sent it). */
      sent?: boolean;
    };
    const knownRows = new Map<string, KnownRow>();
    // A send is leaving: its row went out, here and on disk, so no newer write
    // of its cells waits behind it any more (an older build's row, with no
    // marker, still counts as unsent). The disk mark is one atomic update.
    const markSent = (id: string) => {
      const r = knownRows.get(id);
      if (r && !r.sent) knownRows.set(id, { ...r, sent: true });
      const update = outboxUpdateFn;
      if (update) void Promise.resolve(update(id, (e) => (e.sentAt !== undefined ? undefined : { ...e, sentAt: Date.now() }))).catch(() => {});
    };
    // An attempt of it ended in an error (a server error, a timeout, a network
    // failure): it is unsent again, here and on disk, so a newer write of its
    // cells waits behind it once more. Its retry (live, or the drain's) goes
    // first, and the newer write after it, whether or not the failed attempt
    // landed. Only a send that left and has no outcome yet holds nothing.
    const markUnsent = (id: string) => {
      const r = knownRows.get(id);
      if (r?.sent) knownRows.set(id, { ...r, sent: false });
      const update = outboxUpdateFn;
      if (update) void Promise.resolve(update(id, (e) => { if (e.sentAt === undefined) return undefined; const { sentAt: _, ...rest } = e; return rest as OutboxEntry; })).catch(() => {});
    };
    // Outbox rows this page did not write become known writers: earlier
    // pages' rows, and live windows' rows (sorted where their write reached
    // this window, if it did). This page's own live, parked or retiring rows
    // are known already, or write nothing any more.
    const registerRows = (rows: readonly OutboxEntry[]) => {
      let newestEarlier = -Infinity;
      for (const entry of rows) {
        if (knownRows.has(entry.id) || retiredOutboxIds.has(entry.id) || retiredSinceDrainLoad.has(entry.id) || inFlightOutboxIds.has(entry.id) || liveSends.has(entry.id)) continue;
        if (entry.owner === outboxOwner && !draining()) continue;
        const cells = cellsOfSend(entry.patches, entry.locks);
        const mine = entry.owner === outboxOwner;
        const local = mine || !isEarlierRow(entry);
        // Its forced cells travel with it: no ack refuses their replay, so
        // the send-time drop behind any newer write of the cell applies here
        // too (an adopted row, mid 473).
        if (entry.forced?.length && !forcedOf.has(entry.id)) forcedOf.set(entry.id, new Set(entry.forced));
        // The rows it overtook (written back whole) are covered here as on the
        // page that wrote it: laterOwned trims them, and the drain drops them
        // rather than replaying their older values (104189).
        for (const id of entry.overtakes ?? []) noteOvertaken(id);
        const ts = entry.ts;
        knownRows.set(entry.id, { id: entry.id, ts, local, mine, cells, enqueued: null, patches: entry.patches, locks: sentLocks(entry.patches, entry.locks), ...(entry.sentAt !== undefined ? { sent: true } : {}) });
        noteWriter(ts, cells, entry.after, local, entry.id, elementCellsOf(entry.patches), false, undefined, forcedValues(entry.patches, forcedOf.get(entry.id)));
        if (!mine && entry.ts > newestEarlier) newestEarlier = entry.ts;
      }
      if (newestEarlier > lastOutboxTs) lastOutboxTs = newestEarlier;
    };
    // A row a create makes is the server's once a server push delivered it to
    // this window and no include lock of its own is on it. An edit of
    // it then has no create to wait for, whatever happened to the create's
    // other rows (soak mid-doc 103814: an edit of row 12 waited on the seed's
    // createMany, re-sent and refused for rows deleted since, for good).
    const serverHoldsRow = (l: ActionFieldLock): boolean => {
      const state = get();
      if (lockOf(state, l.storeKey, l.recordId, l.key) !== undefined) return false;
      // Only the server's word: a row a server push delivered to this page.
      // A local create stub, or a row hydrated from the shared cache, may not
      // exist on the server yet, so an edit of it still waits for its create.
      if (!rowConfirmed(l.storeKey, l.recordId)) return false;
      return rowOf((state as any)[l.storeKey], l.recordId) !== undefined;
    };
    // Whether a row writes a row an older row still on disk creates.
    const waitsOnCreate = (entry: OutboxEntry, onDisk: ReadonlySet<string>): boolean => {
      const me = knownRows.get(entry.id);
      const myRows = new Set([...(me?.cells ?? cellsOf(entry.patches))].map(rowCellOf));
      const named = argIdsOf(entry);
      const stores = storesOf(entry);
      if (myRows.size === 0 && named.size === 0) return false;
      const self = me ?? { ts: entry.ts, local: entry.owner === outboxOwner };
      for (const id of onDisk) {
        if (id === entry.id || retiredOutboxIds.has(id)) continue;
        const r = knownRows.get(id);
        if (!r || !isLater(self, r)) continue;
        if (createsNamedRow(r.locks, named, stores)) { engineStats.argCreateHolds++; return true; }
        for (const l of r.locks ?? []) {
          if (l.membership !== "include") continue;
          const table = groupCtx.tableMap[l.storeKey]?.table;
          if (table && myRows.has(`${table}\u0000${l.recordId}`) && !serverHoldsRow(l)) return true;
        }
      }
      return false;
    };
    // An acknowledged write landed: the server refuses an edit of a row it
    // does not hold rather than dropping it, so nothing ever sends a delivered
    // write again (F36). A create that needed a retry is no reason to: the
    // writes of its rows that were acknowledged meanwhile found the row.
    const trimOlderRows = async (id: string) => {
      const me = knownRows.get(id);
      knownRows.delete(id);
      releaseBehind();
      if (me) await trimRowsOlderThan(me);
    };
    // Take a write's cells off every older row on disk, this window's and
    // (through the update hook) other windows': its value supersedes theirs.
    const trimRowsOlderThan = async (me: KnownRow) => {
      const load = outboxLoadFn;
      const put = outboxEnqueueFn;
      if (me.cells.size === 0 || !load || !put) return;
      // Rows other windows parked since this page last read the outbox are
      // older writes this delivery may need to trim too.
      if (earlierRows) {
        try {
          registerRows((await load()).filter((e) => e.owner !== outboxOwner));
        } catch {
          // The in-page index trims what it knows.
        }
      }
      const victims = [...knownRows].filter(([vid, r]) => r !== me && isLater(me, r) && !retiredOutboxIds.has(vid) && shares(r.cells, me.cells));
      const superseded = wholeCells(me.cells, me.patches);
      await trimRowsOnDisk(victims.map(([vid, r]) => [vid, r, superseded]));
    };
    // Take `cells` out of each row on disk (a later write owns them now).
    const trimRowsOnDisk = async (victims: ReadonlyArray<readonly [string, KnownRow, ReadonlySet<string>]>) => {
      const load = outboxLoadFn;
      const put = outboxEnqueueFn;
      if (victims.length === 0 || !load || !put) return;
      // In each row's write chain (rowWrites), reading the row only once every
      // earlier write of it is on disk and storing it under its disk stamp, so
      // a trim, a restamp and a re-park of one row never overwrite each other.
      const before = Promise.all(victims.map(([vid, r]) => Promise.all([r.enqueued?.catch(() => {}), afterRowWrites(vid)])));
      const trimmed = (entry: OutboxEntry, r: KnownRow, cells: ReadonlySet<string>): OutboxEntry | undefined => {
        const overlap = new Set([...r.cells].filter((c) => cells.has(c)));
        const patches = withoutCells(entry.patches, overlap);
        if (patches === entry.patches) return undefined;
        const left = patches && Object.keys(patches).length > 0 ? patches : undefined;
        return { ...entry, patches: left, locks: sentLocks(left, entry.locks) };
      };
      const update = outboxUpdateFn;
      const edit = before.then(async () => {
        // A victim may be another window's row, which that window can deliver
        // and remove at any moment: the rewrite goes through update, so a row
        // removed since it was read is never put back (F26).
        const rows = update ? null : new Map((await load()).map((e) => [e.id, e]));
        for (const [vid, r, cells] of victims) {
          if (retiredOutboxIds.has(vid)) continue;
          let next: OutboxEntry | undefined;
          if (update) {
            await update(vid, (entry) => {
              next = trimmed(entry, r, cells);
              return next && stampForDisk(next);
            });
          } else {
            // Without an atomic update only this page's own rows are rewritten:
            // another window can deliver and remove its row between this read
            // and a put, and the put would hand the answered write to every
            // later drain. Other windows' rows are trimmed in memory when sent.
            const entry = rows!.get(vid);
            if (!entry || entry.owner !== outboxOwner) continue;
            next = trimmed(entry, r, cells);
            if (next) await put(stampForDisk(next));
          }
          if (!next) continue;
          settleDroppedLocks(trimmedLocks(r.cells, cellsOf(next.patches), r.locks));
          r.cells = cellsOfSend(next.patches, next.locks);
          r.patches = next.patches;
          r.locks = next.locks;
        }
      });
      for (const [vid] of victims) rowWrites.set(vid, edit);
      try {
        await edit;
      } catch (error) {
        // The in-page writer index still trims these rows' replays in this page.
        console.error("[local-first] failed to trim parked writes a later write overtook", error);
      }
    };

    // Writes of other windows (replicationRuntime). The host's broadcast
    // stream orders every window's writes: a follower's write takes its place
    // there when the host applies its mut, which the follower learns from the
    // echo. A peer's write that arrives after the echo of this window's write
    // of the same cell is newer than it.
    // Cells of this window's sends the stream has placed (echo seen), by send.
    const sequencedCells = new Map<string, Set<string>>();
    const cellValue = (r: KnownRow, cell: string): { has: boolean; value?: unknown } => {
      const [table, row, field] = cell.split("\u0000");
      const fields = r.patches?.[table!]?.[row!];
      if (!fields || field === undefined || !Object.prototype.hasOwnProperty.call(fields, field)) return { has: false };
      return { has: true, value: fields[field] };
    };
    // The cells a replicated update wrote: a mut's edited fields with their
    // values (ReplicationUpdate.fields), the fields a broadcast names per row
    // (`wrote`), or every field of a row written whole.
    const updateCells = (u: ReplicatedWrite): Array<{ cell: string; value?: unknown; id: string }> => {
      const table = groupCtx.tableMap[u.key]?.table;
      if (!table) return [];
      const out: Array<{ cell: string; value?: unknown; id: string }> = [];
      if (rolledBack(u)) return [];
      for (const [id, fields] of Object.entries(u.fields ?? {})) {
        for (const [field, value] of Object.entries(fields ?? {})) out.push({ cell: `${table}\u0000${id}\u0000${field}`, value, id });
      }
      for (const row of u.upserts ?? []) {
        const id = row?._id;
        if (id == null) continue;
        for (const field of u.wrote?.[String(id)] ?? Object.keys(row)) {
          if (field === "_id") continue;
          out.push({ cell: `${table}\u0000${id}\u0000${field}`, value: row[field], id: String(id) });
        }
      }
      for (const id of u.removes ?? []) out.push({ cell: `${table}\u0000${id}`, id });
      return out;
    };
    // The host echoed this window's write: the cells whose echoed value is
    // the one a send of this page wrote are placed for that send.
    const noteOwnEcho = (updates: ReadonlyArray<ReplicatedWrite>) => {
      const echoed = updates.flatMap(updateCells);
      if (echoed.length === 0) return;
      // The host applies muts in the order they were sent, so an echo of a
      // cell answers this page's oldest unplaced send of it that wrote the
      // echoed value; every older unplaced send of the cell was applied before
      // it (a mut that changed nothing on the host echoes nothing). Those are
      // placed; a later send of the same value is not.
      for (const { cell, value } of echoed) {
        const unplaced = [...knownRows]
          .filter(([id, r]) => r.mine && r.cells.has(cell) && !sequencedCells.get(id)?.has(cell) && cellValue(r, cell).has)
          .sort((a, b) => a[1].ts - b[1].ts);
        const at = unplaced.findIndex(([, r]) => sameValue(cellValue(r, cell).value, value));
        if (at === -1) continue;
        for (const [id] of unplaced.slice(0, at + 1)) {
          let set = sequencedCells.get(id);
          if (!set) sequencedCells.set(id, (set = new Set()));
          set.add(cell);
        }
      }
    };
    // Another window's write of these cells, placed after this window's
    // writes the stream already placed (all of them on the host, which is the
    // stream). Those sends, and rows earlier pages left, are older: a retry or
    // replay of theirs drops the cells, on disk too, and the locks they
    // planted yield so the newer value shows.
    // Where each peer write of a cell took its place in this window's order
    // (its value, and the ts it sorts at). A live window's outbox row a drain
    // loads later carries one of these writes; it sorts there, not at its
    // wall-clock ts, which says nothing across windows.
    const peerPlaces = new Map<string, Array<{ value: unknown; at: number }>>();
    // A refused write's rollback (`rollback`, or `release` from a follower
    // that predates the mark): what that window fell back to, not a write, so
    // it neither places a writer nor settles another window's lock (F25, F26).
    const rolledBack = (u: ReplicatedWrite) => !!u.rollback || !!u.release;
    const landEarlierLocks = (updates: ReadonlyArray<ReplicatedWrite>) => {
      const state = get();
      const hits: Array<{ store: string; id: string; key: string; entry: PendingEntry }> = [];
      for (const u of updates) {
        if (rolledBack(u)) continue;
        for (const [id, fields] of Object.entries(u.fields ?? {})) {
          for (const field of Object.keys(fields ?? {})) {
            const key = `${u.key}:${id}:${field}`;
            const entry = lockOf(state, u.key, id, key);
            if (entry?.type === "field" && !entry.landed && entry.lock !== undefined && !plantedHere(entry.lock) && entry.lock !== u.locks?.[id]?.[field]) hits.push({ store: u.key, id, key, entry });
          }
        }
        for (const row of u.upserts ?? []) {
          if (row?._id == null) continue;
          const id = String(row._id);
          for (const field of u.wrote?.[id] ?? Object.keys(row)) {
            if (field === "_id") continue;
            const key = `${u.key}:${id}:${field}`;
            const entry = lockOf(state, u.key, id, key);
            if (entry?.type === "field" && !entry.landed && entry.lock !== undefined && !plantedHere(entry.lock)) hits.push({ store: u.key, id, key, entry });
          }
        }
      }
      settleGuessed(hits);
    };
    // A peer's write arrives as whole rows (the host applying a follower's
    // mut, a follower applying the host's or another follower's write), so
    // fields it did not write ride along with whatever that window last
    // showed. An equal value there is no echo of this window's write of that
    // field, so its lock is held (behind) for the apply, which runs right after.
    // A snapshot from the host is the host's state, which holds its mirrors
    // of this window's own unconfirmed writes: an equal value there is no echo
    // either, so every field lock on its rows is held for the apply (F29).
    // Cells a host relayed as held (another window's unconfirmed write shown
    // here with no lock of this window's), with the server base it sent when
    // known. A later relay of the row that does not name the cell clears it.
    const relayedBase = new Map<string, { base?: unknown; own?: true; ts?: number }>();
    const serverPriorOf = (l: ActionFieldLock): ActionFieldLock => {
      if (l.membership !== "exclude" || !l.prior || typeof l.prior !== "object") return l;
      let row: Record<string, unknown> | null = null;
      let stale = false;
      for (const f of Object.keys(l.prior)) {
        const rb = relayedBase.get(`${l.storeKey}:${l.recordId}:${f}`);
        if (!rb) continue;
        row ??= { ...(l.prior as Record<string, unknown>) };
        if (rb.base === undefined) { stale = true; continue; }
        const v = seenValue(rb.base);
        if (v === undefined) delete row[f];
        else row[f] = v;
      }
      if (!row) return l;
      return { ...l, prior: stale ? unguessedRow(row, "", undefined) : row };
    };
    // This window is the host now: a cell it shows from the previous host's
    // own unconfirmed write, held by no lock here (the write was never on
    // disk to adopt, or died with that page), goes back to the server value
    // the old host relayed, and loses its row version so the next push
    // repairs it: the relayed base is the old host's record, which can predate
    // the server's word on the row (an adopted lock planted after a push the
    // dead page's write had already landed in, note/tag 80). A live
    // follower's write (mirrored there) is left as shown (F46).
    const settleRelayedOwnCells = () => {
      const state = get();
      const hits: Array<{ store: string; id: string; key: string; entry: PendingEntry }> = [];
      for (const [k, rb] of relayedBase) {
        if (!rb.own) continue;
        const first = k.indexOf(":");
        const last = k.lastIndexOf(":");
        if (first <= 0 || last <= first) continue;
        const store = k.slice(0, first);
        const id = k.slice(first + 1, last);
        relayedBase.delete(k);
        if (lockOf(state, store, id, k) !== undefined || (state.pending as Record<string, PendingEntry> | undefined)?.[k] !== undefined) continue;
        const row = lockedRow(state[store], id);
        if (!row) continue;
        hits.push({ store, id, key: k, entry: { type: "field", value: row[k.slice(last + 1)], ...(rb.base !== undefined ? { base: rb.base } : {}) } as PendingEntry });
      }
      if (hits.length > 0) unguessCells(hits.map((h) => ({ ...h, entry: { ...h.entry, ...(h.entry.base !== undefined ? { seen: [h.entry.base] } : {}) } })), true);
    };
    const noteRelayedRows = (updates: ReadonlyArray<ReplicatedWrite>) => {
      for (const u of updates) {
        // Cells the host relayed held that the server has confirmed since.
        for (const [id, fields] of Object.entries(u.confirmed ?? {})) for (const f of fields) relayedBase.delete(`${u.key}:${id}:${f}`);
        for (const row of u.upserts ?? []) {
          if (row?._id == null) continue;
          const id = String(row._id);
          // The host's word on whether the server has confirmed the row in its page.
          if (watchedCollections.has(u.key)) {
            if (u.unconfirmed?.includes(id)) relayUnconfirmed.add(`${u.key}\u0000${id}`);
            else relayUnconfirmed.delete(`${u.key}\u0000${id}`);
          }
          const held = u.held?.[id];
          for (const field of Object.keys(row)) {
            if (field === "_id") continue;
            const k = `${u.key}:${id}:${field}`;
            relayedBase.delete(k);
            if (held?.includes(field)) {
              const base = u.heldBase?.[id]?.[field];
              const own = !!u.heldOwn?.[id]?.includes(field);
              relayedBase.set(k, { ...(base !== undefined ? { base } : {}), ...(own ? { own: true } : {}), ...(typeof u.ts === "number" ? { ts: u.ts } : {}) });
            }
          }
        }
      }
      for (const k of relayedBase.keys()) { if (relayedBase.size <= 8192) break; relayedBase.delete(k); }
    };
    // A lock under a hold whose restore is still queued, with the state it had
    // before the first of them: a second relay in the same tick must restore
    // that, not what the first relay's apply recorded meanwhile (S1).
    const heldBefore = new Map<string, { entry: PendingEntry; holds: number }>();
    const holdUnwrittenLocks = (updates: ReadonlyArray<ReplicatedWrite>, snapshot = false) => {
      const state = get();
      type Hit = { store: string; id: string; key: string; entry: PendingEntry; next: PendingEntry; echo?: true };
      const hits: Hit[] = [];
      const taken = new Set<string>();
      for (const u of updates) {
        // A refused write's rollback carries whole rows as the window that
        // made it fell back to them: like a snapshot, none of their values is
        // the server's word on this window's locks.
        const whole = snapshot || rolledBack(u);
        // A cell the host shows under a lock of its own or a mirror holds a
        // write the server has not confirmed. Nothing this window takes as
        // the server's word may come from it: its lock here is held whatever
        // its state (behind, landed), and comes back after the apply exactly
        // as it was, with no record of that value (F35).
        // A relayed row showing this window's own value (held here or not) is
        // the host's echo of this window's write: what the lock recorded
        // before predates it (as on an own echo), so that record goes rather
        // than coming back, and nothing from the relay is recorded.
        for (const [id, fields] of Object.entries(u.held ?? {})) {
          const row = u.upserts?.find((r) => r?._id != null && String(r._id) === id);
          for (const field of fields) {
            const key = `${u.key}:${id}:${field}`;
            const entry = lockOf(state, u.key, id, key);
            if (entry?.type !== "field" || taken.has(key)) continue;
            taken.add(key);
            const { landed: _l, landedAt: _la, ...rest } = entry;
            const echo = row !== undefined && sameShape(row[field], entry.value);
            hits.push({ store: u.key, id, key, entry, next: { ...rest, behind: true }, ...(echo ? { echo: true as const } : {}) });
          }
        }
        for (const row of u.upserts ?? []) {
          const id = row?._id == null ? undefined : String(row._id);
          const named = id === undefined ? undefined : whole ? [] : u.wrote?.[id];
          if (!named) continue;
          for (const field of Object.keys(row)) {
            if (field === "_id" || named.includes(field)) continue;
            const key = `${u.key}:${id}:${field}`;
            if (taken.has(key)) continue;
            const entry = lockOf(state, u.key, id!, key);
            // Held behind an older send or not, it comes back as it was; a
            // row showing this window's own value is its echo, as above.
            if (entry?.type === "field" && !entry.landed) {
              taken.add(key);
              const echo = sameShape(row[field], entry.value);
              hits.push({ store: u.key, id: id!, key, entry, next: { ...entry, behind: true }, ...(echo ? { echo: true as const } : {}) });
            }
          }
        }
      }
      if (hits.length === 0) return;
      // Each hit restores the lock as it stood before the first pending hold.
      for (const h of hits) {
        const lock = h.entry.lock;
        if (lock === undefined) continue;
        const prior = heldBefore.get(lock);
        if (prior) {
          prior.holds++;
          h.entry = prior.entry;
        } else heldBefore.set(lock, { entry: h.entry, holds: 1 });
      }
      writeLocks(hits);
      queueMicrotask(() => {
        const now = get();
        const back: Array<{ store: string; id: string; key: string; entry: PendingEntry; next: PendingEntry }> = [];
        for (const h of hits) {
          const lock = h.entry.lock;
          const prior = lock === undefined ? undefined : heldBefore.get(lock);
          if (prior && --prior.holds === 0) heldBefore.delete(lock!);
          const entry = lockOf(now, h.store, h.id, h.key);
          if (!entry || entry.lock !== h.entry.lock) continue;
          const { behind: _b, seen: _s, landed: _l, landedAt: _la, ...rest } = entry;
          // Behind as it would be now without the hold; landed if it was, or
          // if its acknowledgement came meanwhile.
          const behind = h.entry.behind ? entry.behind : behindLocks.has(entry.lock ?? "") ? true : undefined;
          const landed = entry.landed ?? h.entry.landed;
          const landedAt = entry.landed !== undefined ? entry.landedAt : h.entry.landedAt;
          back.push({
            store: h.store, id: h.id, key: h.key, entry,
            next: {
              ...rest,
              ...(behind ? { behind } : {}),
              ...(h.entry.seen && !h.echo ? { seen: h.entry.seen } : {}),
              ...(landed !== undefined ? { landed } : {}),
              ...(landedAt !== undefined ? { landedAt } : {}),
            },
          });
        }
        writeLocks(back);
      });
    };
    // Mirrored locks (host): a follower's edited fields, held here under a
    // lock with the follower's lock id until the server echoes the value or
    // the follower's acknowledgement lands it. Their place in the stream (the
    // write's stamp) orders them against this window's own locks.
    const mirrorTs = new Map<string, number>();
    const ackedMirrorTs = new Map<string, number>();
    const bounded = (m: Map<string, number>, k: string, v: number) => {
      m.delete(k);
      m.set(k, v);
      for (const old of m.keys()) { if (m.size <= 4096) break; m.delete(old); }
    };
    // Where a held lock sits in the stream: a mirror at its write's stamp,
    // this page's own lock at its send's stamp, else its planting time.
    const lockOrder = (entry: PendingEntry): number => {
      if (entry.lock !== undefined) {
        const m = mirrorTs.get(entry.lock);
        if (m !== undefined) return m;
        for (const r of knownRows.values()) if (r.mine && r.locks?.some((l) => l.lock === entry.lock)) return r.ts;
      }
      return entry.ts ?? -Infinity;
    };
    const applyReplicatedFields = (u: ReplicatedWrite) => {
      // A rollback names refused cells of rows the follower does not hold in
      // `release` alone: the mirror on each still goes.
      const fields: Record<string, Record<string, unknown>> = { ...u.fields };
      for (const [id, cells] of Object.entries(u.release ?? {})) {
        for (const field of Object.keys(cells ?? {})) if (!fields[id] || !Object.prototype.hasOwnProperty.call(fields[id], field)) (fields[id] = { ...fields[id] })[field] = RELEASE_ONLY;
      }
      if (Object.keys(fields).length === 0) return;
      const ts = u.ts ?? Date.now();
      runAction("_applyReplicatedFields", { act: false, asyncAct: false, receipt: false, syn: true }, (draft: any) => {
        const rows = draft[u.key];
        if (!rows || typeof rows !== "object") return;
        const large = isSharded(rows);
        for (const [id, written] of Object.entries(fields)) {
          const row = rowOf(rows, id);
          for (const [field, value] of Object.entries(written ?? {})) {
            const k = `${u.key}:${id}:${field}`;
            const held = lockOf(draft, u.key, id, k);
            const put = (entry: PendingEntry | undefined) => {
              if (large) setLock(draft, u.key, id, k, entry);
              else if (entry) (draft.pending ??= {})[k] = entry;
              else if (draft.pending) delete draft.pending[k];
            };
            const present = !!row && typeof row === "object";
            // The row is gone here (a refused create rolled it back first), or
            // the follower named the cell only to release it: the mirror held
            // for the refused value goes, and nothing else lands.
            if ((!present && u.release) || value === RELEASE_ONLY) {
              const release = u.release?.[id];
              if (release && Object.prototype.hasOwnProperty.call(release, field) && held?.type === "field" && held.mirror && sameValue(held.value, release[field])) put(undefined);
              continue;
            }
            // The follower's write was refused and rolled back there: the
            // server never took that value, so release the mirror on it and
            // take the rolled-back value unlocked. A field holding anything
            // else has moved on since.
            const release = u.release?.[id];
            if (release && Object.prototype.hasOwnProperty.call(release, field)) {
              const refused = release[field];
              const mirrored = held?.type === "field" && sameValue(held.value, refused);
              if (!mirrored && (held?.type === "field" || !sameValue(row[field], refused))) continue;
              if (mirrored) put(undefined);
              if (value === undefined) delete row[field];
              else row[field] = value;
              continue;
            }
            // A cell the follower wrote with no lock (a same-value edit): the
            // value lands unless a lock here holds the cell, and no mirror is
            // held, so none is persisted or left to retire (RC23, F23 seed 63).
            if (u.unlocked?.[id]?.includes(field)) {
              if (present && held?.type !== "field" && (!acceptReplicatedField || acceptReplicatedField({ key: u.key, id, field, value, ts, row, held }))) {
                if (value === undefined) delete row[field];
                else row[field] = value;
              }
              continue;
            }
            // A follower on an older build names no lock ids: its mirror takes
            // none, so the app's acknowledgement of the follower's write (which
            // names the follower's own ids, or none) still finds it by value.
            const lock = u.locks ? (u.locks[id]?.[field] ?? newLockId()) : undefined;
            const locked = held?.type === "field";
            // A write older in the stream than the lock this window holds on
            // the cell is stale (a mut that waited in the channel).
            // A tie is two windows' writes made without seeing each other: the
            // one that reached the host later was sent later, and is newer (F37b).
            if (locked && ((lock !== undefined && held!.lock === lock) || lockOrder(held!) > ts)) continue;
            // The same write, or an older one, already landed here.
            if (!locked && (ackedMirrorTs.get(k) ?? -Infinity) >= ts) continue;
            // Without the row here (a stale answer dropped a row the
            // follower created, the server not yet holding it), the write is
            // still the follower's, unanswered: its mirror is kept, and lays
            // the value over the row when the server's answer brings the row
            // back (F25's rule; dropping it lost the write, F26).
            const base = baseFor(held, present && field in row, present ? row[field] : undefined);
            if (present) {
              if (acceptReplicatedField && !acceptReplicatedField({ key: u.key, id, field, value, ts, row, held })) continue;
              if (value === undefined) delete row[field];
              else row[field] = value;
            }
            // A field the follower's action holds no lock on: no acknowledgement
            // will retire a mirror of it, so none is planted, and a lock held on
            // the cell goes (it kept a chat read mark stale over every later push).
            if (replicatedFieldLocks && !replicatedFieldLocks(u.key, field)) {
              if (present && locked) put(undefined);
              continue;
            }
            // A lock already holding this value keeps what the app recorded
            // on it (an acknowledgement position, say); the mirror takes over
            // its place in the stream and its id.
            let kept: Partial<PendingEntry> | undefined;
            if (locked && sameValue(held!.value, value)) {
              const { landed: _l, landedAt: _a, behind: _b, ...rest } = held!;
              kept = rest;
            }
            const { lock: _keptLock, ...keptRest } = kept ?? {};
            const { base: _keptBase, ...keptFields } = keptRest as Partial<PendingEntry>;
            // Never an entry that held a lock id turned into one without: a
            // mirror that names none keeps the held lock's id, so its ack or
            // refusal still retires it (RC23, seed 6 8.done).
            const mirrorLock = lock ?? (locked ? held!.lock : undefined);
            put({ ...keptFields, type: "field", value, ts, ...(mirrorLock !== undefined ? { lock: mirrorLock } : {}), ...(kept?.base !== undefined ? { base: kept.base } : base !== undefined ? { base } : {}), mirror: true, ...(u.owner !== undefined ? { origin: u.owner } : {}) });
            if (mirrorLock !== undefined) bounded(mirrorTs, mirrorLock, ts);
          }
        }
      }, []);
    };
    // A follower's write was acknowledged: the mirrors held for it land, at
    // the version the acknowledgement named.
    const notePeerAck = (acks: ReadonlyArray<{ key: string; id: string; field: string; lock: string; at?: number | string }>) => {
      const state = get();
      const hits: Array<{ store: string; id: string; key: string; entry: PendingEntry; at?: number | string }> = [];
      for (const a of acks) {
        const k = `${a.key}:${a.id}:${a.field}`;
        const ts = mirrorTs.get(a.lock);
        if (ts !== undefined) bounded(ackedMirrorTs, k, Math.max(ts, ackedMirrorTs.get(k) ?? -Infinity));
        ackedLocks.delete(a.lock);
        ackedLocks.set(a.lock, { store: a.key, id: a.id, key: k, ...(a.at !== undefined ? { at: a.at } : {}) });
        const entry = lockOf(state, a.key, a.id, k);
        if (entry?.type === "field" && entry.lock === a.lock && !entry.landed) hits.push({ store: a.key, id: a.id, key: k, entry, ...(a.at !== undefined ? { at: a.at } : {}) });
      }
      if (landOnAck) writeLanded(hits);
    };
    // A follower settled locks of its writes with no acknowledgement: the
    // mirrors held for them go. The cell takes the newest server value the
    // mirror hid, unless a newer write of this window's own holds it (a
    // forced same-value cell, say), whose own send decides it.
    const notePeerSettled = (settled: ReadonlyArray<{ key: string; id: string; field: string; lock: string }>) => {
      const state = get();
      const hits: Array<{ store: string; id: string; key: string; entry: PendingEntry }> = [];
      const unguess: Array<{ store: string; id: string; key: string; entry: PendingEntry }> = [];
      for (const s of settled) {
        const k = `${s.key}:${s.id}:${s.field}`;
        const entry = lockOf(state, s.key, s.id, k);
        if (entry?.type !== "field" || !entry.mirror || entry.lock !== s.lock) continue;
        hits.push({ store: s.key, id: s.id, key: k, entry });
        const table = groupCtx.tableMap[s.key]?.table;
        const at = mirrorTs.get(s.lock) ?? entry.ts ?? -Infinity;
        const ownLater = !!table && (cellWriters.get(`${table}\u0000${s.id}\u0000${s.field}`) ?? []).some((w) => !w.peer && w.ts > at);
        if (entry.seen?.length && !ownLater) unguess.push({ store: s.key, id: s.id, key: k, entry: { ...entry, seen: entry.seen } });
      }
      if (hits.length === 0) return;
      if (unguess.length > 0) unguessCells(unguess);
      writeLocks(hits.map((h) => ({ ...h, next: undefined })));
    };
    // A follower that is gone (it said goodbye, or its owner lock is no longer held) can never send a write
    // that no outbox row on disk carries: the mirrors held for such writes go, and the cell takes the server's
    // value (the newest the mirror saw, else the one it was planted over), which every replica then takes from
    // this host. Left, the mirror showed the departed window's write to every window as the server's value,
    // and a new window or a reload took it at the server's version, where no later push replaced it (soak
    // 100584). A write an outbox row still carries keeps its mirror until a window adopts the row and sends it.
    const departedOwners = new Set<string>();
    const sweepDepartedMirrors = (live: ReadonlySet<string> | null, rows: readonly OutboxEntry[]) => {
      // A window is gone when its owner lock is no longer held. A goodbye alone counts only where no lock manager
      // can say: a follower whose replication restarts (a host swap, an account switch) says goodbye but lives on.
      const gone = (o: string) => o !== outboxOwner && (live !== null ? !live.has(o) : departedOwners.has(o));
      const state = get();
      let carried: Set<string> | null = null;
      const carriedCells = () => {
        const out = new Set<string>();
        for (const e of rows) {
          if (e.acked || retiredOutboxIds.has(e.id) || ackedOutboxIds.has(e.id)) continue;
          for (const c of cellsOf(e.patches)) out.add(c);
          for (const l of e.locks ?? []) out.add(`lock\u0000${l.key}`);
        }
        return out;
      };
      const hits: Array<{ store: string; id: string; key: string; entry: PendingEntry }> = [];
      for (const store of watchedCollections) {
        const table = groupCtx.tableMap[store]?.table;
        if (!table) continue;
        forEachLock(state, store, (k, entry) => {
          if (entry?.type !== "field" || !entry.mirror || entry.origin === undefined || !gone(entry.origin)) return;
          const first = k.indexOf(":"), last = k.lastIndexOf(":");
          if (first < 0 || last <= first) return;
          const id = k.slice(first + 1, last), field = k.slice(last + 1);
          carried ??= carriedCells();
          if (carried.has(`${table}\u0000${id}\u0000${field}`) || carried.has(`lock\u0000${k}`)) return;
          hits.push({ store, id, key: k, entry });
        });
      }
      if (hits.length === 0) return;
      engineStats.departedMirrors += hits.length;
      unguessCells(hits);
      writeLocks(hits.map((h) => ({ ...h, next: undefined })));
    };
    const notePeerGone = (owner: string) => {
      if (owner === outboxOwner) return;
      departedOwners.add(owner);
      for (const old of departedOwners) { if (departedOwners.size <= 1024) break; departedOwners.delete(old); }
      // The goodbye says to look; the owner lock says whether the window is gone.
      const load = outboxLoadFn;
      void Promise.resolve(liveOutboxOwners(lockManager)).then(async (live) => {
        if (live !== null && live.has(owner)) return;
        sweepDepartedMirrors(live, load ? withMemoryRows(await load()) : []);
      }).catch(() => {});
    };
    const notePeerWrite = (updates: ReadonlyArray<ReplicatedWrite>, allPlaced: boolean) => {
      // Lamport: this window's next stamps sort after the peer's write.
      for (const u of updates) if (typeof u.ts === "number" && u.ts > lastOutboxTs) lastOutboxTs = u.ts;
      for (const u of updates) if (typeof u.ts === "number") {
        peerStamps.add(u.ts);
        for (const old of peerStamps) { if (peerStamps.size <= 1024) break; peerStamps.delete(old); }
      }
      holdUnwrittenLocks(updates);
      const written = updates.flatMap(updateCells);
      if (written.length === 0) return;
      const cells = new Set(written.map((w) => w.cell));
      const valueOf = new Map(written.map((w) => [w.cell, w.value]));
      // The cells the peer's write names (edited fields, `wrote`): a row sent
      // whole names none, and carries every other field as its window showed it.
      const namedCells = new Set<string>();
      // Cells the peer wrote with no lock (same-value edits).
      const unlockedCells = new Set<string>();
      for (const u of updates) {
        const table = groupCtx.tableMap[u.key]?.table;
        if (!table) continue;
        for (const [id, f] of Object.entries(u.fields ?? {})) for (const field of Object.keys(f ?? {})) namedCells.add(`${table}\u0000${id}\u0000${field}`);
        for (const [id, fields] of Object.entries(u.wrote ?? {})) for (const field of fields) namedCells.add(`${table}\u0000${id}\u0000${field}`);
        for (const [id, fields] of Object.entries(u.unlocked ?? {})) for (const field of fields) unlockedCells.add(`${table}\u0000${id}\u0000${field}`);
        // The cells it names, pending until a push shows their value.
        if (!watchedCollections.has(u.key) || rolledBack(u)) continue;
        const rowsById = new Map((u.upserts ?? []).filter((r: any) => r?._id != null).map((r: any) => [String(r._id), r]));
        const mark = (id: string, field: string, value: unknown) => {
          const k = `${u.key}\u0000${id}`;
          let cells = peerPending.get(k);
          if (!cells) { peerPending.set(k, (cells = new Map())); for (const old of peerPending.keys()) { if (peerPending.size <= 4096) break; peerPending.delete(old); } }
          cells.set(field, value);
        };
        for (const [id, f] of Object.entries(u.fields ?? {})) for (const [field, value] of Object.entries(f ?? {})) mark(id, field, value);
        for (const [id, fields] of Object.entries(u.wrote ?? {})) for (const field of fields) mark(id, field, (rowsById.get(id) as any)?.[field]);
      }
      // The peer write's stamp, when it carries one: its place in the order
      // every window shares (stamps follow the stream: a write made after
      // seeing another is stamped after it). Without one, the echo order.
      const peerTs = updates.find((u) => typeof u.ts === "number")?.ts;
      // This window's acknowledged writes wait for the app's cursor under
      // their locks (PendingEntry.ack), with their sends gone from the index.
      // A peer's write of the cell stamped after one landed after it: it is
      // the cell's newest write, so the lock gives way and its value shows
      // here, as it does in the peer's window. Its refusal comes back as a
      // rollback (F37).
      if (typeof peerTs === "number") {
        const state = get();
        const superseded: Array<{ store: string; id: string; key: string; entry: PendingEntry; next: undefined }> = [];
        for (const u of updates) {
          if (rolledBack(u)) continue;
          const fieldsOf = (id: string, row?: Record<string, unknown>) => [...(u.wrote?.[id] ?? (row ? Object.keys(row) : [])), ...Object.keys(u.fields?.[id] ?? {})];
          const rows = new Map<string, Record<string, unknown> | undefined>();
          for (const row of u.upserts ?? []) if (row?._id != null) rows.set(String(row._id), row);
          for (const id of Object.keys(u.fields ?? {})) if (!rows.has(id)) rows.set(id, undefined);
          for (const [id, row] of rows) {
            for (const field of fieldsOf(id, row)) {
              if (field === "_id") continue;
              const key = `${u.key}:${id}:${field}`;
              const entry = lockOf(state, u.key, id, key);
              // A tie is a write made without seeing this one, placed after it
              // in the host's stream: it is the newer (F37b).
              if (entry?.type !== "field" || entry.mirror || !appRetires(entry) || !((entry.ts ?? Infinity) <= peerTs)) continue;
              // The same value is nothing newer to show: the lock keeps its
              // acknowledgement (a host's mirror of it keeps it too).
              const peerValue = u.fields?.[id]?.[field] ?? (row && Object.prototype.hasOwnProperty.call(row, field) ? row[field] : undefined);
              if (sameValue(peerValue, entry.value)) continue;
              superseded.push({ store: u.key, id, key, entry, next: undefined });
            }
          }
        }
        writeLocks(superseded);
      }
      const older: Array<readonly [string, KnownRow, ReadonlySet<string>]> = [];
      let newestOlderLocal = -Infinity;
      for (const [id, r] of knownRows) {
        if (retiredOutboxIds.has(id) || !shares(r.cells, cells)) continue;
        const hit = new Set<string>();
        // A relay shows the peer's whole array, not whether it wrote the whole
        // field or one element of it. Only a write known to replace the whole
        // array supersedes another write of it, so no write of an array is
        // judged older here (note/tag 198, 75).
        for (const c of r.cells) {
          if (Array.isArray(valueOf.get(c))) continue;
          // A field the peer wrote. Its removal of the row is no write of the
          // row's fields: it says nothing of whether this window's writes of
          // them landed, and can itself be refused, so it neither settles
          // their locks nor trims them from parked rows (F29b).
          if (!cells.has(c)) continue;
          if (peerTs !== undefined) {
            if (!(r.ts < peerTs)) continue;
          } else {
            if (r.mine && !allPlaced && !sequencedCells.get(id)?.has(c)) continue;
            // A live window's row is placed by that window's own echo, not ours.
            if (!r.mine && r.local && !allPlaced) continue;
          }
          // A row carrying this very write is not older than it. Nor is a
          // write of this window's whose value a peer's row only carries along
          // (a row sent whole, its fields not named: a window on an older
          // build), as on a peer that saw it (mixed versions, G2).
          // An unlocked (same-value) write restating this row's value never
          // supersedes it: the row's lock is its only protection (254).
          if ((!r.mine || !namedCells.has(c) || unlockedCells.has(c)) && valueOf.has(c) && sameValue(cellValue(r, c).value, valueOf.get(c))) continue;
          hit.add(c);
        }
        if (hit.size === 0) continue;
        older.push([id, r, hit]);
        if (r.local && r.ts > newestOlderLocal) newestOlderLocal = r.ts;
      }
      // Its place: after every write of this page (on the host, which is the
      // stream), or just after the sends of this page it supersedes.
      // On a follower, per cell: after every write of the cell this window
      // made that the stream has placed, settled ones included (their writers
      // stay indexed), and before its unplaced sends.
      const unplaced = (w: CellWriter, cell: string) =>
        w.id !== undefined && !!knownRows.get(w.id)?.mine && !sequencedCells.get(w.id)?.has(cell);
      const atOf = (cell: string) => {
        if (peerTs !== undefined) return peerTs;
        if (allPlaced) return lastOutboxTs + 0.5;
        let newest = newestOlderLocal;
        for (const w of cellWriters.get(cell) ?? []) if (w.local && !unplaced(w, cell) && w.ts > newest) newest = w.ts;
        return newest + 0.5;
      };
      const placeOf = new Map<string, number>();
      for (const w of written) {
        if (w.value === undefined && !w.cell.includes("\u0000", w.cell.indexOf("\u0000") + 1)) continue;
        const at = atOf(w.cell);
        placeOf.set(w.cell, at);
        const list = peerPlaces.get(w.cell) ?? [];
        peerPlaces.delete(w.cell);
        peerPlaces.set(w.cell, [...list.slice(-7), { value: w.value, at }]);
      }
      for (const c of peerPlaces.keys()) {
        if (peerPlaces.size <= 4096) break;
        peerPlaces.delete(c);
      }
      // A writer of every field cell it wrote: later than every send it
      // supersedes and every row earlier pages left (including ones this
      // window has not read yet), earlier than this page's unplaced sends.
      // A cell the peer wrote with no lock (a forced or no-op same-value edit)
      // owns the cell only in rows of another value: a row restating its value
      // keeps the cell and goes out (254's rule at send; RC30b 366), and an
      // older row of another value is taken off the wire (RC32 100760).
      for (const [cell, at] of placeOf) if (cell !== rowCellOf(cell)) noteWriter(at, new Set([cell]), undefined, true, undefined, undefined, Array.isArray(valueOf.get(cell)), unlockedCells.has(cell) ? JSON.stringify(valueOf.get(cell) ?? null) : undefined);
      // A lock an earlier page planted on a cell the peer wrote is older than
      // the peer's write, whether or not this window has read that page's row
      // yet: it yields, so the peer's value shows.
      landEarlierLocks(updates);
      if (older.length === 0) return;
      const state = get();
      const landed: Array<{ store: string; id: string; key: string; entry: PendingEntry }> = [];
      for (const [, r, hit] of older) {
        for (const lock of r.locks ?? []) {
          if (lock.membership || lock.recordId === "") continue;
          const table = groupCtx.tableMap[lock.storeKey]?.table;
          if (!table || !hit.has(`${table}\u0000${lock.recordId}\u0000${lock.field}`)) continue;
          const entry = lockOf(state, lock.storeKey, lock.recordId, lock.key);
          if (entry && !entry.landed && entry.lock !== undefined && entry.lock === lock.lock) landed.push({ store: lock.storeKey, id: lock.recordId, key: lock.key, entry });
        }
      }
      settleGuessed(landed);
      // A live send still waiting to go out (for the first read, or behind older rows) is trimmed on disk too: its
      // send trims itself (laterOwned), but if its page closes first the window that adopts the row knows nothing of
      // this peer write (RC45 soak mid-boot 98 2f.n).
      void trimRowsOnDisk(older.filter(([id]) => !inFlightOutboxIds.has(id) || parkedOutboxIds.has(id) || !!liveSends.get(id)?.waiting));
    };

    const receiptWaiterFor = (entryId: string): ReceiptWaiter => {
      const existing = receiptWaiters.get(entryId);
      if (existing) return existing;
      let resolve!: (value: unknown) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<unknown>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      const waiter = { promise, resolve, reject };
      receiptWaiters.set(entryId, waiter);
      return waiter;
    };

    const resolveReceiptWaiter = (entryId: string, value: unknown) => {
      const waiter = receiptWaiters.get(entryId);
      if (!waiter) return;
      receiptWaiters.delete(entryId);
      waiter.resolve(value);
    };

    // A plain action the server refused for good: undo its field locks (and
    // the row values they painted) unless a later write owns the field now.
    // Every lock a refused send planted, so a later refusal of a newer write
    // to the same cell does not bring one back (releaseActionFieldLocks).
    // Two writes of one cell can share a millisecond, so a slot holds a list.
    // Bounded: only the newest few matter, since a refusal follows its send.
    const refusedLocks = new Map<string, ActionFieldLock[]>();
    const refusedLockId = (key: string, ts: number | undefined) => `${key}\u0000${ts ?? 0}`;
    const refusedLockFor = (key: string, entry: PendingEntry): ActionFieldLock | undefined =>
      refusedLocks.get(refusedLockId(key, entry.ts))?.find((lock) => sameLock(entry, lock));
    // Locks whose writes never reached the server: a refused send's, and an
    // overtaken send's whose failure was dropped because a later send writes
    // it back. A rollback steps back past them (refusedLockFor), so when the
    // later send is refused too, the cell lands on what the server holds.
    // An overtaken send dropped on failure stays in the undo history as sent
    // (its overtaker writes the cell back). When a rollback later steps back
    // past one of its locks, its write is visibly gone: its dispatch is then
    // refused for the history too, so the entry it moved goes back with it.
    const droppedSendOf = new WeakMap<ActionFieldLock, string>();
    const noteNeverLanded = (locks: ActionFieldLock[], droppedOutboxId?: string) => {
      for (const lock of locks) {
        if (droppedOutboxId) droppedSendOf.set(lock, droppedOutboxId);
        const id = refusedLockId(lock.key, lock.ts);
        refusedLocks.set(id, [...(refusedLocks.get(id) ?? []), lock]);
      }
      for (const id of refusedLocks.keys()) {
        if (refusedLocks.size <= 256) break;
        refusedLocks.delete(id);
      }
    };

    // `droppedOutboxId`: an overtaken send dropped on failure, whose history
    // moves only if a rollback later steps back past it (droppedSendOf).
    // Locks this page planted (by lock id): their writes are this page's to
    // settle, so a reload's sweep (landOrphanedLocks) never judges them.
    const pageLocks = new Set<string>();
    // Page locks a trim took off their row because a newer write of this page owns the cell (settleDroppedLocks):
    // no send carries them any more, so a refused newer write's rollback steps past them to what came before,
    // instead of putting back a value that was never sent (RC40 soak 105048). Bounded, like refusedOutboxIds.
    const trimmedPageLocks = new Set<string>();
    // The same trims by cell (lock and key): a lock id names a whole action, and the send the server acknowledged
    // did not carry a trimmed cell, so that cell's write did not land with the ack (RC41 105048).
    const trimmedCells = new Set<string>();
    // A lock this page planted: its own action's, or a mirror it holds for a
    // live follower's write (mirrorTs). Either has its own retirement here;
    // only a lock an earlier page left is this page's to settle by guess.
    const plantedHere = (lock: string) => pageLocks.has(lock) || mirrorTs.has(lock);
    // Mark locks landed (PendingEntry.landed): each hit's entry is replaced,
    // in whichever home holds it, and the change persists like any lock write.
    const writeLanded = (hits: ReadonlyArray<{ store: string; id: string; key: string; entry: PendingEntry; at?: number | string }>) =>
      writeLocks(hits.map((h) => ({ ...h, next: { ...h.entry, landed: true as const, ...(h.at !== undefined ? { landedAt: h.at } : {}) } })));
    // Locks the engine believes are settled without having seen their write
    // accepted (an earlier page's orphan, a write a peer's newer write
    // overtook). By default they land and yield to the server's next word. An
    // app that retires locks itself (landLocksOnAck: false) never retires a
    // landed lock, so a wrong guess there would be permanent (a refused write
    // pinned for good, F23): they are released instead, and the server's next
    // push shows what it holds.
    // A lock carrying an acknowledgement the app recorded (PendingEntry.ack)
    // is the app's to retire: no guess settles it (F34).
    const appRetires = (entry: PendingEntry) => Array.isArray(entry.ack) ? entry.ack.length > 0 : entry.ack != null;
    // Field locks of a row that no longer writes their cells (a trim gave them
    // to a later write, on disk or in a send): no send carries them, so nothing
    // would retire them. Still the cell's current lock, each settles as guessed,
    // or the window shows the older value for good over the server's (soak
    // 823). A newer lock on the cell already displaced the rest.
    const settleDroppedLocks = (locks: readonly ActionFieldLock[]) => {
      for (const l of locks) {
        if (l.membership || l.lock === undefined) continue;
        const cell = `${l.lock}\u0000${l.key}`;
        trimmedCells.delete(cell);
        trimmedCells.add(cell);
        if (!pageLocks.has(l.lock)) continue;
        trimmedPageLocks.delete(l.lock);
        trimmedPageLocks.add(l.lock);
      }
      for (const old of trimmedPageLocks) { if (trimmedPageLocks.size <= 4096) break; trimmedPageLocks.delete(old); }
      for (const old of trimmedCells) { if (trimmedCells.size <= 4096) break; trimmedCells.delete(old); }
      const state = get();
      const held: Array<{ store: string; id: string; key: string; entry: PendingEntry }> = [];
      const seen = new Set<string>();
      for (const l of locks) {
        if (l.membership || l.recordId === "" || l.lock === undefined || seen.has(`${l.key}\u0000${l.lock}`)) continue;
        seen.add(`${l.key}\u0000${l.lock}`);
        const entry = lockOf(state, l.storeKey, l.recordId, l.key);
        if (entry?.type === "field" && entry.lock === l.lock) held.push({ store: l.storeKey, id: l.recordId, key: l.key, entry });
      }
      if (held.length > 0) settleGuessed(held);
    };
    const settleGuessed = (all: ReadonlyArray<{ store: string; id: string; key: string; entry: PendingEntry }>) => {
      const hits = all.filter((h) => !appRetires(h.entry));
      // A follower's lock settled here with no acknowledgement (a newer write
      // took the cell) is still mirrored on the host, where nothing else
      // releases it: the server never echoes a value it was not sent, so the
      // mirror would shield the cell from the server's value for good (soak
      // RC30b mid promote-km 366). The host is told, and releases it.
      if (actionTeeFn && !landOnAck) {
        const settled = hits.filter((h) => h.entry.type === "field" && !h.entry.mirror && h.entry.lock !== undefined && h.id !== "")
          .map((h) => ({ key: h.store, id: h.id, field: h.key.slice(h.key.lastIndexOf(":") + 1), lock: h.entry.lock! }));
        if (settled.length > 0) {
          try {
            actionTeeFn("_settle", [], get(), { settled });
          } catch (error) {
            console.error("[local-first] failed to forward settled locks", error);
          }
        }
      }
      return landOnAck ? writeLanded(hits) : writeLocks(hits.map((h) => ({ ...h, next: undefined })));
    };
    // Replace lock entries in whichever home holds them; the change persists
    // like any lock write.
    // Replace lock entries in whichever home holds them (next undefined
    // deletes); the change persists like any lock write.
    const writeLocks = (hits: ReadonlyArray<{ store: string; id: string; key: string; entry: PendingEntry | undefined; next: PendingEntry | undefined }>) => {
      if (hits.length === 0) return;
      const state = get();
      let pending = state.pending as Record<string, PendingEntry> | undefined;
      const editors = new Map<string, ReturnType<typeof shardedEditor<PendingEntry>>>();
      for (const { store, id, key, entry, next: landed } of hits) {
        const c = state[SHARD_PENDING_KEY]?.[store] as Sharded<PendingEntry> | undefined;
        const [sh, b] = shardPos(id);
        // A lock new to a large store goes to its shard home, as plantShardLocks puts one.
        const insert = entry === undefined && landed !== undefined && isSharded(state[store]);
        if ((c && Object.prototype.hasOwnProperty.call(c[sh]?.[b] ?? {}, key)) || insert) {
          let ed = editors.get(store);
          if (!ed) editors.set(store, (ed = shardedEditor<PendingEntry>(c ?? emptySharded())));
          if (landed === undefined) ed.delete(key, id);
          else ed.set(key, landed, id);
        } else if (pending && pending[key] === entry) {
          if (pending === state.pending) pending = { ...pending };
          if (landed === undefined) delete pending[key];
          else pending[key] = landed;
        }
      }
      const next: Record<string, any> = {};
      const patches: Patch[] = [];
      if (pending !== state.pending) {
        next.pending = pending;
        patches.push({ op: "replace", path: ["pending"], value: pending });
      }
      if (editors.size > 0) {
        const sp = { ...(state[SHARD_PENDING_KEY] ?? {}) };
        for (const [store, ed] of editors) {
          sp[store] = ed.done();
          patches.push({ op: "replace", path: [SHARD_PENDING_KEY, store], value: sp[store] });
        }
        next[SHARD_PENDING_KEY] = sp;
      }
      if (patches.length === 0) return;
      set({ ...state, ...next }, true);
      if (idbWriteFn) {
        void Promise.resolve(idbWriteFn(patches, get())).catch((error) => {
          console.error("[local-first] failed to persist landed locks", error);
        });
      }
    };
    // A lock planted while an older send of its cell is unsettled is behind
    // it (PendingEntry.behind): the server may still hold the value from
    // before that send, and it can equal this lock's value. Cleared once no
    // older send of the cell is unsettled. Keyed by lock id: a lock displaced
    // by a newer one can come back when that one is refused.
    const behindLocks = new Map<string, { key: string; ts: number; cell: string; sendId: string; store: string; id: string }>();
    // A send that creates the row does not count: a push that carries the
    // row already reflects the create.
    const createsRow = (r: KnownRow | undefined, cell: string) => {
      const row = rowCellOf(cell);
      return !!r?.locks?.some((l) => l.membership === "include" && `${groupCtx.tableMap[l.storeKey]?.table}\u0000${l.recordId}` === row);
    };
    // An older row this window can still settle holds the lock behind it: one
    // whose write of the cell an answer to its lock, or its own send, will
    // still settle. Its forced (same-value) cells never qualify: a newer write
    // of the cell drops them at send (patchesNowFor) and they carry no lock,
    // so no answer and no send ever settles them, and a lock held behind one
    // stays behind for as long as the row stays on disk (soak mid-doc 103814:
    // a dead page's forced 12.n held every later write of the cell; RC24 the
    // same with forced rows never sent). heldOverlapping already leaves them
    // out of the send's hold.
    const olderUnsettled = (sendId: string, ts: number, cell: string) => {
      for (const [id, r] of knownRows) if (id !== sendId && realCellsOf(id, r.cells).has(cell) && !createsRow(r, cell) && isLater({ ts, local: true }, r)) return true;
      for (const [id, l] of liveSends) if (id !== sendId && realCellsOf(id, l.writes).has(cell) && !createsRow(knownRows.get(id), cell) && (knownRows.get(id)?.ts ?? -Infinity) <= ts) return true;
      return false;
    };
    // Sends whose write has not gone out (queued while dispatch was unwired,
    // or held behind an earlier send without being dispatched). Nothing the
    // server says can be the echo of a write it has not received, so their
    // locks are behind until the send goes out (F30).
    const unsentSends = new Set<string>();
    const markBehind = (sendId: string, ts: number, locks: readonly ActionFieldLock[]) => {
      const state = get();
      const unsent = unsentSends.has(sendId);
      const hits: Array<{ store: string; id: string; key: string; entry: PendingEntry; next: PendingEntry }> = [];
      for (const l of locks) {
        if (l.membership || l.recordId === "" || l.lock === undefined) continue;
        const table = groupCtx.tableMap[l.storeKey]?.table;
        if (!table) continue;
        const cell = `${table}\u0000${l.recordId}\u0000${l.field}`;
        if (!unsent && !olderUnsettled(sendId, ts, cell)) continue;
        const entry = lockOf(state, l.storeKey, l.recordId, l.key);
        if (!entry || entry.lock !== l.lock || (entry.behind && !(unsent && entry.landed))) continue;
        behindLocks.set(l.lock, { key: l.key, ts, cell, sendId, store: l.storeKey, id: l.recordId });
        // A write going out again (a re-parked copy) is open again: a landing
        // from its earlier delivery no longer lets a push retire it.
        const { landed: _l, landedAt: _a, ...open } = entry;
        hits.push({ store: l.storeKey, id: l.recordId, key: l.key, entry, next: { ...(unsent ? open : entry), behind: true } });
      }
      writeLocks(hits);
    };
    const releaseBehind = () => {
      if (behindLocks.size === 0) return;
      const state = get();
      const hits: Array<{ store: string; id: string; key: string; entry: PendingEntry; next: PendingEntry }> = [];
      for (const [lock, b] of behindLocks) {
        if (unsentSends.has(b.sendId) || olderUnsettled(b.sendId, b.ts, b.cell)) continue;
        // Kept while displaced: the lock is not in the state now, but a
        // refusal of the lock that displaced it brings it back.
        const entry = lockOf(state, b.store, b.id, b.key);
        if (!entry || entry.lock !== lock) {
          // It can come back only while a send holding a lock on its key is unsettled.
          if (![...knownRows.values()].some((r) => r.locks?.some((l) => l.key === b.key))) behindLocks.delete(lock);
          continue;
        }
        behindLocks.delete(lock);
        if (!entry.behind) continue;
        const { behind: _behind, ...rest } = entry;
        hits.push({ store: b.store, id: b.id, key: b.key, entry, next: rest });
      }
      writeLocks(hits);
    };
    // A send that had not gone out is going out now. Its locks may have been
    // put behind by an earlier page (loaded from disk with the flag): this
    // page takes them over, then releases what nothing older still holds.
    const sendingNow = (sendId: string, ts: number, locks: readonly ActionFieldLock[] | undefined) => {
      const state = get();
      for (const l of locks ?? []) {
        if (l.membership || l.recordId === "" || l.lock === undefined || behindLocks.has(l.lock)) continue;
        const table = groupCtx.tableMap[l.storeKey]?.table;
        const entry = table ? lockOf(state, l.storeKey, l.recordId, l.key) : undefined;
        if (!entry?.behind || entry.lock !== l.lock) continue;
        behindLocks.set(l.lock, { key: l.key, ts, cell: `${table}\u0000${l.recordId}\u0000${l.field}`, sendId, store: l.storeKey, id: l.recordId });
      }
      unsentSends.delete(sendId);
      releaseBehind();
    };
    // A send was acknowledged: the locks it planted that still stand landed,
    // at the row version the acknowledgement names (PlatformConfig.ackVersion).
    const ackVersion = platformConfig.ackVersion ?? ((response: unknown, table: string, id: string) => {
      const v = (response as any)?.versions?.[table]?.[id];
      return typeof v === "number" || typeof v === "string" ? v : undefined;
    });
    // Locks whose sends were acknowledged, with the version the ack named:
    // one displaced at the time lands if a refusal of the newer lock brings
    // it back (relandRestored). Bounded; only recent locks can come back.
    const ackedLocks = new Map<string, { store: string; id: string; key: string; at?: number | string }>();
    const relandRestored = () => {
      if (ackedLocks.size === 0) return;
      const state = get();
      const hits: Array<{ store: string; id: string; key: string; entry: PendingEntry; at?: number | string }> = [];
      for (const [lock, a] of ackedLocks) {
        const entry = lockOf(state, a.store, a.id, a.key);
        if (entry && entry.lock === lock && !entry.landed && entry.type !== "exclude") hits.push({ store: a.store, id: a.id, key: a.key, entry, ...(a.at !== undefined ? { at: a.at } : {}) });
      }
      if (landOnAck) writeLanded(hits);
    };
    const landLocks = (locks: readonly ActionFieldLock[] | undefined, response: unknown) => {
      if (!locks?.length) return;
      const state = get();
      const hits: Array<{ store: string; id: string; key: string; entry: PendingEntry; at?: number | string }> = [];
      for (const lock of locks) {
        if (lock.lock !== undefined && lock.membership !== "exclude") {
          const table = groupCtx.tableMap[lock.storeKey]?.table;
          const at = table && lock.recordId !== "" ? ackVersion(response, table, lock.recordId) : undefined;
          ackedLocks.delete(lock.lock);
          ackedLocks.set(lock.lock, { store: lock.storeKey, id: lock.recordId, key: lock.key, ...(at !== undefined ? { at } : {}) });
          for (const old of ackedLocks.keys()) { if (ackedLocks.size <= 4096) break; ackedLocks.delete(old); }
        }
        const entry = lockOf(state, lock.storeKey, lock.recordId, lock.key);
        // Only a lock the engine planted (it carries its id); one the app
        // wrote by hand is the app's to retire.
        if (entry && entry.type !== "exclude" && !entry.landed && entry.lock !== undefined && entry.lock === lock.lock) {
          const table = groupCtx.tableMap[lock.storeKey]?.table;
          const at = table && lock.recordId !== "" ? ackVersion(response, table, lock.recordId) : undefined;
          hits.push({ store: lock.storeKey, id: lock.recordId, key: lock.key, entry, ...(at !== undefined ? { at } : {}) });
        }
      }
      // An app that retires locks itself (landLocksOnAck false) records
      // acknowledgements on field cells only; a create's include lock would
      // otherwise wait for an echo that a row deleted elsewhere never sends
      // (note/tag 18). It lands: the server took the create, and the next
      // complete answer decides the row, as for any landed create.
      if (landOnAck) writeLanded(hits);
      else writeLanded(hits.filter((h) => h.entry.type === "include"));
      // A follower forwards the acknowledgement to its host, which lands the
      // locks it mirrored for this write (_notePeerAck).
      if (actionTeeFn) {
        const acked = locks
          .filter((l) => !l.membership && l.recordId !== "" && l.lock !== undefined)
          .map((l) => {
            const table = groupCtx.tableMap[l.storeKey]?.table;
            const at = table ? ackVersion(response, table, l.recordId) : undefined;
            return { key: l.storeKey, id: l.recordId, field: l.field, lock: l.lock!, ...(at !== undefined ? { at } : {}) };
          });
        if (acked.length > 0) {
          acked.sort((a, b) => ([a.key, a.id, a.field].join("\u0000") < [b.key, b.id, b.field].join("\u0000") ? -1 : 1));
          try {
            actionTeeFn("_ack", [], get(), { acked });
          } catch (error) {
            console.error("[local-first] replication ack tee failed", error);
          }
        }
      }
    };
    // After a reload: a lock an earlier page planted whose write no outbox
    // row carries any more was delivered (or given up) before that page
    // died, and the retirement its echo would have brought was lost with it.
    // Nothing can retire it now, so it has landed.
    // The field locks of rows another page parked and this window adopts, put
    // where a page's boot puts them from disk: a lock this store lacks is
    // planted, its value laid over the row (F31's overlay), so the cell is
    // protected until the adopted send settles and a later user write of it is
    // a real write. A fresh page already holds them (a no-op there); a window
    // promoted in place holds only its follower store's locks (F43). Cells a
    // later write owns, and acknowledged rows, plant nothing.
    // Adopted locks this window has held (planted here, or present when it
    // adopted their rows). One it no longer holds yielded or settled here (a
    // newer peer write superseded it): the disk row does not bring it back.
    const adoptedHeld = new Set<string>();
    const noteAdoptedHeld = (lock: string) => {
      adoptedHeld.delete(lock);
      adoptedHeld.add(lock);
      for (const old of adoptedHeld) { if (adoptedHeld.size <= 4096) break; adoptedHeld.delete(old); }
    };
    // A lock an earlier page left (a dead host's adopted write, or one
    // hydrated with this page from the shared cache) outlives its write when
    // its row is delivered by another page, or a newer write's trim takes the
    // cell, and the cell's lock, off that row on disk: the lock then holds the
    // dead page's value, and a host relays it as held over the newer write, so
    // a user's same-value edit of it records nothing and is lost (soak
    // 101914). The drain's sweep for such locks (landOrphanedLocks) runs on a
    // server push too, from the outbox as it is on disk then.
    let orphanCheck: Promise<void> | null = null;
    const checkOrphanedLocks = () => {
      const load = outboxLoadFn;
      if (orphanCheck || !load) return;
      const pend = (get().pending ?? {}) as Record<string, PendingEntry>;
      if (!Object.values(pend).some((e) => e && e.type === "field" && e.lock !== undefined && !e.landed && !plantedHere(e.lock))) return;
      orphanCheck = (async () => {
        try {
          const rows = withMemoryRows(await load());
          landOrphanedLocks(rows);
        } catch (error) {
          console.error("[local-first] failed to check orphaned locks", error);
        } finally {
          orphanCheck = null;
        }
      })();
    };
    const plantAdoptedLocks = (rows: readonly OutboxEntry[]) => {
      const state = get();
      const planted: Array<{ store: string; id: string; key: string; entry: undefined; next: PendingEntry }> = [];
      const seenKeys = new Set<string>();
      const slices: Record<string, any> = {};
      const patches: Patch[] = [];
      // Newest row first: a cell takes the newest adopted write's lock and
      // value, as the dead page's own lock map held it (a later write of the
      // cell displaced the earlier one's lock there), never the oldest (p13).
      const newestFirst = [...rows].sort((a, b) => (isLater(a, b) ? -1 : isLater(b, a) ? 1 : 0));
      for (const entry of newestFirst) {
        // An answered row plants nothing, but its cells are written newer than
        // any older row's: those plant nothing over them either (p13).
        if (ackedOutboxIds.has(entry.id) || entry.acked || retiredOutboxIds.has(entry.id)) {
          for (const l of entry.locks ?? []) if (!l.membership) seenKeys.add(l.key);
          continue;
        }
        const known = knownRows.get(entry.id);
        const cells = known?.cells ?? cellsOfSend(entry.patches, entry.locks);
        const owned = laterOwned(known?.ts ?? entry.ts, entry.id, cells, known?.local ?? false);
        for (const l of sentLocks(entry.patches, entry.locks)) {
          if (l.membership || l.recordId === "" || l.lock === undefined || seenKeys.has(l.key)) continue;
          // The newest adopted write of the cell decides it, whatever it does
          // here (plants, yields, is held already): no older one plants (p13).
          seenKeys.add(l.key);
          const table = groupCtx.tableMap[l.storeKey]?.table;
          if (!table || owned.has(`${table}\u0000${l.recordId}\u0000${l.field}`)) continue;
          // Held in either home already (a large store's lock can sit in the flat map).
          const heldNow = [lockOf(state, l.storeKey, l.recordId, l.key), (state.pending as Record<string, PendingEntry> | undefined)?.[l.key]];
          if (heldNow.some((e) => e?.lock === l.lock)) {
            noteAdoptedHeld(l.lock);
            continue;
          }
          if (heldNow.some((e) => e !== undefined) || adoptedHeld.has(l.lock)) continue;
          // A peer's unconfirmed write shown here (a relay named the cell held)
          // that is newer than this row, or of unknown age: its value stands,
          // never the dead page's older one (outboxwide 199).
          const relayed = relayedBase.get(l.key);
          if (relayed && (relayed.ts === undefined || relayed.ts >= l.ts)) continue;
          const slice = l.storeKey in slices ? slices[l.storeKey] : state[l.storeKey];
          const row = lockedRow(slice, l.recordId, l.rowKey);
          if (!row) continue;
          noteAdoptedHeld(l.lock);
          // The server's value when the write was made, as its page recorded
          // it: this store's row may show another window's unconfirmed value.
          const base = l.serverBase !== undefined ? l.serverBase : l.baseStale ? undefined : baseFor(l.priorLock, l.hadPrior, l.prior);
          planted.push({ store: l.storeKey, id: l.recordId, key: l.key, entry: undefined, next: { type: "field", value: l.value, ts: l.ts, lock: l.lock, ...(base !== undefined ? { base } : l.baseStale ? { baseStale: true as const } : {}) } });
          if (!sameValue(row[l.field], l.value)) {
            const next = { ...row };
            if (l.value === undefined) delete next[l.field];
            else next[l.field] = l.value;
            slices[l.storeKey] = withLockedRow(slice, l.recordId, next, l.rowKey);
            if (!Array.isArray(slice)) patches.push({ op: "replace", path: [l.storeKey, l.recordId], value: next });
          }
        }
      }
      if (planted.length === 0) return;
      // The locks first: the row's write-through then goes out with its
      // cells named held (a host's tee), never as the server's word to a
      // follower (sweep 993 S1).
      writeLocks(planted);
      if (patches.length > 0 || Object.keys(slices).length > 0) {
        for (const [k, slice] of Object.entries(slices)) if (Array.isArray(slice)) patches.push({ op: "replace", path: [k], value: slice });
        set({ ...get(), ...slices }, true);
        if (idbWriteFn) {
          void Promise.resolve(idbWriteFn(patches, get())).catch((error) => {
            console.error("[local-first] failed to persist adopted rows", error);
          });
        }
      }
    };
    const landOrphanedLocks = (rows: readonly OutboxEntry[]) => {
      const carried = new Set<string>();
      for (const row of rows) for (const l of sentLocks(row.patches, row.locks)) if (l.lock !== undefined) carried.add(l.lock);
      const state = get();
      const hits: Array<{ store: string; id: string; key: string; entry: PendingEntry }> = [];
      const consider = (store: string, key: string, entry: PendingEntry) => {
        if (!entry || entry.landed || entry.lock === undefined || plantedHere(entry.lock) || carried.has(entry.lock)) return;
        if (entry.type === "exclude") return;
        hits.push({ store, id: lockRowId(key, entry).id, key, entry });
      };
      for (const [key, entry] of Object.entries((state.pending ?? {}) as Record<string, PendingEntry>)) {
        consider(key.slice(0, key.indexOf(":")), key, entry);
      }
      for (const [store, c] of Object.entries((state[SHARD_PENDING_KEY] ?? {}) as Record<string, Sharded<PendingEntry>>)) {
        for (const sh of Object.values(c ?? {})) for (const leaf of Object.values(sh ?? {})) for (const [key, entry] of Object.entries(leaf ?? {})) consider(store, key, entry);
      }
      // No acknowledgement reaches a lock from an earlier page that no outbox
      // row carries (a dead host's mirror of a follower's write, whose
      // acknowledgement went to the dead host; a write refused in another tab
      // or page). Whether it was delivered or refused is unknown here.
      settleGuessed(hits);
      // Dropped (an app that retires locks itself), its value must not stay
      // in the row as if the server held it: the load laid it over the row
      // (F31), a later rollback would restore it, and a push of the same
      // version would never repair it (F42).
      if (!landOnAck) unguessCells(hits.filter((h) => !appRetires(h.entry)));
    };
    // The row cells of dropped locks whose writes' fate is unknown go back to
    // the server: to the newest value the lock saw it hold, or, when it saw
    // none, to a row the next push replaces whatever its version.
    // `versionless`: the row loses its version even when a seen value is put
    // back, for a seen value that may be older than the row.
    const unguessCells = (hits: ReadonlyArray<{ store: string; id: string; key: string; entry: PendingEntry }>, versionless = false) => {
      const state = get();
      const slices: Record<string, any> = {};
      const patches: Patch[] = [];
      for (const { store, id, key, entry } of hits) {
        if (entry.type !== "field") continue;
        const field = key.slice(key.lastIndexOf(":") + 1);
        const slice = store in slices ? slices[store] : state[store];
        const row = lockedRow(slice, id);
        if (!row || !sameValue(row[field], entry.value)) continue;
        let next = unguessedRow(row, field, entry.seen?.length ? entry.seen : entry.base !== undefined ? [entry.base] : undefined);
        if (versionless) next = unguessedRow(next, field, undefined);
        slices[store] = withLockedRow(slice, id, next);
        patches.push(id !== "" && !Array.isArray(slice) ? { op: "replace", path: [store, id], value: next } : { op: "replace", path: [store], value: slices[store] });
      }
      if (patches.length === 0) return;
      set({ ...get(), ...slices }, true);
      if (idbWriteFn) {
        void Promise.resolve(idbWriteFn(patches, get())).catch((error) => {
          console.error("[local-first] failed to persist settled cells", error);
        });
      }
    };

    const releaseRefusedLocks = (actionName: string, locks: ActionFieldLock[], outboxId?: string, droppedOutboxId?: string) => {
      // The undo history names its entries by the dispatch that carried them.
      if (outboxId) markUndoOutboxRefused(outboxId);
      if (locks.length === 0) return;
      noteNeverLanded(locks, droppedOutboxId);
      const state = get();
      const stepPast = (key: string, entry: PendingEntry) => {
        const lock = refusedLockFor(key, entry);
        const dropped = lock && droppedSendOf.get(lock);
        if (dropped) {
          droppedSendOf.delete(lock);
          markUndoOutboxRefused(dropped);
        }
        return lock;
      };
      const carried = (lock: string) => {
        for (const r of knownRows.values()) if (r.locks?.some((l) => l.lock === lock)) return true;
        return false;
      };
      const settledPrior = (entry: PendingEntry) => entry.type === "field" && entry.lock !== undefined && (!pageLocks.has(entry.lock) || trimmedPageLocks.has(entry.lock)) && !carried(entry.lock);
      const membershipSettled = (entry: PendingEntry, lock: ActionFieldLock) =>
        (entry.lock !== undefined && ackedLockIds.has(entry.lock)) || (entry.type === "include" && lock.recordId !== "" && rowConfirmed(lock.storeKey, lock.recordId));
      const fieldLanded = (key: string, entry: PendingEntry) =>
        entry.type === "field" && entry.lock !== undefined && ackedLockIds.has(entry.lock) && !trimmedCells.has(`${entry.lock}\u0000${key}`);
      const released = releaseActionFieldLocks(state, locks, stepPast, settledPrior, membershipSettled, fieldLanded);
      if (!released) return;
      const next: Record<string, any> = { pending: released.pending, ...released.slices };
      const patches: Patch[] = [];
      if (released.pending !== (state.pending ?? {})) patches.push({ op: "replace", path: ["pending"], value: released.pending });
      if (released.shardPending) {
        next[SHARD_PENDING_KEY] = released.shardPending;
        for (const store of Object.keys(released.shardPending)) {
          if (released.shardPending[store] !== state[SHARD_PENDING_KEY]?.[store]) {
            patches.push({ op: "replace", path: [SHARD_PENDING_KEY, store], value: released.shardPending[store] });
          }
        }
      }
      // A collection persists row by row; a list or singleton as one value.
      for (const { storeKey, recordId, row } of released.rows) {
        if (recordId !== "" && !Array.isArray(released.slices[storeKey])) {
          patches.push(
            row === undefined
              ? { op: "remove", path: [storeKey, recordId] }
              : { op: "replace", path: [storeKey, recordId], value: row },
          );
        }
      }
      for (const [storeKey, slice] of Object.entries(released.slices)) {
        if (Array.isArray(slice) || !released.rows.some((r) => r.storeKey === storeKey && r.recordId !== "")) {
          patches.push({ op: "replace", path: [storeKey], value: slice });
        }
      }
      set({ ...state, ...next }, true);
      if (idbWriteFn) {
        void Promise.resolve(idbWriteFn(patches, get(), { rollback: true })).catch((error) => {
          console.error(`[local-first] failed to persist refused "${actionName}" rollback`, error);
        });
      }
      // A lock the refusal brought back may have been acknowledged while
      // displaced, or be behind sends that have settled since.
      relandRestored();
      releaseBehind();
      // A follower's write reached the host as a mut and sits there under a
      // mirrored lock the server will never echo. Offer the rollback the same
      // way, field by field, naming the refused locks so the host can release
      // its mirror instead of locking the restored value.
      const fieldLocks = locks.filter((l) => !l.membership && l.recordId !== "");
      if (actionTeeFn && fieldLocks.length > 0) {
        const after = get();
        const rollback: Patch[] = fieldLocks.map((l) => ({
          op: "replace" as const,
          path: [l.storeKey, l.recordId, l.field],
          value: lockedRow((after as any)[l.storeKey], l.recordId)?.[l.field],
        }));
        try {
          actionTeeFn(actionName, rollback, after, { refused: fieldLocks });
        } catch (error) {
          console.error(`[local-first] replication tee failed (refused ${actionName})`, error);
        }
      }
    };

    const rejectReceiptWaiter = (entryId: string, error: unknown) => {
      const waiter = receiptWaiters.get(entryId);
      if (!waiter) return;
      receiptWaiters.delete(entryId);
      waiter.reject(error);
    };

    const applyReceiptRejection = async (
      actionName: string,
      localResult: unknown,
      outboxId?: string,
    ): Promise<boolean> => {
      if (outboxId) markUndoOutboxRefused(outboxId);
      const handler = get()?._handleReceiptRejection;
      if (typeof handler !== "function") {
        console.error(
          `[local-first] cannot reconcile rejected "${actionName}" receipt: rollback handler is unavailable`,
        );
        return false;
      }
      try {
        // This hook is a sync()-wrapped, local-only reducer. It removes or
        // restores the exact optimistic row and clears its pending protection.
        const affectedKeys = handler(actionName, localResult);
        if (!Array.isArray(affectedKeys) || affectedKeys.length === 0) {
          return false;
        }

        if (idbWriteFn) {
          // Ordinary sync() persistence is intentionally fire-and-forget. A
          // terminal receipt is different: deleting the receipt row before the
          // rollback reaches disk can resurrect an optimistic ghost after a
          // crash with no command left to reconcile it. Run an idempotent,
          // full-key barrier through the same serialized IDB queue and await it.
          // If the wrapper's first write failed, its persisted shadow was not
          // advanced, so this call retries the exact outstanding diff.
          const state = get();
          const persistencePatches: Patch[] = affectedKeys.map((key) => ({
            op: "replace",
            path: [key],
            value: state[key],
          }));
          await idbWriteFn(persistencePatches, state);
        }
        return true;
      } catch (error) {
        console.error(
          `[local-first] failed to reconcile rejected "${actionName}" receipt`,
          error,
        );
        return false;
      }
    };

    // Whether the acknowledgement (including any allowlisted continuation) is
    // complete. False deliberately retains the durable row so the next runtime
    // observes the finished world and retires the intent.
    const applyReceiptAcknowledgement = (
      actionName: string,
      envelope: ReceiptActionEnvelope,
      serverResult: unknown,
    ): boolean => {
      if (!receiptContinuations) return true;
      const continuation = receiptContinuations.resolve(actionName, envelope.localResult);
      if (!continuation) return true;
      return receiptContinuations.apply({
        actionName,
        continuation,
        serverResult,
        commandId: envelope.commandId,
        getState: get,
      });
    };

    const assertDispatchCurrent = (captured: DispatchBinding) => {
      if (dispatchBinding !== captured || captured.epoch !== dispatchEpoch) {
        throw new StaleDispatchBindingError();
      }
    };

    // Ids this page minted and has not yet handed to the cache: such a row's
    // first put is `fresh`, so the cache skips looking for it on disk. An id
    // dropped past the cap is looked up as before.
    const mintedUnput = new Set<string>();
    function newOutboxId(): string {
      const id = typeof crypto !== "undefined" && (crypto as any).randomUUID
        ? (crypto as any).randomUUID() as string
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      mintedUnput.add(id);
      for (const old of mintedUnput) { if (mintedUnput.size <= 4096) break; mintedUnput.delete(old); }
      return id;
    }

    function nextOutboxTimestamp(): number {
      lastOutboxTs = Math.max(Date.now(), lastOutboxTs + 1, (stampClock?.read() ?? 0) + 1);
      stampClock?.write(lastOutboxTs);
      return lastOutboxTs;
    }

    // The binding epoch of the drain now running, or null. A drain belongs to
    // the dispatch binding it started under: a new binding starts its own,
    // since the old one's drain may wait forever on a send stranded by the
    // rotation (or a retry timer that never fires), and stops at its next
    // binding check if it ever resumes.
    let drainingEpoch: number | null = null;
    const draining = () => drainingEpoch !== null;
    let drainAgain = false;
    // The running pass's intake: takes in rows parked since the pass read the outbox (RC36 soak 234).
    let passIntake: (() => void) | null = null;
    // Ids retired while a drain runs. The drain works from a snapshot of the
    // outbox, so a live send that settles and retires its row after the load
    // would otherwise be in neither retiredOutboxIds nor inFlightOutboxIds by
    // the time the drain reaches it, and go out a second time.
    const retiredSinceDrainLoad = new Set<string>();
    // Consumers that must not act on a PRE-REPLAY view of server state wait for a
    // verified-empty durable outbox. A failed/re-queued entry is still a pending
    // server write, so merely attempting it cannot open this gate.
    let bootOutboxDrained = false;
    let outboxGeneration = 0;
    let pendingOutboxEnqueues = 0;
    // Enqueues currently outstanding past the watchdog deadline. The banner
    // reflects "a durable write is stuck RIGHT NOW": it trips when this rises
    // above zero and clears when the last overdue write settles — a commit at
    // any speed proves durability is intact, so a tripped write clears itself
    // instead of waiting for an unrelated later write to be fast.
    let overdueEnqueues = 0;
    const markOutboxDirty = () => {
      bootOutboxDrained = false;
      outboxGeneration++;
    };
    // On disk, every row this page writes must sort after every row earlier
    // pages left there, so a later page reads the true order even when the
    // clocks tie or step back and this page dies before it drains. Rows are
    // parked before their send without waiting for anything; the first one
    // reads the newest ts on disk once, and the page's rows stamped no later
    // than it are put again with fresh stamps, in the order they were made.
    // In memory the page keeps its own stamps: earlier pages' rows are older
    // than all of them anyway (CellWriter.local).
    const storedTs = new Map<string, number>();
    // Each row's last write to disk, so a removal never lands before a put
    // of the same row and a put never resurrects a removed one.
    const rowWrites = new Map<string, Promise<unknown>>();
    const afterRowWrites = (id: string) => rowWrites.get(id)?.catch(() => {});
    const removeRow = async (remove: OutboxRemoveFn | null, id: string) => {
      memoryRows.delete(id);
      forcedOf.delete(id);
      await afterRowWrites(id);
      await remove?.(id);
      parkedOutboxIds.delete(id);
      parkedCells.delete(id);
      rowWrites.delete(id);
      storedTs.delete(id);
    };
    // The other owners' rows on disk at this page's first outbox read: the
    // rows earlier pages left (CellWriter.local).
    let earlierRows: Set<string> | null = null;
    // Stamps of peer writes this page has seen (notePeerWrite). Bounded.
    const peerStamps = new Set<number>();
    const noteFirstRead = (rows: readonly OutboxEntry[]) => {
      if (earlierRows) return;
      earlierRows = new Set(rows.filter((r) => r.owner !== outboxOwner).map((r) => r.id));
      floorKnown = true;
      let floor = -Infinity;
      // A row whose write reached this page through replication (its stamp seen in notePeerWrite) was made after
      // seeing this page's earlier writes, whether or not its page is still open: it sets no floor, so this page's
      // older writes are not stamped past it (RC45 heldPeerTrim: a closed host's newer row read by a follower's
      // first read put the follower's older held writes after it, and they landed over it).
      for (const row of rows) if (row.owner !== outboxOwner && !peerStamps.has(row.ts) && row.ts > floor) floor = row.ts;
      if (floor > lastOutboxTs) lastOutboxTs = floor;
      // This page's rows, if one is stamped no later than a row an earlier
      // page left: all stamped again past it, in their order, in memory (its
      // known row and its writers) and on disk.
      const mine = [...knownRows].filter(([, r]) => r.mine).sort((a, b) => a[1].ts - b[1].ts);
      if (!mine.some(([, r]) => r.ts <= floor)) return;
      for (const [id, r] of mine) {
        const ts = nextOutboxTimestamp();
        for (const c of r.cells) for (const w of cellWriters.get(c) ?? []) if (w.id === id) w.ts = ts;
        r.ts = ts;
        storedTs.set(id, ts);
      }
      const load = outboxLoadFn;
      const enqueue = outboxEnqueueFn;
      if (!load || !enqueue) return;
      const ids = mine.map(([id]) => id);
      const before = Promise.all(ids.map((id) => afterRowWrites(id)));
      const restamp = before.then(async () => {
        const onDisk = new Map((await load()).map((e) => [e.id, e]));
        for (const id of ids) {
          const row = onDisk.get(id);
          const ts = storedTs.get(id);
          if (!row || ts === undefined || retiredOutboxIds.has(id) || row.ts === ts) continue;
          await enqueue({ ...row, ts });
        }
      });
      restamp.catch((error) => console.error("[local-first] failed to restamp parked rows", error));
      for (const id of ids) rowWrites.set(id, restamp);
    };
    const isEarlierRow = (entry: OutboxEntry) => entry.owner !== outboxOwner && (earlierRows?.has(entry.id) ?? true);
    // This page's first drain read of the outbox, while it is pending.
    let firstRead: Promise<void> | null = null;
    let firstReadSettled = false;
    let floorAsked = false;
    let floorKnown = false;
    // Cells of rows earlier pages left on disk, by row id (the boot read).
    const bootDiskCells = new Map<string, Set<string>>();
    // This page's first read of the outbox, started by its first park.
    const askDiskFloor = (_enqueue: OutboxEnqueueFn) => {
      if (floorAsked) return;
      floorAsked = true;
      const load = outboxLoadFn;
      if (!load) { floorKnown = true; return; }
      void load().then((rows) => {
        // Rows earlier pages left: pending writes of their cells this page
        // knows of from boot, drained or not (RC23 same-value intent).
        for (const e of rows) {
          if (e.owner === outboxOwner) continue;
          for (const c of cellsOfSend(e.patches, e.locks)) {
            let ids = bootDiskCells.get(c);
            if (!ids) bootDiskCells.set(c, (ids = new Set()));
            ids.add(e.id);
          }
        }
        noteFirstRead(rows);
      }, () => { floorKnown = true; });
    };
    const stampForDisk = (entry: OutboxEntry): OutboxEntry => {
      if (entry.owner !== outboxOwner) return entry;
      const ts = storedTs.get(entry.id);
      return ts === undefined || ts === entry.ts ? entry : { ...entry, ts };
    };

    // A drain parks a row it failed to send again: possibly another window's
    // row, which that window may deliver and remove meanwhile. With an atomic
    // update the row is rewritten only while it is still there.
    const reputFn = (put: OutboxEnqueueFn): OutboxEnqueueFn => {
      const update = outboxUpdateFn;
      if (update) return (entry) => update(entry.id, () => entry);
      // Without one, another window's row is left as it is on disk.
      return (entry) => (entry.owner === undefined || entry.owner === outboxOwner ? put(entry, { keepStamp: true }) : undefined);
    };
    const adoptDiskStamp = (id: string, ts: number) => {
      if (ts > lastOutboxTs) lastOutboxTs = ts;
      const r = knownRows.get(id);
      if (!r || r.ts === ts) return;
      for (const c of r.cells) for (const w of cellWriters.get(c) ?? []) if (w.id === id) w.ts = ts;
      r.ts = ts;
      storedTs.set(id, ts);
    };
    // This page's rows whose durable write failed (and has not succeeded
    // since): kept here until delivered or removed, and read by every drain
    // with the rows on disk, so a write is sent from memory while its page
    // lives whatever storage does (the floor main has; idbFail).
    const memoryRows = new Map<string, OutboxEntry>();
    // This page's forced (same-value) cells per row (RC23): durable, never
    // locked, and dropped from this page's send once a newer write of the
    // cell is known (patchesNowFor).
    const forcedOf = new Map<string, ReadonlySet<string>>();
    // A forced row's put that commits after a newer write of its cell is
    // known here (a peer's reaches every window as a stamped writer when it
    // is made, before its ack) takes those cells off the disk row: the newer
    // write's ack-time trim may have read the outbox before this row was on
    // it, and a later page would replay the forced value over it.
    const trimForcedOnDisk = (entry: OutboxEntry) => {
      const forced = forcedOf.get(entry.id);
      const update = outboxUpdateFn;
      if (!forced || !update || entry.owner !== outboxOwner) return;
      const me = { ts: knownRows.get(entry.id)?.ts ?? entry.ts, id: entry.id };
      const late = new Set([...forced].filter((c) => (cellWriters.get(c) ?? []).some((w) => w.id !== entry.id && isLater(w, me))));
      if (late.size === 0) return;
      const trim = Promise.resolve(afterRowWrites(entry.id)).then(() =>
        update(entry.id, (e) => {
          const patches = withoutCells(e.patches, late);
          if (patches === e.patches) return undefined;
          const left = patches && Object.keys(patches).length > 0 ? patches : undefined;
          return stampForDisk({ ...e, patches: left, locks: sentLocks(left, e.locks) });
        }),
      ).catch(() => {});
      rowWrites.set(entry.id, trim);
    };
    const withMemoryRows = (read: OutboxEntry[]): OutboxEntry[] => {
      const disk = liveAfter.size === 0 ? read : read.map(withLiveAfter);
      if (memoryRows.size === 0) return disk;
      const onDisk = new Set(disk.map((e) => e.id));
      const extra = [...memoryRows.values()].filter((e) => !onDisk.has(e.id) && !retiredOutboxIds.has(e.id) && !ackedOutboxIds.has(e.id));
      return extra.length ? [...disk, ...extra.map((e) => withLiveAfter({ ...e }))].sort((a, b) => a.ts - b.ts) : disk;
    };
    const ENQUEUE_RETRY_MS = [250, 1000, 4000, 15000, 60000];
    const enqueueRetries = new Map<string, number>();
    // The rows this page has handed to the cache at least once.
    const putAttempted = new Set<string>();
    const scheduleEnqueueRetry = (enqueue: OutboxEnqueueFn, entry: OutboxEntry, write: Promise<unknown>) => {
      if (entry.owner !== outboxOwner) return;
      const n = enqueueRetries.get(entry.id) ?? 0;
      if (n >= ENQUEUE_RETRY_MS.length) return;
      enqueueRetries.set(entry.id, n + 1);
      setTimeout(() => {
        // Superseded by a later write of the row, delivered, or this outbox unbound.
        if (rowWrites.get(entry.id) !== write || retiredOutboxIds.has(entry.id) || ackedOutboxIds.has(entry.id) || outboxEnqueueFn !== enqueue) return;
        void enqueueOutbox(enqueue, entry).then(() => enqueueRetries.delete(entry.id), () => {});
      }, ENQUEUE_RETRY_MS[n]);
    };
    // This page's rows whose put failed go to disk again once storage takes a
    // write of this page's: the timed retries can all fall inside the outage,
    // and a row never on disk dies with the page (soak 101252, 100405). Oldest
    // first, each under its own stamp, so the disk keeps the order they were
    // made in. Only after a put succeeds: while storage keeps failing nothing
    // is attempted beyond the writes the page makes anyway.
    let reputtingFailed = false;
    const reputFailedRows = (enqueue: OutboxEnqueueFn) => {
      if (reputtingFailed || memoryRows.size === 0 || outboxEnqueueFn !== enqueue) return;
      const rows = [...memoryRows.values()]
        .filter((e) => e.owner === outboxOwner && !retiredOutboxIds.has(e.id) && !ackedOutboxIds.has(e.id))
        .sort((a, b) => (storedTs.get(a.id) ?? a.ts) - (storedTs.get(b.id) ?? b.ts) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      if (rows.length === 0) return;
      reputtingFailed = true;
      void (async () => {
        try {
          for (const e of rows) {
            if (memoryRows.get(e.id) !== e || outboxEnqueueFn !== enqueue || retiredOutboxIds.has(e.id) || ackedOutboxIds.has(e.id)) continue;
            engineStats.failedReputs++;
            await enqueueOutbox(enqueue, e);
          }
        } catch {
          // Storage failed again: the rest wait for the next put that succeeds.
        } finally {
          reputtingFailed = false;
        }
      })();
    };
    const afterStorageOk = <A extends unknown[], R>(fn: (...args: A) => R) => (...args: A): R => {
      const out = fn(...args);
      const kick = () => { const enqueue = outboxEnqueueFn; if (enqueue) reputFailedRows(enqueue); };
      if (out && typeof (out as { then?: unknown }).then === "function") (out as unknown as Promise<unknown>).then(kick, () => {});
      else kick();
      return out;
    };
    // Invariant: a durable row of this page never waits on a row this page made after it. Such a pair waits on
    // each other (each newer row follows the older one it overlaps), and neither is ever sent (codecast
    // tabActionOutbox.guard, RC41 to RC44). Counted in engineStats.afterNamesNewer and reported to a soak harness's
    // hook; nothing in production sets the hook.
    const checkAfterOrder = (entry: OutboxEntry) => {
      if (!entry.after?.length || entry.owner !== outboxOwner) return;
      const me = { ts: knownRows.get(entry.id)?.ts ?? entry.ts, id: entry.id };
      for (const a of entry.after) {
        const row = knownRows.get(a);
        if (!row?.mine || !isLater({ ts: row.ts, id: a }, me)) continue;
        engineStats.afterNamesNewer++;
        (globalThis as any).__engineInvariantHook?.({ ev: "after-names-newer", id: entry.id, action: entry.action, newer: a, page: outboxOwner });
      }
    };
    const enqueueOutbox = async (enqueue: OutboxEnqueueFn, entry: OutboxEntry) => {
      checkAfterOrder(entry);
      markOutboxDirty();
      pendingOutboxEnqueues++;
      // Storage watchdog: an enqueue that hasn't committed by the deadline
      // means IndexedDB is slow or wedged. Delivery no longer depends on it,
      // but durability does — report unhealthy so the UI can say so.
      const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
      const started = now();
      const elapsed = () => now() - started;
      let settled = false;
      let tripped = false;
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      const armWatchdog = (delayMs: number) => {
        const armedAt = now();
        watchdog = setTimeout(() => {
          if (settled) return;
          // Only trip from a live, running page. A timer that fires far past
          // its deadline, or into a hidden tab, measured an event-loop pause
          // (throttled/frozen tab, system sleep) — not IndexedDB. Recheck on
          // a short leash: a genuinely stuck write still trips once the page
          // is actually running.
          const overshotMs = now() - armedAt - delayMs;
          const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
          if (hidden || overshotMs > watchdogMaxLagMs) {
            armWatchdog(watchdogRecheckMs);
            return;
          }
          tripped = true;
          overdueEnqueues++;
          console.error(
            `[store] durable enqueue for "${entry.action}" still uncommitted after ${Math.round(elapsed())}ms — IndexedDB is unhealthy; delivery continues, durability is degraded${storageWatchdogHint ? ` (${storageWatchdogHint})` : ""}`,
          );
          storageHealthFn?.(false, elapsed());
        }, delayMs);
      };
      armWatchdog(watchdogMs);
      const prior = afterRowWrites(entry.id);
      // Every put of a row after its first keeps the row's stamp: it was
      // stamped when it was written, before this page's later writes (138).
      const putBefore = putAttempted.has(entry.id);
      putAttempted.add(entry.id);
      for (const old of putAttempted) { if (putAttempted.size <= 4096) break; putAttempted.delete(old); }
      const fresh = mintedUnput.delete(entry.id) && !putBefore;
      const put = async () => enqueue(stampForDisk(entry), putBefore ? { keepStamp: true } : fresh ? { fresh: true } : undefined);
      const write = prior ? prior.then(put) : put();
      rowWrites.set(entry.id, write);
      if (entry.owner === outboxOwner) askDiskFloor(enqueue);
      try {
        const stored = await write;
        memoryRows.delete(entry.id);
        // A cache that minted the row's stamp in its write transaction: this
        // window's row, its writers and its stamp on disk take it (F39).
        if (typeof stored === "number" && entry.owner === outboxOwner) adoptDiskStamp(entry.id, stored);
        trimForcedOnDisk(entry);
        if (entry.owner === outboxOwner) reputFailedRows(enqueue);
        settled = true;
        if (tripped) {
          overdueEnqueues--;
          // Say so out loud: the trip above was an error line, and without a
          // matching commit line a long stall reads as a permanent wedge.
          console.warn(
            `[store] durable enqueue for "${entry.action}" committed after ${Math.round(elapsed())}ms — storage recovered`,
          );
        }
        // Committed — durability is intact, however long it took. Clear the
        // banner unless another write is still stuck past its deadline.
        if (overdueEnqueues === 0) storageHealthFn?.(true, elapsed());
      } catch (error) {
        settled = true;
        if (tripped) overdueEnqueues--;
        // A rejected durable write is the wedge the banner exists for — the
        // old fast-failure path cleared the watchdog and reported nothing.
        console.error(
          `[store] durable enqueue for "${entry.action}" failed after ${Math.round(elapsed())}ms — delivery continues, durability is degraded`,
          error,
        );
        storageHealthFn?.(false, elapsed());
        // A user write whose row failed to reach disk while this page lives
        // on (an aborted transaction, a transient storage error) is written
        // again with backoff, as long as it is still this id's latest row and
        // undelivered: the hold decides when a row is sent, never whether it
        // is on disk (F40), and a lost row would never be sent (rc12-cand-486).
        if (entry.owner === outboxOwner && !retiredOutboxIds.has(entry.id) && !ackedOutboxIds.has(entry.id)) memoryRows.set(entry.id, entry);
        scheduleEnqueueRetry(enqueue, entry, write);
        throw error;
      } finally {
        settled = true;
        if (watchdog !== undefined) clearTimeout(watchdog);
        pendingOutboxEnqueues--;
      }
      // Coalesce: keep only the newest row per key. Compared by entry ts, not
      // completion order — a stale row that commits late retires itself.
      if (entry.coalesceKey) {
        const prev = coalescedOutboxIds.get(entry.coalesceKey);
        if (prev && prev.id !== entry.id && prev.ts > entry.ts) {
          void retireOutboxEntry(entry.id, null);
        } else {
          coalescedOutboxIds.set(entry.coalesceKey, { id: entry.id, ts: entry.ts });
          if (prev && prev.id !== entry.id) void retireOutboxEntry(prev.id, null);
        }
      }
    };
    // A row this window delivers: not another live window's, and, when
    // liveness is unknown, not one another owner parked after this page's
    // first read (a row with no owner predates owners: no live window holds it).
    const deliverableHere = (entry: OutboxEntry, live: Set<string> | null) =>
      !ownedByAnotherLiveWindow(entry, outboxOwner, live) &&
      !(live === null && entry.owner !== undefined && entry.owner !== outboxOwner && earlierRows !== null && !earlierRows.has(entry.id)) &&
      // A dead page's row goes to the one window holding its owner's adoption
      // lock (adoptable, below); every other live window leaves it (F44).
      (live === null || entry.owner === undefined || entry.owner === outboxOwner || adoptedOwners.get(entry.owner) === true);
    // Dead owners whose rows this window adopts (true) or another live window
    // does (false), settled by that owner's adoption lock.
    const adoptedOwners = new Map<string, boolean>();
    const adoptionClaims = new Map<string, Promise<{ held: boolean; release: () => void }>>();
    const adoptionReleases = new Map<string, () => void>();
    // The row a drain pass has on the wire now (drain sends are not in inFlightOutboxIds).
    const drainOnWire = new Set<string>();
    const offWire = (id: string) => {
      if (!drainOnWire.delete(id)) return;
      if (pageHidden() && adoptionReleases.size > 0) releaseAdoptions();
    };
    // Which dead owner each adopted row came from, for the release below.
    const adoptedRowOwner = new Map<string, string>();
    const pageHidden = () => (globalThis as { document?: { visibilityState?: string } }).document?.visibilityState === "hidden";
    // Give back the adoption locks this window holds for owners none of whose
    // rows it has on the wire: all of them when hidden or frozen (a throttled
    // or suspended tab must not keep a dead page's rows from a window in
    // front), else those whose rows are gone. The next drain claims again.
    const releaseAdoptions = (remaining?: ReadonlySet<string>) => {
      const busy = new Set<string>();
      for (const id of [...inFlightOutboxIds, ...liveSends.keys(), ...drainOnWire]) {
        const owner = adoptedRowOwner.get(id);
        if (owner !== undefined) busy.add(owner);
      }
      for (const [owner, release] of adoptionReleases) {
        if (busy.has(owner)) continue;
        if (remaining && !pageHidden() && [...adoptedRowOwner].some(([id, o]) => o === owner && remaining.has(id))) continue;
        release();
        adoptionReleases.delete(owner);
        adoptionClaims.delete(owner);
        adoptedOwners.delete(owner);
        for (const [id, o] of adoptedRowOwner) if (o === owner) adoptedRowOwner.delete(id);
      }
    };
    {
      const doc = (globalThis as { document?: { addEventListener?: (t: string, f: () => void) => void } }).document;
      const onLeave = () => { if (adoptionReleases.size > 0) releaseAdoptions(); };
      doc?.addEventListener?.("visibilitychange", () => { if (pageHidden()) onLeave(); });
      doc?.addEventListener?.("freeze", onLeave);
      (globalThis as { addEventListener?: (t: string, f: () => void) => void }).addEventListener?.("pagehide", onLeave);
    }
    const deadOwnersIn = (rows: readonly OutboxEntry[], live: Set<string> | null) => {
      const dead = new Set<string>();
      if (live !== null) for (const entry of rows) if (entry.owner !== undefined && entry.owner !== outboxOwner && !live.has(entry.owner)) dead.add(entry.owner);
      return dead;
    };
    const settleAdoptions = async (dead: ReadonlySet<string>) => {
      await Promise.all([...dead].map(async (owner) => {
        let claim = adoptionClaims.get(owner);
        // A claim another window won is asked again: that window may have died
        // or given it back since.
        if (!claim || adoptedOwners.get(owner) === false) adoptionClaims.set(owner, (claim = claimAdoption(owner, lockManager)));
        const { held, release } = await claim;
        adoptedOwners.set(owner, held);
        if (held) adoptionReleases.set(owner, release);
      }));
    };
    // While a pass runs: the rows another page left that this window delivers
    // now are registered, held behind (a live write of their cells goes after
    // them), and their locks planted, as the next pass would do first.
    const adoptRows = async (load: OutboxLoadFn) => {
      // Liveness is asked after the load, as in drainOutbox: a window that opened before the load holds its owner lock.
      const all = await load();
      const live = await liveOutboxOwners(lockManager);
      { const dead = deadOwnersIn(all, live); if (dead.size > 0) await settleAdoptions(dead); }
      const adopted = all.filter((entry) => entry.owner !== outboxOwner && !knownRows.get(entry.id)?.mine && deliverableHere(entry, live)
        && !retiredOutboxIds.has(entry.id) && !ackedOutboxIds.has(entry.id) && !entry.acked && !inFlightOutboxIds.has(entry.id));
      if (adopted.length === 0) return;
      for (const entry of adopted) if (entry.owner !== undefined && adoptionReleases.has(entry.owner)) adoptedRowOwner.set(entry.id, entry.owner);
      registerRows(adopted.filter((entry) => !knownRows.has(entry.id)));
      for (const entry of adopted) {
        // A row this bundle cannot send (a newer build's) holds nothing here:
        // nothing here will ever send it, so a write held behind it would
        // wait for good. The newer build's page sends it.
        if (!outboxOperationSchemaSupported(entry)) continue;
        const cells = knownRows.get(entry.id)?.cells ?? cellsOfSend(entry.patches, entry.locks);
        parkedOutboxIds.add(entry.id);
        if (cells.size > 0) parkedCells.set(entry.id, cells);
      }
      plantAdoptedLocks(adopted);
    };
    async function drainOutbox(countAttempts = true) {
      const captured = dispatchBinding;
      const capturedLoad = outboxLoadFn;
      const capturedRemove = outboxRemoveFn;
      const capturedEnqueue = outboxEnqueueFn;
      const capturedError = dispatchErrorFn;
      if (!capturedLoad) return;
      // Offline (no dispatch bound): nothing is sent, but rows this window may
      // deliver now (a dead host's, after a promote) are adopted at once, so
      // their locks protect their cells until it is back online (note/tag 3).
      if (!captured) {
        void adoptRows(capturedLoad).catch(() => {});
        return;
      }
      // One drain at a time. drainOutbox runs at boot AND on every reconnect /
      // tab-visible / interval tick, so overlapping passes are easy to trigger;
      // serializing them keeps a single in-flight entry from being dispatched
      // twice at once (redelivery is safe — the server dedups — but pointless
      // work isn't).
      if (drainingEpoch === captured.epoch) {
        drainAgain = true;
        // The pass running may wait long on a send (a held row behind a
        // create that got a transient answer). Rows this window may deliver
        // now (a dead host's, once its owner lock is gone) are adopted at
        // once: registered and their locks planted, so they protect their
        // cells until the re-run sends them (F43).
        void adoptRows(capturedLoad).catch(() => {});
        // The pass takes in the rows parked since it read the outbox, so one
        // waiting on a single unanswered send does not hold them until it ends.
        passIntake?.();
        return;
      }
      const myEpoch = captured.epoch;
      drainingEpoch = myEpoch;
      const firstReadDone: { fn: (() => void) | null } = { fn: null };
      const releaseFirstRead = () => {
        if (!firstReadDone.fn) return;
        firstRead = null;
        firstReadDone.fn();
        firstReadDone.fn = null;
      };
      try {
        const drainGeneration = outboxGeneration;
        retiredSinceDrainLoad.clear();
        // Rows a sibling window owns and is still alive to deliver are not
        // this drain's: re-sending one it already delivered would land after
        // that window's later writes and revert them on the server.
        let live = await liveOutboxOwners(lockManager);
        // Until the first pass has registered the rows on disk, a live write
        // cannot see what it would overtake: it waits for this (codex 5).
        if (!firstReadSettled && !firstRead) firstRead = new Promise<void>((r) => { firstReadDone.fn = r; });
        const all = withMemoryRows(await capturedLoad());
        // Which windows are alive is asked again after the load: the answer from before it misses a window that
        // opened in between. A window claims its owner lock when it opens, before it writes a row, so every live
        // owner of a row the load returned holds its lock by now. With only the earlier answer, such a window looked
        // dead, and its rows were adopted and sent out of their order by another window (RC45 soak mid-boot 23 7c.n
        // and 14 more).
        live = await liveOutboxOwners(lockManager);
        noteFirstRead(all);
        { const dead = deadOwnersIn(all, live); if (dead.size > 0) await settleAdoptions(dead); }
        sweepDepartedMirrors(live, all);
        // Without a lock manager (live === null) liveness is unknown: a row
        // another owner parked after this page's first read came from a window
        // alive in this page's lifetime, and is left to it. Replaying it here
        // would send that window's write outside the order it keeps for its
        // own rows. A window that died leaves its rows to the next page's
        // first read.
        const loaded = all.filter((entry) => deliverableHere(entry, live));
        const passFloor = settleClock;
        for (const entry of loaded) if (entry.owner !== undefined && adoptionReleases.has(entry.owner)) adoptedRowOwner.set(entry.id, entry.owner);
        assertDispatchCurrent(captured);
        landOrphanedLocks(all);
        // Rows from an earlier page load are writers too: a replay of an older
        // row is trimmed of the cells a newer one writes, as in the page that
        // made them. So are rows left to a live window: this page does not
        // send them, but its newer delivered writes trim them on disk.
        // A live window's rows are registered too, as writers only: this page
        // never sends them (they are not in `loaded`), but an older row it
        // does send (a dead page's, adopted) goes without the cells they
        // write, as with any later writer (sweep 486).
        registerRows(all);
        // Rows this window will send for another page (a dead host's, adopted
        // by an in-place promote, or an earlier page's) protect their cells
        // here as they did there (F43).
        plantAdoptedLocks(loaded.filter((entry) => entry.owner !== outboxOwner));
        // The same trim on disk, where the cache can rewrite a row atomically:
        // whoever drains an older row then sends it without the cells a later
        // row writes, a window on an older build included (it drains without
        // trimming; mixed G5).
        // Only against another owner's later row: a window's own rows go out
        // in its own order, which its refusals' bookkeeping relies on (F22).
        if (outboxUpdateFn) {
          const stale: Array<readonly [string, KnownRow, ReadonlySet<string>]> = [];
          for (const entry of all) {
            const r = knownRows.get(entry.id);
            if (!r || retiredOutboxIds.has(entry.id) || ackedOutboxIds.has(entry.id) || entry.acked) continue;
            const owned = new Set<string>();
            for (const later of all) {
              if (later === entry || later.owner === entry.owner) continue;
              const lr = knownRows.get(later.id);
              if (!lr || !isLater(lr, r)) continue;
              for (const c of wholeCells(lr.cells, lr.patches)) if (r.cells.has(c) && c !== rowCellOf(c) && ownsCell({ id: later.id }, entry.id, r.patches, c)) owned.add(c);
            }
            if (owned.size > 0) stale.push([entry.id, r, owned]);
          }
          if (stale.length > 0) void trimRowsOnDisk(stale);
        }
        // Rows still on disk as this pass goes: a create among them holds the
        // writes of its rows (waitsOnCreate) until it is delivered.
        const onDisk = new Set(all.map((e) => e.id));
        // Earlier pages' rows first, then this page's, each in ts order.
        loaded.sort((a, b) => (knownRows.get(a.id)?.ts ?? a.ts) - (knownRows.get(b.id)?.ts ?? b.ts) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        // Coalesce across reloads: rows written by a previous page load can
        // hold several generations of the same key. Keep the newest per key,
        // delete the rest without dispatching them.
        const newestByKey = new Map<string, OutboxEntry>();
        for (const entry of loaded) {
          if (!entry.coalesceKey) continue;
          const cur = newestByKey.get(entry.coalesceKey);
          if (!cur || entry.ts > cur.ts) newestByKey.set(entry.coalesceKey, entry);
        }
        // Rows this pass did not deliver: in flight elsewhere, or failed
        // here. A row ordered after one of them waits for a later pass.
        const undelivered = new Set<string>();
        const admit = (entry: OutboxEntry): boolean => {
          // A row whose command already settled (ack raced the enqueue commit)
          // must not re-dispatch; finish its deferred removal instead.
          if (retiredSinceDrainLoad.has(entry.id)) return false;
          if (retiredOutboxIds.has(entry.id)) {
            void retireOutboxEntry(entry.id, null);
            return false;
          }
          if (inFlightOutboxIds.has(entry.id)) {
            undelivered.add(entry.id);
            return false;
          }
          // A send a later step overtook, stranded by a rebind before it
          // settled: its reversal is already on the server, so a replay would
          // land after it and undo the undo. The row goes, as it would have
          // when that send failed.
          if (liveSends.get(entry.id)?.overtaken || overtakenIds.has(entry.id)) {
            releaseRefusedLocks(entry.action, entry.locks ?? [], undefined, entry.id);
            dropUnsentWriter(entry.id);
            void retireOutboxEntry(entry.id, null);
            return false;
          }
          if (entry.coalesceKey && newestByKey.get(entry.coalesceKey)?.id !== entry.id) {
            void retireOutboxEntry(entry.id, null);
            return false;
          }
          if (typeof entry.ts === "number" && Date.now() - entry.ts > OUTBOX_MAX_REPLAY_AGE_MS) {
            console.error(
              `[store] dropping ${Math.round((Date.now() - entry.ts) / 86_400_000)}d-old parked "${entry.action}" — too stale to replay`,
              entry.args,
            );
            dropUnsentWriter(entry.id);
            void retireOutboxEntry(entry.id, null);
            return false;
          }
          return true;
        };
        const entries = loaded.filter(admit);
        // Until this pass delivers them, the rows it holds back a live write of
        // any of their cells, as a row this page parked does: the write goes
        // behind them (and is parked for the next pass) rather than overtaking
        // a replay that may land after it, a create's included.
        const markParked = (rows: readonly OutboxEntry[]) => {
          for (const entry of rows) {
            if (!outboxOperationSchemaSupported(entry)) continue;
            const cells = knownRows.get(entry.id)?.cells ?? cellsOfSend(entry.patches, entry.locks);
            parkedOutboxIds.add(entry.id);
            if (cells.size > 0) parkedCells.set(entry.id, cells);
          }
        };
        markParked(entries);
        if (firstReadDone.fn) firstReadSettled = true;
        releaseFirstRead();
        // The outbox exists to survive a reload that lands in the middle of an
        // in-flight dispatch, AND to re-drive a write the live socket stranded:
        // a flaky connection can exhaust the in-page retry ladder and park
        // the write here with no boot in sight, so we also drain on reconnect.
        // A BOOT replay that fails counts an attempt (capped at
        // MAX_OUTBOX_BOOT_ATTEMPTS for low-stakes writes; must-deliver writes
        // never drop). OPPORTUNISTIC reconnect drains pass countAttempts=false:
        // a failure there leaves the entry exactly as-is, so routine reconnect
        // churn can't burn through a write's boot budget.
        // Rows this pass re-sent. A re-send runs its call on the server again:
        // the args, and any side effect of the action (codecast's stash re-runs
        // its per-viewer hide), which no trim of its patch takes out. A later
        // row of the same page that this pass read unanswered and that was
        // acknowledged since landed before that re-send, which then put the
        // older write back over it (soak 100088, stash/restore). Such a row
        // goes out again after the re-send, as a drain that skips nothing
        // sends it; only where its locks overlap the re-sent row's (same
        // record and field, or the record's own lock), or the re-sent row's
        // patch cells when its locks are gone. The send says why
        // (meta.reason "args-parity"). An older row trimmed to nothing is not
        // sent and costs nothing.
        const staleResends: Array<{ owner: string | undefined; ts: number; rows: ReadonlySet<string>; cells: ReadonlySet<string>; patchOnly: boolean; args: unknown; stores: ReadonlySet<string> }> = [];
        // Two locks overlap on one record: on the same field, or where either
        // is the record's own lock (a create's include, field "") (soak
        // 100088: the re-sent row created the record the later row edits).
        const recordOf = (l: ActionFieldLock) => `${l.storeKey}\u0000${l.recordId}`;
        const wholeRecord = (l: ActionFieldLock) => !!l.membership || l.field === "";
        const overlaps = (a: readonly ActionFieldLock[], b: readonly ActionFieldLock[]) =>
          a.some((x) => b.some((y) => recordOf(x) === recordOf(y) && (x.key === y.key || wholeRecord(x) || wholeRecord(y))));
        const sendForArgsParity = async (entry: OutboxEntry) => {
          if ((settledAt.get(entry.id) ?? 0) <= passFloor || isReceiptActionEnvelope(entry.result)) return;
          // Only a row the server took: a refused or overtaken row never landed, and its copy would land it.
          if (refusedOutboxIds.has(entry.id)) return;
          // Never a create: a re-sent create is answered with the row it made
          // (deduplicated by its client key), and no older write undoes it.
          if ((entry.locks ?? []).some((l) => l.membership === "include")) return;
          const ts = knownRows.get(entry.id)?.ts ?? storedTs.get(entry.id) ?? entry.ts;
          const locks = entry.locks ?? [];
          // The copy never lands against a newer write of this page: it goes
          // without the cells a later write owns (as any re-send does), and
          // not at all when none is left, or, written only through its args,
          // when a later row of this page overlaps it (soak mid-nt 576: a
          // delete copy over a later restore).
          let patches = entry.patches;
          const cells = cellsOf(entry.patches);
          if (cells.size > 0) {
            const owned = laterOwned(ts, entry.id, cells, knownRows.get(entry.id)?.local ?? entry.owner === outboxOwner);
            if (owned.size > 0) {
              patches = withoutCells(entry.patches, owned);
              if (cellsOf(patches).size === 0) return;
            }
          } else if (entries.some((e) => e.id !== entry.id && e.owner === entry.owner && (knownRows.get(e.id)?.ts ?? e.ts) > ts && overlaps(e.locks ?? [], locks))) return;
          // The rows the copy still writes (its trimmed patch; a call with no
          // patch, its locks), against the rows a re-send still writes; or,
          // for a re-send whose locks are gone, its args naming one of this
          // row's records (soak 100009 kept no lock). A copy trimmed off the
          // re-sent row follows nothing (101914).
          const myRows = new Set<string>();
          if (cells.size > 0) for (const c of cellsOf(patches)) myRows.add(rowCellOf(c));
          else for (const l of locks) { const table = groupCtx.tableMap[l.storeKey]?.table; if (table && l.recordId !== "") myRows.add(rowCellOf(`${table}\u0000${l.recordId}\u0000${l.field}`)); }
          // A re-send's args name a record of this row only in a collection the
          // re-send writes (its locks' store keys), so a doc id never matches a
          // task with the same id (seed 148). A re-send with no locks left is
          // matched by id alone (soak 100009).
          const recordIds = (stores: ReadonlySet<string>) => {
            const ids = new Set<string>();
            if (cells.size > 0) {
              for (const r of myRows) {
                const id = r.slice(r.indexOf("\u0000") + 1);
                if (stores.size === 0 || locks.some((l) => l.recordId === id && stores.has(l.storeKey))) ids.add(id);
              }
            } else for (const l of locks) if (l.recordId !== "" && (stores.size === 0 || stores.has(l.storeKey))) ids.add(l.recordId);
            return ids;
          };
          const namedIn = (args: unknown, stores: ReadonlySet<string>) => {
            if (args === undefined) return false;
            let text: string;
            try { text = JSON.stringify(args) ?? ""; } catch { return false; }
            return [...recordIds(stores)].some((id) => text.includes(JSON.stringify(id)));
          };
          // A patch-only re-send writes only the cells its patch still
          // carries: a copy follows it only where they share a cell (100034:
          // a copy of c.done followed a re-send of c.title by row).
          const myCells = cells.size > 0 ? cellsOf(patches) : new Set<string>();
          const follows = (r: (typeof staleResends)[number]) =>
            r.patchOnly ? shares(myCells, r.cells) : [...myRows].some((x) => r.rows.has(x)) || (r.rows.size === 0 && namedIn(r.args, r.stores));
          if (!staleResends.some((r) => r.owner === entry.owner && r.ts < ts && follows(r))) return;
          try {
            await dispatchWithRetry(captured.fn, entry.action, entry.args, transformReplayPatches(patches), entry.result, capturedError, retryDelays,
              () => assertDispatchCurrent(captured), undefined, undefined, entry.locks, undefined, undefined, "args-parity");
          } catch {
            // Its first copy landed; a failed parity copy leaves what the
            // dispatch without it would (a rebind starts its own drain).
          }
        };
        // A row held behind other pages' rows keeps that order on disk (its
        // durable after): the window that adopts it sends those rows first
        // and then it, whatever page held it (103814: the holding page died
        // two ops later, and each adopting host died behind the backlog).
        {
          const here = new Map(entries.map((e) => [e.id, e] as const));
          for (const e of entries) {
            // A dead page's held row (adopted here) follows every row it was held
            // behind, its own page's included; this page's own rows register
            // their holds live (noteHeldBehind), behind other pages' rows only.
            const others = (e.after ?? []).filter((id) => { const t = here.get(id); return !!t && (e.owner !== outboxOwner || t.owner !== e.owner); });
            if (others.length === 0) continue;
            for (const id of others) if (!urgentRows.has(id)) urgentRows.set(id, 0);
            if (!urgentRows.has(e.id)) urgentRows.set(e.id, 1);
          }
          // What an urgent row itself waits on goes first too: the older row on
          // disk that creates a row it writes (waitsOnCreate), and the rows its
          // own after names. Otherwise the pass skips it and the write behind
          // it (103814: the edit waited on the seed's createMany, still on disk).
          const pending = [...urgentRows.keys()].filter((id) => urgentRows.get(id) === 0 && here.has(id));
          while (pending.length > 0) {
            const e = here.get(pending.pop()!)!;
            const deps = [...(e.after ?? []).filter((id) => here.has(id)), ...creatorsOnDisk(e, here)];
            for (const id of deps) if (urgentRows.get(id) !== 0) { urgentRows.set(id, 0); pending.push(id); }
          }
        }
        // The pass does not wait on one row's answer (or its retry after a
        // transient) before the rows behind it: each row is chained on the
        // rows of this pass it shares a record with or follows, and goes when
        // they settle; a row that shares nothing goes now. Rows of one record
        // stay strictly serial, in drain order, and a row whose records are
        // unknown follows every row before it and is followed by every row after. A pass that sat on one unanswered
        // send held every other row, a user's delete and its restore among
        // them, until the page died (RC36 soak 234, 436, 810, 802; 391's
        // head-of-line stall).
        let stopPass = false;
        let passError: { e: unknown } | null = null;
        const running = new Map<string, { p: Promise<void>; ids: ReadonlySet<string> | null }>();
        // The records a row writes, by id: its cells' rows, its locks' records and the ids its args name. Null when
        // none is known: such a row conflicts with every other.
        const recordsOf = (e: OutboxEntry): ReadonlySet<string> | null => {
          const ids = new Set<string>();
          for (const c of knownRows.get(e.id)?.cells ?? cellsOfSend(e.patches, e.locks)) {
            const parts = rowCellOf(c).split("\u0000");
            if (parts[1]) ids.add(parts[1]);
          }
          const lockIds = new Set<string>();
          for (const l of knownRows.get(e.id)?.locks ?? e.locks ?? []) if (l.recordId !== "") lockIds.add(l.recordId);
          // A row with no patch cells (args-only, as docs) names its records in its args, and its locks may cover
          // only some of them (a same-value record plants none: RC37 stream 300086). The positions in its args
          // where its locked ids sit are its record positions; every id at those positions is one of its records.
          // Other arg values are values: a title "b" is not record b.
          if (ids.size === 0 && lockIds.size > 0) for (const id of structuralArgIds(e, lockIds)) ids.add(id);
          for (const id of lockIds) ids.add(id);
          // With nothing else naming its records (a lockless declared delete), its args do.
          if (ids.size === 0) for (const id of argIdsOf(e)) ids.add(id);
          if (ids.size > 0) return ids;
          // A row that names nothing at all (no cells, no locks, no args: an undo a trim emptied, every cell it
          // would restore owned by a later write) writes nothing, so it orders with nothing. It stays a barrier
          // only when its args carry something the engine cannot read as records (RC38 soak 795: an emptied undo
          // held a delete of an unrelated row until its page died). A trim never gives a row its cells back, and
          // this is computed per pass, so a row's records are always those it carries now.
          const args = e.args as unknown;
          const hasArgs = Array.isArray(args) ? args.length > 0 : args !== undefined && args !== null && !(typeof args === "object" && Object.keys(args as object).length === 0);
          return hasArgs ? null : new Set<string>();
        };
        const sendRow = async (entry: OutboxEntry): Promise<void> => {
            // Settled live while an earlier row of this pass was on the wire.
            if (retiredSinceDrainLoad.has(entry.id) || retiredOutboxIds.has(entry.id)) {
              await sendForArgsParity(entry);
              return;
            }
            // Acknowledged already (here, or by a page before): its row only
            // waits to be removed.
            if (ackedOutboxIds.has(entry.id) || entry.acked) {
              await sendForArgsParity(entry);
              onDisk.delete(entry.id);
              await removeRow(capturedRemove, entry.id).catch(() => {});
              return;
            }
            if (inFlightOutboxIds.has(entry.id)) {
              undelivered.add(entry.id);
              return;
            }
            // A row it must follow is undelivered: failed in this pass, or still
            // on disk for another window (or a later pass) to deliver.
            if (entry.after?.some((id) => (undelivered.has(id) || (onDisk.has(id) && !retiredOutboxIds.has(id))) && !forcedOnlyAfter(entry, id))) {
              undelivered.add(entry.id);
              return;
            }
            // A row it writes is created by an older row still on disk that
            // this pass has not delivered (another window's, or one that failed
            // here): the create goes first, so this waits for a later pass.
            if (waitsOnCreate(entry, onDisk)) {
              undelivered.add(entry.id);
              return;
            }
            // Another owner's row may have been delivered and removed by its
            // window since this pass read the outbox: replaying it now would put
            // its value back over writes that landed since.
            if (entry.owner !== outboxOwner && !(await capturedLoad()).some((e) => e.id === entry.id)) {
              onDisk.delete(entry.id);
              return;
            }
            // Overtaken while an earlier row of this pass was on the wire.
            if (overtakenIds.has(entry.id)) {
              noteRefused(entry.id);
              releaseRefusedLocks(entry.action, entry.locks ?? [], undefined, entry.id);
              dropUnsentWriter(entry.id);
              void retireOutboxEntry(entry.id, null);
              return;
            }
            const known = knownRows.get(entry.id);
            // Cells a trim already took out of this row (on disk, perhaps by
            // another window): their locks here settle (823). A trim by another
            // window also took their locks off the disk row, so the locks this
            // window recorded for the row count too.
            settleDroppedLocks(trimmedLocks(known?.cells ?? new Set(), cellsOf(entry.patches), [...(entry.locks ?? []), ...(known?.locks ?? [])]));
            const patchesNow = patchesNowFor(entry.action, entry.id, known?.ts ?? entry.ts, entry.patches, entry.locks, known?.local ?? entry.owner === outboxOwner);
            // A row parked again keeps only the cells no later write owns, so a
            // reload cannot replay what a newer write already delivered.
            const reparked = (row: OutboxEntry): OutboxEntry => {
              const now = patchesNow();
              const patches = now === NOTHING_LEFT ? undefined : now;
              return patches === row.patches ? row : { ...row, patches };
            };
            try {
              assertSupportedOutboxOperationSchema(entry);
              // A dead page's row goes out only while this window still holds
              // its owner's adoption lock: a hidden window gives it back between
              // sends, and the window that takes it sends the rest (F44).
              if (lockManager && entry.owner !== undefined && entry.owner !== outboxOwner && adoptedOwners.get(entry.owner) !== true) {
                undelivered.add(entry.id);
                return;
              }
              if (deliveredByLanding(entry)) {
                onDisk.delete(entry.id);
                void retireOutboxEntry(entry.id, null);
                return;
              }
              // Cross-window write order (RC33 soak 587): an older row of one of
              // this row's cells that another live window wrote and has not sent
              // goes first, so the cell's writes leave in the order they were made
              // whichever window drains first (an offline setTags and later
              // pushTags of the array in other tabs). The hold ends when that row
              // is sent, retired or refused (it leaves the unsent set), when its
              // window dies (its rows go to adoption, which sends in stamp order).
              // A dead page's row never holds it (only a live window's), so a page
              // that is gone and unadopted never strands it (RC29 103814).
              if (heldByOlderElsewhere(entry, known?.ts ?? entry.ts, all, live)) {
                undelivered.add(entry.id);
                return;
              }
              urgentRows.delete(entry.id);
              sendingNow(entry.id, known?.ts ?? entry.ts, entry.locks);
              // A re-send that goes on the wire: its call runs on the server
              // again, whatever the trim left of its patch.
              const now = patchesNow();
              if (!isReceiptActionEnvelope(entry.result) && !dedupedCreateActions.has(entry.action) && now !== NOTHING_LEFT) {
                // The rows it writes again: those its patch still carries after
                // the trim (sweep 100214: a cell trimmed off is not written), and,
                // for an action with a server side effect (not patchOnlyActions),
                // every row its call names, which the side effect runs for again
                // (the stash's hide), through its locks and its args. A
                // patch-only row a trim emptied writes nothing (outbox 103281).
                const patchOnly = patchOnlyActions.has(entry.action);
                const rows = new Set<string>();
                const cells = cellsOf(now ?? undefined);
                for (const c of cells) rows.add(rowCellOf(c));
                if (!patchOnly) for (const l of entry.locks ?? []) { const table = groupCtx.tableMap[l.storeKey]?.table; if (table && l.recordId !== "") rows.add(rowCellOf(`${table}\u0000${l.recordId}\u0000${l.field}`)); }
                staleResends.push({ owner: entry.owner, ts: known?.ts ?? entry.ts, rows, cells, patchOnly, args: patchOnly ? undefined : entry.args, stores: new Set((entry.locks ?? []).map((l) => l.storeKey)) });
              }
              drainOnWire.add(entry.id);
              markSent(entry.id);
              const response = await dispatchWithRetry(
                captured.fn,
                entry.action,
                entry.args,
                transformReplayPatches(entry.patches),
                entry.result,
                capturedError,
                retryDelays,
                () => assertDispatchCurrent(captured),
                () => { markUnsent(entry.id); return true; },
                () => {
                  const now = patchesNow();
                  return now === NOTHING_LEFT ? now : transformReplayPatches(now);
                },
                entry.locks,
                () => !isReceiptActionEnvelope(entry.result) && capturedRemove !== null && outboxRemoveFn === capturedRemove,
                isReceiptActionEnvelope(entry.result) ? undefined : () => ackedOutboxIds.has(entry.id),
              );
              if (isReceiptActionEnvelope(entry.result) || !(capturedRemove !== null && outboxRemoveFn === capturedRemove)) assertDispatchCurrent(captured);
              if (isReceiptActionEnvelope(entry.result)) {
                try {
                  const value = unwrapReceiptActionResponse(entry.result, response);
                  const continuationComplete = applyReceiptAcknowledgement(
                    entry.action,
                    entry.result,
                    value,
                  );
                  if (!continuationComplete) { stopPass = true; return; }
                  resolveReceiptWaiter(entry.id, value);
                } catch (error) {
                  capturedError?.(entry.action, error, entry.args);
                  if (!(error instanceof CommandReceiptRejectedError)) throw error;
                  if (!(await applyReceiptRejection(entry.action, entry.result.localResult, entry.id))) {
                    throw new Error(
                      `Rejected "${entry.action}" receipt could not be reconciled locally`,
                    );
                  }
                  rejectReceiptWaiter(entry.id, error);
                  await removeRow(capturedRemove, entry.id);
                  return;
                }
              } else {
                try {
                  unwrapLegacyReceiptActionResponse(entry.action, response, legacyReceiptActions);
                } catch (error) {
                  capturedError?.(entry.action, error, entry.args);
                  if (!(error instanceof CommandReceiptRejectedError)) throw error;
                  if (!(await applyReceiptRejection(entry.action, entry.result, entry.id))) {
                    throw new Error(
                      `Rejected "${entry.action}" receipt could not be reconciled locally`,
                    );
                  }
                  await removeRow(capturedRemove, entry.id);
                  return;
                }
              }
              // A field write is off disk first (mixed G5): nothing awaited
              // before it. A receipt row (deduplicated by its command id on the
              // server) stays until its acknowledgement has been applied whole,
              // so a malformed one keeps the row for another attempt.
              const receiptRow = isReceiptActionEnvelope(entry.result);
              if (!receiptRow) {
                noteAcked(entry.id);
                await removeRow(capturedRemove, entry.id);
              }
              landLocks(entry.locks, response);
              settleUnsent(entry.id, entry.locks);
              onDisk.delete(entry.id);
              parkedOutboxIds.delete(entry.id);
              parkedCells.delete(entry.id);
              await trimOlderRows(entry.id);
              // A receipt row is not recorded as acknowledged: the server
              // deduplicates its command id, so a later attempt of the same
              // command (its row persisted again) is answered, not sent twice,
              // and its acknowledgement must still be applied.
              if (receiptRow) await removeRow(capturedRemove, entry.id);
            } catch (e) {
              if (e instanceof StaleDispatchBindingError) { stopPass = true; return; }
              assertDispatchCurrent(captured);
              // Refused for good is delivered as far as order goes: nothing
              // will replay it, so nothing need wait for it.
              if (!isPermanentDispatchError(e) || isReceiptActionEnvelope(entry.result)) undelivered.add(entry.id);
              if (!isPermanentDispatchError(e)) markUnsent(entry.id);
              if (e instanceof UnsupportedOutboxOperationSchemaError) {
                capturedError?.(entry.action, e, entry.args);
                // Explicit migration is required. Keep the row intact and do not
                // reinterpret, attempt-count, or dispatch it under this bundle.
                return;
              }
              // Reported via dispatchErrorFn.
              // Receipt-backed writes are terminal ONLY when the server returns a
              // validated rejected receipt (handled above). A thrown "Uncaught",
              // missing-function/version-skew, or auth-transition error does not
              // prove that this exact command was durably rejected. Keep its
              // deduplicated row and waiter even when generic dispatch policy
              // classifies the transport error as permanent.
              if (isReceiptActionEnvelope(entry.result)) {
                if (!countAttempts) return;
                const disposition = outboxFailureDisposition(entry);
                assertDispatchCurrent(captured);
                if (capturedEnqueue) await enqueueOutbox(reputFn(capturedEnqueue), reparked(disposition.entry));
                return;
              }
              // Legacy non-receipt actions still treat a permanent refusal as
              // delivery. Re-driving those forever can only repeat the refusal.
              if (isPermanentDispatchError(e)) {
                noteRefused(entry.id);
                forgetWriter(entry.ts, cellsOf(entry.patches), entry.id);
                releaseRefusedLocks(entry.action, entry.locks ?? [], entry.id);
                rejectReceiptWaiter(entry.id, e);
                await removeRow(capturedRemove, entry.id);
                return;
              }
              if (!countAttempts) return;
              const disposition = outboxFailureDisposition(entry);
              assertDispatchCurrent(captured);
              if (disposition.keep) {
                if (capturedEnqueue) await enqueueOutbox(reputFn(capturedEnqueue), reparked(disposition.entry));
              } else {
                // Given up: settled like a refusal, and reported as one.
                const gaveUp = new OutboxGaveUpError(entry.action, e);
                forgetWriter(entry.ts, cellsOf(entry.patches), entry.id);
                releaseRefusedLocks(entry.action, entry.locks ?? [], entry.id);
                capturedError?.(entry.action, gaveUp, entry.args);
                rejectReceiptWaiter(entry.id, gaveUp);
                await removeRow(capturedRemove, entry.id);
              }
            }
        };
        const schedule = (entry: OutboxEntry) => {
          const mine = recordsOf(entry);
          const before = new Set(entry.after ?? []);
          const waitFor: Promise<void>[] = [];
          for (const [id, t] of running) {
            if (mine === null || t.ids === null || before.has(id) || [...mine].some((x) => t.ids!.has(x))) waitFor.push(t.p);
          }
          // Chained on what it must follow, never awaited here: a row that waits does not hold the rows behind it
          // that follow nothing it does.
          const p = (waitFor.length > 0 ? Promise.all(waitFor) : Promise.resolve())
            .then(() => (stopPass ? undefined : sendRow(entry)))
            .catch((e) => { stopPass = true; passError ??= { e }; })
            .finally(() => { if (running.get(entry.id)?.p === p) running.delete(entry.id); offWire(entry.id); });
          running.set(entry.id, { p, ids: mine });
        };
        // Every row this pass has taken, so a row is scheduled once whatever calls arrive, and a reload never
        // reorders the rows already held.
        const taken = new Set(entries.map((e) => e.id));
        for (const entry of drainOrder(entries)) {
          if (stopPass) break;
          schedule(entry);
        }
        // Rows parked after this pass read the outbox (a live write held behind one of its rows, a dead page's row
        // adopted since): taken in now, chained by the same rule, rather than left for a re-run that comes only when
        // every row of this pass has its answer.
        let intakeP: Promise<void> | null = null;
        let intakeAgain = false;
        const intake = () => {
          if (stopPass) return;
          if (intakeP) { intakeAgain = true; return; }
          intakeP = (async () => {
            do {
              intakeAgain = false;
              const rows = withMemoryRows(await capturedLoad());
              assertDispatchCurrent(captured);
              // Asked again after this load: a window that opened since the pass began is alive, not a dead page.
              live = await liveOutboxOwners(lockManager);
              assertDispatchCurrent(captured);
              // Every row on disk now, deliverable here or not, holds the rows that follow it (waitsOnCreate,
              // after), as at the start of the pass: a live peer's create this page never sends still holds the
              // delete of its row (RC37 stream 300024).
              for (const e of rows) onDisk.add(e.id);
              const fresh = rows.filter((e) => !taken.has(e.id) && deliverableHere(e, live));
              if (fresh.length === 0) continue;
              registerRows(fresh);
              for (const e of fresh) {
                if (e.owner !== undefined && adoptionReleases.has(e.owner)) adoptedRowOwner.set(e.id, e.owner);
                if (e.coalesceKey) { const cur = newestByKey.get(e.coalesceKey); if (!cur || e.ts > cur.ts) newestByKey.set(e.coalesceKey, e); }
              }
              plantAdoptedLocks(fresh.filter((e) => e.owner !== outboxOwner));
              fresh.sort((a, b) => (knownRows.get(a.id)?.ts ?? a.ts) - (knownRows.get(b.id)?.ts ?? b.ts) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
              const add = fresh.filter(admit);
              markParked(add);
              for (const e of add) taken.add(e.id);
              for (const e of drainOrder(add)) {
                if (stopPass) break;
                schedule(e);
              }
            } while (intakeAgain && !stopPass);
          })()
            .catch((e) => { stopPass = true; passError ??= { e }; })
            .finally(() => { intakeP = null; });
        };
        passIntake = intake;
        for (;;) {
          const waits = [...running.values()].map((t) => t.p);
          if (intakeP) waits.push(intakeP);
          if (waits.length === 0) break;
          await Promise.all(waits);
        }
        if (passIntake === intake) passIntake = null;
        if (passError) throw (passError as { e: unknown }).e;
        if (stopPass) return;
        for (const id of [...drainOnWire]) offWire(id);
        // Verify the durable queue after every mutation. The initial snapshot is
        // not sufficient: a failed entry can be re-queued, and a new action can
        // begin enqueueing while this drain is in flight.
        const remaining = withMemoryRows(await capturedLoad());
        assertDispatchCurrent(captured);
        {
          const still = new Set(remaining.map((entry) => entry.id));
          for (const id of knownRows.keys()) if (!still.has(id) && !inFlightOutboxIds.has(id) && !liveSends.has(id)) knownRows.delete(id);
          for (const id of sequencedCells.keys()) if (!knownRows.has(id)) sequencedCells.delete(id);
          releaseBehind();
        }
        // A parked row this drain delivered (or dropped) holds nothing back now.
        if (parkedOutboxIds.size > 0) {
          const still = new Set(remaining.map((entry) => entry.id));
          for (const id of parkedOutboxIds) if (!still.has(id)) parkedOutboxIds.delete(id);
          for (const id of parkedCells.keys()) if (!parkedOutboxIds.has(id)) parkedCells.delete(id);
        }
        if (adoptionReleases.size > 0) releaseAdoptions(new Set(remaining.map((entry) => entry.id)));
        bootOutboxDrained = remaining.length === 0 &&
          pendingOutboxEnqueues === 0 &&
          drainGeneration === outboxGeneration;
      } catch (e) {
        // A binding rotated mid-drain (page-load verification rebind, account
        // switch). Every drain call site is fire-and-forget, so letting this
        // escape becomes an unhandled rejection; the successor binding's own
        // boot drain owns the outbox now, and this pass simply ends.
        if (!(e instanceof StaleDispatchBindingError)) throw e;
      } finally {
        // A pass that stopped before registering the rows still lets the
        // writes waiting on it go (the next pass reads again).
        releaseFirstRead();
        drainOnWire.clear();
        if (drainingEpoch === myEpoch) passIntake = null;
        // A drain a newer binding took over ends quietly: the newer one owns
        // the flag and its own re-run.
        if (drainingEpoch === myEpoch) {
          drainingEpoch = null;
          if (drainAgain) {
            drainAgain = false;
            void drainOutbox(countAttempts);
          }
        }
      }
    }

    // The outbox half of an action: group its patches, park the durable row
    // and fire the dispatch. Returns what the action call returns.
    const enqueueDispatch = (
      key: string,
      flags: ActionFlags,
      actionArgs: any[],
      patches: Patch[],
      finalState: any,
      returnValue: any,
      fieldLocks: ActionFieldLock[],
      outboxId: string,
      after?: readonly string[],
      reverses?: readonly string[],
      writeTs?: number,
      forcedPatches?: readonly Patch[],
    ): any => {
      const isAsyncAct = flags.asyncAct;
      const isReceiptAsyncAct = flags.receipt;
      const grouped =
        patches.length > 0 ? groupPatchesByTable(patches, finalState, groupCtx) : undefined;
      // A forced cell is the user's newest intent for its cell and a durable
      // write, so it is a writer like any other: an older pending write of the
      // cell (an adopted dead page's row included) yields to it (outbox1 35).
      const writes = cellsOfSend(grouped, fieldLocks);
      if (forcedPatches?.length) {
        const forcedCells = cellsOf(groupPatchesByTable([...forcedPatches], finalState, groupCtx));
        if (forcedCells.size > 0) forcedOf.set(outboxId, forcedCells);
      }
      // An element write (pushTag) carries no other write's value of the
      // array, so it supersedes nothing there (note/tag 198). Nor does a forced
      // cell: it restates a value this write did not change, so an undo of the
      // write leaves it out, and a send it overtook would be lost with the undo
      // (RC34 soak 104305).
      const superseded = supersededInFlight(realCellsOf(outboxId, wholeCells(writes, grouped)), after);
      // A forced cell orders nothing behind it: this row's own forced cells
      // hold it behind no other write (sweep@promote-km 162), as a held row's
      // forced cells hold nothing (300284). It still outranks older writes of
      // the cell as a registered writer (noteWriter, laterOwned).
      const holdCells = realCellsOf(outboxId, writes);
      const behindHeld = heldOverlapping(holdCells, elementCellsOf(grouped));
      if (behindHeld.length > 0) after = [...new Set([...(after ?? []), ...behindHeld])];
      if (behindHeld.length > 0) {
        engineStats.heldLiveSends++;
        noteHeldBehind(outboxId, behindHeld);
        // A soak harness may time holds (in ops); nothing in production sets the hook.
        (globalThis as any).__engineHoldHook?.({ ev: "hold", id: outboxId, page: outboxOwner, adopted: behindHeld.some((b) => !knownRows.get(b)?.mine), behind: behindHeld.length });
      }
      if (superseded.length > 0) {
        after = [...new Set([...(after ?? []), ...superseded])];
        reverses = [...new Set([...(reverses ?? []), ...superseded])];
      }
      // A forced cell still follows this page's own held and in-flight writes of its row (a delete, a restore, an
      // edit of the cell), as any write does: sent ahead of them it lands first, its ack trims the newer edit
      // waiting behind them, and they put the row's older value back over it (RC42 soak 101043). It plants no lock
      // (RC23 ruling B). A row that writes only forced cells also follows the rows this window delivers for a dead
      // page (adopted): sent ahead of an adopted delete and restore, its ack trims the adopted twin held behind them
      // and the restore lands the older value (RC42 soak 100679). A row with a real cell never waits on another
      // page's row through a forced cell (sweep@promote-km 162), and a held row's own forced cells hold nothing
      // (heldOverlapping, 300284).
      const ownForced = forcedOf.get(outboxId);
      const forcedOnly = holdCells.size === 0;
      const forcedAfter = ownForced
        ? heldOverlapping(ownForced, elementCellsOf(grouped)).filter((id) => id !== outboxId && (forcedOnly || !!knownRows.get(id)?.mine) && !behindHeld.includes(id))
        : [];
      if (forcedAfter.length > 0) after = [...new Set([...(after ?? []), ...forcedAfter])];
      const usesReceiptEnvelope = isReceiptAsyncAct;
      const returnsPromise = isAsyncAct;
      const dispatchResult: unknown = usesReceiptEnvelope
        ? {
            receiptActionVersion: 1,
            commandId: outboxId,
            ...(returnValue !== undefined ? { localResult: returnValue } : {}),
          } satisfies ReceiptActionEnvelope
        : returnValue;
      // Persist the outbound dispatch *before* firing so it survives a
      // reload mid-flight. Removed only on server acknowledgment; failed
      // dispatches stay queued and re-fire on next hydrate via drainOutbox.
      // Enqueued even when dispatchFn isn't wired yet — drainOutbox picks
      // them up the moment _setDispatch runs.
      const coalesceKey = outboxCoalesceKeyFor(key, actionArgs, coalesceKeys);
      const entry = {
        id: outboxId,
        action: key,
        args: actionArgs,
        patches: grouped,
        result: dispatchResult,
        operationSchemaVersion: CURRENT_OUTBOX_OPERATION_SCHEMA_VERSION,
        // The outbox replays by this index. Strict monotonicity preserves
        // causal call order even when several dependent actions (create →
        // delete, fork → send) are queued in the same millisecond.
        ts: writeTs ?? nextOutboxTimestamp(),
        owner: outboxOwner,
        ...(coalesceKey ? { coalesceKey } : {}),
        ...(fieldLocks.length > 0 ? { locks: fieldLocks } : {}),
        ...(after?.length ? { after: [...after] } : {}),
        // What this row overtakes (settledInOrder's overtakable set), on disk,
        // so an adopting page knows the older rows are covered, as this page
        // does in overtakenIds.
        ...(after?.length && reverses?.length && after.some((id) => reverses!.includes(id) && overtakableSend(id)) ? { overtakes: after.filter((id) => reverses!.includes(id) && overtakableSend(id)) } : {}),
        ...(forcedOf.has(outboxId) ? { forced: [...forcedOf.get(outboxId)!] } : {}),
        ...(forcedAfter.length > 0 ? { forcedAfter: [...forcedAfter] } : {}),
      };
      noteWriter(entry.ts, writes, after, true, outboxId, elementCellsOf(grouped), false, undefined, forcedValues(grouped, forcedOf.get(outboxId)));
      const capturedDispatch = dispatchBinding;
      const capturedError = dispatchErrorFn;
      // The outbox this send's row is parked in (see dispatchWithRetry).
      const capturedOutbox = outboxRemoveFn;
      const sameOutbox = () => capturedOutbox !== null && outboxRemoveFn === capturedOutbox;
      const receiptWaiter = usesReceiptEnvelope ? receiptWaiterFor(outboxId) : null;
      let enqueueCompleted = false;
      // Parked unconditionally — a rewire window (boot, HMR, account
      // switch) can clear the binding while the page stays interactive,
      // and an un-parked action fired in that window would vanish with
      // zero trace.
      const enqueued = outboxEnqueueFn
        ? enqueueOutbox(outboxEnqueueFn, entry).then(() => {
            enqueueCompleted = true;
          })
        : null;
      // Mark handled: consumers below attach their own handlers, but none
      // may exist yet when a storage failure rejects this promise.
      enqueued?.catch(() => {});
      // A held write waits only while its row is durable. A write whose put
      // failed, or has not committed by the storage watchdog's deadline, would
      // die with this page if it waited (mid-idbf 249, 280, 629): it goes out
      // now instead, in main's order, as main sends every write.
      const durable = (): Promise<boolean> => {
        const put = enqueued;
        if (!put) return Promise.resolve(false);
        if (enqueueCompleted) return Promise.resolve(true);
        return new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), watchdogMs);
          put.then(() => { clearTimeout(timer); resolve(true); }, () => { clearTimeout(timer); resolve(false); });
        });
      };
      // Held while that is decided: unsent, its locks behind the older rows,
      // as when parked (send() releases both if it goes out).
      const heldUnlessLost = (): Promise<boolean> => {
        unsentSends.add(outboxId);
        markBehind(outboxId, entry.ts, fieldLocks);
        return durable().then((kept) => {
          if (kept) return false;
          // Sent early, past the rows it was held behind: it supersedes the
          // older rows of its cells now, as its ack would, so a later drain
          // never lands their older values over it if this page dies before
          // the ack (idbf promote-km 326: an undo sent early, then the older
          // held setTags landing after it).
          const me = knownRows.get(outboxId);
          if (me) void trimRowsOlderThan(me).catch(() => {});
          return true;
        });
      };
      if (enqueued) knownRows.set(outboxId, { id: outboxId, ts: entry.ts, local: true, mine: true, cells: writes, enqueued, patches: grouped, locks: fieldLocks });
      if (!dispatchBinding && enqueued) unsentSends.add(outboxId);
      markBehind(outboxId, entry.ts, fieldLocks);
      if (capturedDispatch) {
        let markLiveSent: () => void = () => {};
        const liveSent = new Promise<void>((resolve) => { markLiveSent = resolve; });
        const send = () => {
          markLiveSent();
          if (unsentSends.delete(outboxId)) releaseBehind();
          // A send that goes out with no durable row (its put failed, or has not committed by the storage watchdog's
          // deadline) supersedes the older rows of its cells on disk at once, as its ack would: nothing will re-send
          // it, so if its page dies before the ack, a later drain must not land their older values over it. Cells
          // only; a row keeps the cells this send does not write. Only the trim waits on the put; the send does not
          // (RC36: (b) sends more writes past the hold that gave RC27's early send this trim).
          void durable().then((kept) => {
            if (kept) return;
            const me = knownRows.get(outboxId);
            if (me) void trimRowsOlderThan(me).catch(() => {});
          });
          markSent(outboxId);
          return dispatchWithRetry(
          capturedDispatch.fn,
          key,
          actionArgs,
          grouped,
          dispatchResult,
          capturedError,
          retryDelays,
          () => assertDispatchCurrent(capturedDispatch),
          () => {
            const live = liveSends.get(outboxId);
            if (live?.overtaken) return false;
            if (live) live.retrying = true;
            markUnsent(outboxId);
            return true;
          },
          patchesNowFor(key, outboxId, entry.ts, grouped, fieldLocks),
          fieldLocks,
          sameOutbox,
          usesReceiptEnvelope ? undefined : () => ackedOutboxIds.has(outboxId),
          );
        };
        // Live sends are not ordered by themselves: a write retrying after a
        // transient error can land after a later call's send. A call that
        // names what it must follow waits for it, and parks behind it when
        // it is parked, so the drain delivers both in ts order.
        // A send held this way is itself waited for by the sends that
        // follow it, so the order holds down a chain of followers.
        // While the first drain is still reading the rows earlier pages left,
        // wait for it: then go behind any of them this write overlaps (parked,
        // so the drain sends them in order), or out as usual.
        const pendingRead = firstRead;
        // Parked behind `behind`: the drain sends it after them, and holds it while one of them is undelivered (its
        // durable `after`).
        const parkBehind = (behind: readonly string[]): Promise<boolean> => {
          noteHeldBehind(outboxId, behind);
          trimHeldRow(outboxId, entry as OutboxEntry);
          const next = [...new Set([...(entry.after ?? []), ...behind])];
          (entry as OutboxEntry).after = next;
          liveAfter.set(outboxId, next);
          for (const c of writes) for (const w of cellWriters.get(c) ?? []) if (w.id === outboxId) w.after = next;
          if (outboxEnqueueFn) void enqueueOutbox(outboxEnqueueFn, { ...entry }).catch(() => {});
          return heldUnlessLost();
        };
        // A delete waits for every older create of a row it removes that is still on disk and that this page does not
        // know has landed (no ack seen, no server push of the row), whichever page made it: its own, an adopted dead
        // page's (an ack unseen included) or a live peer's unsent offline one. Sent first, the delete removes nothing,
        // and the create then brings the row back (RC35 m30soak 300145, 300036, 300026; main sends such creates
        // first). The display shows the row deleted at once; only the send waits.
        // A delete of a row this page holds plants an exclude lock. One of a row it only knows by id (another page's
        // unsent create, which it never received) plants no lock at all, so a declared delete action (deleteActions)
        // also waits on the creates its args name (RC35 m30soak 300026: 16 of a per-row delMany's 21 deletes were
        // lockless).
        const deleted = deletedRowsOf(fieldLocks);
        // A declared delete names its rows in its args (a delete of a row the page knows only by id plants no lock).
        const named: ReadonlySet<string> = deleteActions.has(key) ? argIdsOf(entry as OutboxEntry) : new Set();
        // Decided now, without awaiting anything where it can: (1) an older create of a row it removes already known to
        // be pending (the last outbox read, or a row this page registered) parks it behind that create; (2) with none
        // known, a delete of rows the server confirmed to this page fires at once, as any write does (a delete held
        // behind a read was lost when its page died during it: RC35 rc35s4 soak 300118); (3) only a delete of a row the
        // server never confirmed here (a local stub, a row known through another page's create, or one named only by
        // its args) reads the outbox first, and parks if that read finds a create.
        const deleting = deleted.size > 0 || named.size > 0;
        const knownCreators = deleting ? createsAmong(knownOutboxRows(), deleted, named, { ts: entry.ts, id: outboxId }) : [];
        // Branch 3 only for a row the store holds that the server never confirmed to this page (a local or another
        // page's optimistic row, as in 300026). A row the store does not hold at all (a delete naming an id this page
        // never saw, as in 300032) has no client create visible here, so it goes at once (jx70wn8 2026-12-02).
        const heldUnconfirmed = fieldLocks.some((l) => l.membership === "exclude" && l.recordId !== "" && !rowConfirmed(l.storeKey, l.recordId) && !ackedCreateRows.has(`${l.storeKey}\u0000${l.recordId}`));
        const createsFirst = deleting && knownCreators.length === 0 && heldUnconfirmed && outboxLoadFn
          ? Promise.resolve(pendingRead).then(() => olderCreatesOf(deleted, named, { ts: entry.ts, id: outboxId }))
          : null;
        const ordinary = () => pendingRead
          ? pendingRead.then(() => {
              // Only this page's rows made before it, and earlier pages' rows: the read parks this page's own rows
              // that reached disk while it ran (markParked), and the writes made during it waited for it together,
              // so each found every other held. Parked behind the newer ones too, they named each other in `after`
              // and none was ever sent (codecast tabActionOutbox.guard, RC41 to RC44).
              const behind = heldOverlapping(holdCells, elementCellsOf(grouped)).filter((id) => id !== outboxId && madeBefore(id, entry.ts, outboxId));
              if (behind.length > 0) return parkBehind(behind);
              const inOrder = settledInOrder(after, reverses);
              return inOrder ? inOrder.then((ok) => ok || heldUnlessLost()) : true;
            })
          : settledInOrder(after, reverses)?.then((ok) => ok || heldUnlessLost());
        // The usual order is decided now, as for any write; a delete then also waits for the creates it must follow.
        // Branch 1 when every creator is a live send of this page: the delete waits for them here, held as parkBehind
        // holds it (its row durable with after = the creators, so a page that dies first leaves it to the adopter
        // unchanged), and goes out live the moment they all land, with nothing awaited between their answers and its
        // send. Parked for the drain instead, it stalled behind whatever the drain was awaiting and died with its page
        // (RC35 391 6n.n). A creator that is not a live send here (another page's row, one parked) parks it as before.
        const liveCreators = knownCreators.map((id) => liveSends.get(id));
        const waitsLive = knownCreators.length > 0 && liveCreators.every((s) => !!s);
        const createsLanded = (): Promise<boolean> => {
          noteHeldBehind(outboxId, knownCreators);
          const next = [...new Set([...(entry.after ?? []), ...knownCreators])];
          (entry as OutboxEntry).after = next;
          liveAfter.set(outboxId, next);
          for (const c of writes) for (const w of cellWriters.get(c) ?? []) if (w.id === outboxId) w.after = next;
          if (outboxEnqueueFn) void enqueueOutbox(outboxEnqueueFn, { ...entry }).catch(() => {});
          return heldUnlessLost().then((early) => early || Promise.all(liveCreators.map((s) => s!.settled)).then((rs) => rs.every((r) => r === "ok")));
        };
        const usual = knownCreators.length > 0 ? (waitsLive ? createsLanded() : parkBehind(knownCreators)) : ordinary();
        const waiting = createsFirst
          ? createsFirst.then((creators) => (creators.length > 0 ? parkBehind(creators) : (usual ?? true)), () => usual ?? true)
          : usual;
        const dispatchNow = () => {
          if (!waiting) return send();
          return waiting.then((inOrder) => {
            const live = liveSends.get(outboxId);
            if (live) live.waiting = false;
            if (!inOrder) throw new DispatchHeldError(key);
            return send();
          });
        };
        // Dispatch fires IMMEDIATELY — the durable enqueue runs in
        // parallel. The outbox is a crash-recovery journal, not a gate:
        // slow or wedged storage degrades durability (surfaced by the
        // enqueue watchdog) but must never delay or strand delivery. The
        // ack-vs-commit race is settled by retireOutboxEntry, which waits
        // for the enqueue before deleting the row; a crash in that window
        // merely replays a command the server dedups (client id for
        // content writes, commandId for receipt actions, LWW for patches).
        inFlightOutboxIds.add(outboxId);
        const dispatched = dispatchNow();
        // Released only after the handlers below have recorded the send's
        // fate (retired, parked): a drain landing in between would find the
        // row in neither set and send it again. Handlers on one promise run
        // in the order they were attached, so each branch attaches this last.
        const releaseInFlight = () => {
          inFlightOutboxIds.delete(outboxId);
        };
        const settled = dispatched.then(
          () => "ok" as const,
          (e) => {
            if (isPermanentDispatchError(e)) return "refused" as const;
            if (e instanceof DispatchOvertakenError) {
              // Its write never landed. While the send that overtook it holds
              // the cell this only records that; if that send was refused and
              // rolled back to this one's lock, it rolls this one back too,
              // and its history with it.
              releaseRefusedLocks(key, fieldLocks, undefined, outboxId);
              return "ok" as const;
            }
            // Without an outbox row nothing will replay it, so nothing waits on it.
            if (!enqueued) return "ok" as const;
            markUnsent(outboxId);
            parkedOutboxIds.add(outboxId);
            if (writes.size > 0) parkedCells.set(outboxId, writes);
            // Held behind a parked write: the drain sends both, in order.
            if (e instanceof DispatchHeldError) {
              // It never went out: no echo can be its own until it does.
              unsentSends.add(outboxId);
              markBehind(outboxId, entry.ts, fieldLocks);
              void enqueued.then(() => {
                if (dispatchBinding) void drainOutbox(false);
              }, () => {});
            }
            return "parked" as const;
          },
        );
        liveSends.set(outboxId, { settled, retrying: false, waiting: !!waiting, sent: liveSent, createWait: waitsLive, overtaken: false, receipt: usesReceiptEnvelope, writes, action: key, membership: fieldLocks.some((l) => !!l.membership) });
        void settled.then(markLiveSent, markLiveSent);
        void settled.then((r) => {
          liveSends.delete(outboxId);
          // A parked row keeps its after here until it is off disk; one that settled holds nothing back.
          if (r !== "parked") liveAfter.delete(outboxId);
          for (const old of liveAfter.keys()) { if (liveAfter.size <= 4096) break; liveAfter.delete(old); }
          releaseBehind();
        });
        const enqueueDurable = () =>
          enqueued ? enqueued.then(() => true, () => false) : Promise.resolve(false);
        if (usesReceiptEnvelope && receiptWaiter) {
          void dispatched.then(async (response) => {
            assertDispatchCurrent(capturedDispatch);
            let completed = false;
            try {
              const value = unwrapReceiptActionResponse(
                dispatchResult as ReceiptActionEnvelope,
                response,
              );
              const continuationComplete = applyReceiptAcknowledgement(
                key,
                dispatchResult as ReceiptActionEnvelope,
                value,
              );
              if (!continuationComplete) return;
              resolveReceiptWaiter(outboxId, value);
              completed = true;
            } catch (error) {
              capturedError?.(key, error, actionArgs);
              if (error instanceof CommandReceiptRejectedError) {
                const reconciled = await applyReceiptRejection(
                  key,
                  (dispatchResult as ReceiptActionEnvelope).localResult,
                  outboxId,
                );
                if (reconciled) {
                  completed = true;
                  rejectReceiptWaiter(outboxId, error);
                }
              } else if (!(await enqueueDurable())) {
                // Without a committed outbox row there is no future replay
                // that can resolve an ambiguous response.
                rejectReceiptWaiter(outboxId, error);
              }
            }
            // Acknowledgement (including its allowlisted continuation) or
            // a durable rejection is complete. A malformed response or an
            // unavailable continuation runtime is ambiguous, so retain the
            // deduplicated command for a later replay.
            if (completed) {
              landLocks(fieldLocks, response);
              settleUnsent(outboxId, fieldLocks);
              await trimOlderRows(outboxId);
              await retireOutboxEntry(outboxId, enqueued);
              void drainOutbox(false);
            }
          }, async (error) => {
            let current = true;
            try {
              assertDispatchCurrent(capturedDispatch);
            } catch {
              current = false;
            }
            // With a durable row, ALL thrown receipt errors are ambiguous.
            // Only a validated rejected receipt is terminal; the durable
            // command row owns version-skew, auth-transition, and
            // transport recovery too.
            if (await enqueueDurable()) {
              if (!current && dispatchBinding) void drainOutbox(false);
              return;
            }
            // Durability itself failed (or no outbox was installed). The
            // command cannot honestly remain pending.
            rejectReceiptWaiter(outboxId, error);
          }).catch((error) => {
            if (error instanceof StaleDispatchBindingError) {
              if (enqueueCompleted) {
                if (dispatchBinding) void drainOutbox(false);
              } else {
                rejectReceiptWaiter(outboxId, error);
              }
              return;
            }
            // A removal/storage error after acknowledgement leaves the
            // receipt row replayable. The waiter may already be resolved;
            // never reinterpret this as a domain rejection.
            capturedError?.(key, error, actionArgs);
          });
          dispatched.then(releaseInFlight, releaseInFlight);
          return receiptWaiter.promise;
        }
        const promise = dispatched.then(async (r) => {
          // Delivered: its row goes, though dispatch was rebound meanwhile,
          // as long as that row's outbox is still the one bound (F33).
          if (!sameOutbox()) assertDispatchCurrent(capturedDispatch);
          noteAcked(outboxId);
          // The row leaves disk now, before anything else this delivery
          // awaits: a page killed after the acknowledgement must not leave a
          // sendable row behind, which a window on an older build (it does not
          // read `acked`) would send again over newer writes (mixed G5). The
          // wait is only for the row's own write, so the delete cannot lose
          // the race with it.
          const removeNow = outboxRemoveFn;
          if (removeNow) void (enqueued ? enqueued.catch(() => {}) : Promise.resolve()).then(() => removeRow(removeNow, outboxId)).catch(() => {});
          landLocks(fieldLocks, r);
          settleUnsent(outboxId, fieldLocks);
          await trimOlderRows(outboxId);
          await retireOutboxEntry(outboxId, enqueued);
          void drainOutbox(false);
          return r;
        }, async (e) => {
          if (e instanceof StaleDispatchBindingError) throw e;
          // The server's answer stands though dispatch was rebound meanwhile
          // (offline and back), as long as this row's outbox is still the one
          // bound (as for a success, F33): a refusal skipped here left its
          // locks standing over a row the refused create took (mixed G4).
          if (!sameOutbox()) assertDispatchCurrent(capturedDispatch);
          // Permanent rejection: the server answered and said no — remove
          // the parked copy so the drain loops don't re-litigate it forever,
          // and lift the locks it planted so the refused value stops
          // standing over the server's.
          if (isPermanentDispatchError(e)) {
            noteRefused(outboxId);
            forgetWriter(entry.ts, writes, outboxId);
            releaseRefusedLocks(key, fieldLocks, outboxId);
            await retireOutboxEntry(outboxId, enqueued);
            void drainOutbox(false);
          }
          // Its reversal is already on the server: a replay of this row would
          // land after it and undo the undo, so the row goes.
          if (e instanceof DispatchOvertakenError) {
            noteRefused(outboxId);
            dropUnsentWriter(outboxId);
            await retireOutboxEntry(outboxId, enqueued);
            void drainOutbox(false);
          }
          throw e;
        });
        dispatched.then(releaseInFlight, releaseInFlight);
        if (returnsPromise) return promise;
        promise.catch(() => {});
      } else {
        // No live binding (boot, HMR rewire, account-switch window): the
        // entry is only "parked" after its enqueue promise fulfills.
        // `_setDispatch` can race that commit, so every successful enqueue
        // also rechecks for a newly-installed binding.
        // It is parked for ordering at once: a send made after the binding
        // returns, before the drain has loaded this row, follows it the way
        // it follows a row a failed live send parked, so the drain delivers
        // both in ts order. The drain's end (or a failed enqueue) clears it.
        if (enqueued) {
          parkedOutboxIds.add(outboxId);
          if (writes.size > 0) parkedCells.set(outboxId, writes);
          enqueued.catch(() => {
            parkedOutboxIds.delete(outboxId);
            parkedCells.delete(outboxId);
          });
        }
        console.warn(`[sync] dispatch not wired; ${enqueued ? `enqueueing "${key}" for later delivery` : `"${key}" was dropped (no outbox)`}`);
        // An asyncAction promises its caller the server result. Returning
        // the raw returnValue here (historically undefined) made callers'
        // `.then(...)` throw synchronously — a create flow lost its error
        // handler that way and could vanish with no toast and no discard.
        // Reject honestly instead: the caller's catch runs now; a parked
        // entry still delivers via drainOutbox.
        if (returnsPromise) {
          if (usesReceiptEnvelope && receiptWaiter && enqueued) {
            void enqueued.then(
              () => {
                // Wiring can race the IndexedDB commit: its boot drain may
                // have loaded an empty outbox a moment before this row
                // became visible. Recheck immediately once durability is
                // confirmed so the caller does not wait for a heartbeat.
                if (dispatchBinding) void drainOutbox(false);
              },
              (error) => {
                rejectReceiptWaiter(outboxId, error);
              },
            );
            return receiptWaiter.promise;
          }
          if (usesReceiptEnvelope) {
            rejectReceiptWaiter(
              outboxId,
              new DispatchNotWiredError(key, false),
            );
            return receiptWaiter?.promise;
          }
          if (enqueued) {
            return enqueued.then(() => {
              if (dispatchBinding) void drainOutbox(false);
              throw new DispatchNotWiredError(key, true);
            });
          }
          return Promise.reject(new DispatchNotWiredError(key, false));
        }
        if (enqueued) {
          void enqueued.then(
            () => {
              if (dispatchBinding) void drainOutbox(false);
            },
            (error) => {
              capturedError?.(key, error, actionArgs);
              if (!capturedError) {
                console.error(`[local-first] failed to park "${key}"`, error);
              }
            },
          );
        }
      }
      return returnValue;
    };

    // One action call, end to end: run the recipe on a draft, plant pending
    // locks, police the view, commit, persist, tee, and hand the outbox half
    // to enqueueDispatch. Every write path shares it: a wrapped creator, and
    // an undo replay, which supplies its own recipe under a target's name.
    const runAction = (
      key: string,
      flags: ActionFlags,
      recipe: (draft: any) => unknown,
      actionArgs: any[],
      opts?: RunActionOpts,
    ): any => {
      const isAct = flags.act;
      const isAsyncAct = flags.asyncAct;
      {
        const state = get();
        let returnValue: any;
        const effects: Array<() => void> = [];
        commitEffectFrames.push(effects);
        let nextState: any;
        let patches: Patch[];
        const fieldWrites: FieldWrite[] = [];
        try {
          const run = () => mutativeCreate(
            state,
            (draft: any) => {
              returnValue = recipe(isAct || isAsyncAct ? watchFieldWrites(draft, watchedCollections, (w) => fieldWrites.push(w)) : draft);
            },
            { enablePatches: { pathAsArray: true } }
          );
          [nextState, patches] = isAct || isAsyncAct ? run() : withServerRows(noteConfirmedRows, run);
        } finally {
          commitEffectFrames.pop();
        }
        if (process.env.NODE_ENV !== "production") {
          const revoked = revokedDraftPaths(state, nextState);
          if (revoked.length > 0) {
            throw new TypeError(
              `[local-first] ${key} committed a revoked draft at ${revoked.slice(0, 5).join(", ")}: ` +
                `a frozen value held a draft, which the commit cannot finalize. Build it from plain state and freeze it with freezeTable.`,
            );
          }
        }
        if (largeKeys.length > 0) {
          // A large key is held sharded: put anything written flat back in
          // its buckets, and hand every consumer the paths a flat key would
          // have produced.
          nextState = normalizeLarge(state, nextState);
          patches = toLogicalPatches(patches, state, nextState, isLarge);
        }
        if (opts?.vet && !opts.vet({ state, nextState, patches })) return undefined;
        // A same-value write of a cell whose shown value is not the server's
        // word (a pending lock, adopted or hydrated, or a relayed held write)
        // is the user's intent: it goes on as a write of that value, so it
        // plants its lock and is sent (soak 100230, 377, 101914, RC22 audit).
        // Without one, the shown value is the server's and the write is a no-op.
        // A user's own edit only: never the undo machinery's replay of an
        // inverse, whose writes restore rows (soak 526: a restore's write of
        // an acked value went out again and landed over a newer one).
        const forcedPatches: Patch[] = [];
        // Same-value edits that stay no-ops here: never sent or locked, but
        // tee'd as writes of the cell, so every window takes them as a newer
        // writer and an older pending write (a peer's forced cell) yields to
        // them (RC23, 459).
        const noopPatches: Patch[] = [];
        if ((isAct || isAsyncAct) && fieldWrites.length > 0 && key !== platformConfig.undo?.replayAction) {
          const changed = new Set(patches.map((p) => (Array.isArray(p.path) ? p.path.slice(0, 3) : [p.path]).join("\u0000")));
          const seen = new Set<string>();
          for (const w of fieldWrites) {
            const cell = `${w.storeKey}\u0000${w.recordId}\u0000${w.field}`;
            if (seen.has(cell) || changed.has(cell)) continue;
            seen.add(cell);
            const row = rowOf(nextState[w.storeKey], w.recordId) as Record<string, unknown> | undefined;
            if (!row || !sameValue(row[w.field], w.value)) continue;
            const key = `${w.storeKey}:${w.recordId}:${w.field}`;
            // Not the server's word: a lock or a relayed held write on the cell,
            // an undelivered row that writes it (an adopted or earlier page's
            // row this page registered, shown or not: 377), or a row this page
            // has had no push of since it booted (shown from the shared cache,
            // which may hold a dead page's value).
            const table = groupCtx.tableMap[w.storeKey]?.table;
            const wcell = `${table}\u0000${w.recordId}\u0000${w.field}`;
            const undelivered = (id: string) => !ackedOutboxIds.has(id) && !retiredOutboxIds.has(id);
            // An undelivered row writing the cell: registered by a drain, or on
            // disk since boot (an earlier page's, not drained yet). Before the
            // boot read returns, the page cannot know there is none.
            const pendingWriter = !!table && (!floorKnown || (cellWriters.get(wcell) ?? []).some((x) => x.id !== undefined && undelivered(x.id)) || [...(bootDiskCells.get(wcell) ?? [])].some(undelivered));
            // Or a peer's write of the cell in flight. A forced cell is a
            // durable write that plants no lock (RC23).
            const held = lockOf(state, w.storeKey, w.recordId, key) !== undefined || relayedBase.has(key) || pendingWriter || !!peerPending.get(`${w.storeKey}\u0000${w.recordId}`)?.has(w.field) || !rowConfirmed(w.storeKey, w.recordId);
            // The server's word, and the user wrote it again: still the user's
            // intent, sent as a forced cell (rule (b), soak 104427), so it wins
            // over another device's change the page has not seen yet, as the
            // later write does on main. A forced cell plants no lock and never
            // outranks a newer intent (RC23), so a replay of it cannot land
            // over a newer write.
            // Only an edit of a row that was there before the action: a create
            // or a restore writes the row whole, and is never forced (526).
            if (!held && forceSameValue && rowOf((state as any)[w.storeKey], w.recordId) !== undefined) {
              const forced: Patch = { op: "replace", path: [w.storeKey, w.recordId, w.field], value: w.value };
              forcedPatches.push(forced);
              patches = [...patches, forced];
              continue;
            }
            if (!held) {
              noopPatches.push({ op: "replace", path: [w.storeKey, w.recordId, w.field], value: w.value });
              continue;
            }
            const forced: Patch = { op: "replace", path: [w.storeKey, w.recordId, w.field], value: w.value };
            forcedPatches.push(forced);
            patches = [...patches, forced];
          }
        }

        // Auto-generate pending entries for synced collections so local-first
        // writes are protected from server sync overwrites.
        let finalState = nextState;
        let finalPatches: Patch[] = patches;
        let fieldLocks: ActionFieldLock[] = [];
        if (isAct || isAsyncAct) {
          const shape = { kindOf: syncKindOf, rowKeyOf: syncRowKeyOf, prevState: state, nextState, relayedBaseOf: (k: string) => relayedBase.get(k) };
          // A forced cell plants no lock, so none is persisted, mirrored or
          // relayed (RC23).
          const lockPatches = forcedPatches.length > 0 ? patches.filter((p) => !forcedPatches.includes(p)) : patches;
          const newPending = generateAutoPending(
            lockPatches,
            nextState.pending ?? {},
            flatProtected,
            hideAckFields,
            maps.isUnprotectedField,
            shape,
          );
          if (newPending) {
            fieldLocks = collectActionFieldLocks(state.pending ?? {}, newPending, state, syncRowKeyOf);
            finalState = { ...nextState, pending: newPending };
            // Synthetic patch so IDB persists the updated pending
            finalPatches = [...patches, { op: "replace" as const, path: ["pending"] as (string | number)[], value: newPending }];
          }
          if (largeKeys.length > 0) {
            const planted = plantShardLocks(
              generateAutoPending(lockPatches, {}, largeProtected, hideAckFields, maps.isUnprotectedField, shape),
              state,
              finalState,
            );
            if (planted) {
              if (finalState === nextState) finalState = { ...nextState };
              finalState[SHARD_PENDING_KEY] = planted.shardPending;
              if (finalPatches === patches) finalPatches = [...patches];
              finalPatches.push(...planted.patches);
              fieldLocks = [...fieldLocks, ...planted.locks];
            }
          }
        }

        if (largeKeys.length > 0 && finalState.pending !== state.pending && finalState.pending) {
          // A lock of a large key written into the flat map by hand (an
          // unmigrated writer) moves to shardPending, where sync reads it.
          const moved = moveStrayLocks(finalState.pending);
          if (moved) {
            // A lock this action planted on the same cell wins, as the
            // planted lock overwrites a hand-written one on a flat key.
            for (const [key, entry] of Object.entries(moved.locks)) {
              const { store, id } = lockRowId(key, entry);
              const [s, b] = shardPos(id);
              if (finalState[SHARD_PENDING_KEY]?.[store]?.[s]?.[b]?.[key] !== state[SHARD_PENDING_KEY]?.[store]?.[s]?.[b]?.[key]) delete moved.locks[key];
            }
            const planted = plantShardLocks(moved.locks, state, finalState);
            finalState = { ...finalState, pending: moved.pending, ...(planted ? { [SHARD_PENDING_KEY]: planted.shardPending } : {}) };
            if ((isAct || isAsyncAct) && planted) {
              // A refusal lifts these from their shard home, with the prior lock
              // that home held; one entry per key.
              const byKey = new Map<string, ActionFieldLock>();
              for (const lock of [...fieldLocks, ...planted.locks]) {
                byKey.delete(lock.key);
                byKey.set(lock.key, lock);
              }
              fieldLocks = [...byKey.values()];
            }
            finalPatches = [
              ...finalPatches.filter((p) => p.path[0] !== "pending"),
              { op: "replace" as const, path: ["pending"], value: moved.pending },
              ...(planted?.patches ?? []),
            ];
          }
        }

        // A removed row comes back from its lock's prior on a refusal: a cell
        // there showing another window's unconfirmed write (a relay named it
        // held) comes back as the server's value, or the row loses its version
        // so the next push repairs it (F45).
        if (relayedBase.size > 0) fieldLocks = fieldLocks.map(serverPriorOf);
        for (const l of fieldLocks) if (l.lock !== undefined) pageLocks.add(l.lock);

        // View-motion guard: an undeclared change of the visible view is
        // reverted before it ever renders.
        if (viewGuard) {
          const viewChanges = viewGuard.fields
            .filter((f) => (state as any)[f] !== (finalState as any)[f])
            .map((f) => ({ field: f, from: (state as any)[f] ?? null, to: (finalState as any)[f] ?? null }));
          const revertFields = viewGuard.audit(viewChanges, key);
          if (revertFields.length > 0) {
            const reverted: Record<string, any> = {};
            for (const f of revertFields) reverted[f] = (state as any)[f];
            finalState = { ...finalState, ...reverted };
            finalPatches = finalPatches.filter((p) => !revertFields.includes(String(p.path[0])));
          }
        }

        set(finalState, true);
        runCommitEffects(key, effects);
        if (!isAct && !isAsyncAct) {
          checkOrphanedLocks();
          // A push that shows a peer's written value is its echo: no longer pending.
          for (const [store, id] of pushedRows.splice(0)) {
            const cells = peerPending.get(`${store}\u0000${id}`);
            const row = rowOf(finalState[store], id) as Record<string, unknown> | undefined;
            if (!cells || !row) continue;
            for (const [f, v] of cells) if (sameValue(row[f], v)) cells.delete(f);
            if (cells.size === 0) peerPending.delete(`${store}\u0000${id}`);
          }
        }

        // The write's outbox stamp, taken now so the replication tees carry it:
        // a window that receives the write moves its own stamps past it, so
        // its later writes sort after this one on disk too (F8 stream order).
        const writeTs = isAct || isAsyncAct ? nextOutboxTimestamp() : undefined;
        if (idbWriteFn && (finalPatches.length > 0 || noopPatches.length > 0)) {
          // Synchronous: the storage engine's bulk writes don't block the main
          // thread, and deferring via requestIdleCallback can lose writes if the
          // user reloads before idle (e.g. gesture → reload race).
          // A host's write-through is its replication tee: no-op same-value
          // edits ride it too, so followers take them as newer writes (RC23).
          void Promise.resolve(idbWriteFn(noopPatches.length > 0 ? [...finalPatches, ...noopPatches] : finalPatches, finalState, isAct || isAsyncAct || flags.receipt ? { action: key, ...(writeTs !== undefined ? { ts: writeTs } : {}), ...(forcedPatches.length + noopPatches.length > 0 ? { unlocked: [...forcedPatches, ...noopPatches].map((p) => ({ storeKey: String(p.path[0]), recordId: String(p.path[1]), field: String(p.path[2]) })) } : {}) } : undefined)).catch((error) => {
            console.error(`[local-first] failed to persist state (action=${key})`, error);
          });
        }

        if ((isAct || isAsyncAct) && actionTeeFn && (finalPatches.length > 0 || noopPatches.length > 0)) {
          try {
            const unlocked = [...forcedPatches, ...noopPatches].map((p) => ({ storeKey: String(p.path[0]), recordId: String(p.path[1]), field: String(p.path[2]) }));
            actionTeeFn(key, noopPatches.length > 0 ? [...finalPatches, ...noopPatches] : finalPatches, finalState, { ...(writeTs !== undefined ? { ts: writeTs } : {}), ...(fieldLocks.length > 0 ? { locks: fieldLocks } : {}), ...(unlocked.length > 0 ? { unlocked } : {}) });
          } catch (error) {
            console.error(`[local-first] replication tee failed (action=${key})`, error);
          }
        }

        // A same-value edit that stays a no-op restates the server's value of
        // its cell: that value has landed, so it supersedes every older row of
        // the cell on disk this page has not registered (a dead page's forced
        // row, unsent: nt fresh-km-pr 101171), as an ack of a write of it
        // would. Without this, a later drain lands such a row over the user's
        // newer intent.
        if ((isAct || isAsyncAct) && noopPatches.length > 0) {
          const grouped = groupPatchesByTable([...noopPatches], finalState, groupCtx);
          const cells = cellsOf(grouped);
          if (cells.size > 0) void trimRowsOlderThan({ ts: writeTs ?? nextOutboxTimestamp(), local: true, mine: true, cells, enqueued: null, patches: grouped }).catch(() => {});
        }

        if (isAct || isAsyncAct) {
          const outboxId = newOutboxId();
          const result = enqueueDispatch(key, flags, actionArgs, patches, finalState, returnValue, fieldLocks, outboxId, opts?.after, opts?.reverses, writeTs, forcedPatches);
          // After the dispatch is on its way, and never able to stop it: the
          // undo capture runs app code (a spec's label, inverse, confirm,
          // spell), and a bug there must cost the history its entry, never
          // the committed write its delivery.
          try {
            opts?.onCommitted?.({ state, finalState, patches, outboxId, returnValue });
          } catch (error) {
            console.error(`[undo] capture failed (action=${key}); nothing recorded`, error);
          }
          return result;
        }
        return returnValue;
      }
    };

    const moveStrayLocks = (pending: Record<string, PendingEntry>) => {
      let rest: Record<string, PendingEntry> | null = null;
      const locks: Record<string, PendingEntry> = {};
      for (const key in pending) {
        if (!isLarge(key.slice(0, key.indexOf(":")))) continue;
        rest ??= { ...pending };
        locks[key] = pending[key]!;
        delete rest[key];
      }
      return rest ? { pending: rest, locks } : null;
    };

    // The locks an action plants on large keys go to state.shardPending, each
    // in the bucket of its row; only touched buckets copy. The field locks it
    // collects (for a refusal's rollback) diff the buckets the action changed,
    // so locks its own body wrote count too.
    const plantShardLocks = (
      planted: Record<string, PendingEntry> | null,
      prevState: any,
      nextState: any,
    ): { shardPending: Record<string, Sharded<PendingEntry>>; patches: Patch[]; locks: ActionFieldLock[] } | null => {
      const prevSp = prevState[SHARD_PENDING_KEY] as Record<string, Sharded<PendingEntry>> | undefined;
      const nextSp = nextState[SHARD_PENDING_KEY] as Record<string, Sharded<PendingEntry>> | undefined;
      if (!planted && nextSp === prevSp) return null;
      let shardPending = nextSp ?? {};
      const patches: Patch[] = [];
      if (planted) {
        const editors = new Map<string, ReturnType<typeof shardedEditor<PendingEntry>>>();
        for (const [key, entry] of Object.entries(planted)) {
          const { store, id } = lockRowId(key, entry);
          let ed = editors.get(store);
          if (!ed) editors.set(store, (ed = shardedEditor<PendingEntry>(shardPending[store] ?? emptySharded())));
          ed.set(key, entry, id);
          const [s, b] = shardPos(id);
          patches.push({ op: "replace", path: [SHARD_PENDING_KEY, store, s, b, key], value: entry });
        }
        shardPending = { ...shardPending };
        for (const [store, ed] of editors) shardPending[store] = ed.done();
      }
      const prior: Record<string, PendingEntry> = {};
      let changed: Record<string, PendingEntry> = {};
      if (nextSp === prevSp && planted) {
        // The body wrote no lock itself: what changed is what was planted.
        changed = planted;
        for (const [key, entry] of Object.entries(planted)) {
          const { store, id } = lockRowId(key, entry);
          const [s, b] = shardPos(id);
          const before = prevSp?.[store]?.[s]?.[b]?.[key];
          if (before) prior[key] = before;
        }
      } else {
        diffShardLocks(prevSp, shardPending, (_store, key, before, after) => {
          if (!after) return;
          changed[key] = after;
          if (before) prior[key] = before;
        });
      }
      return { shardPending, patches, locks: collectActionFieldLocks(prior, changed, prevState, syncRowKeyOf) };
    };

    // Raw creators by name, so a replay can run a target action's draft.
    const rawCreators: Record<string, any> = {};

    // Wrapping one creator entry. Split out of the build loop so a re-evaluated
    // creator can be rebuilt against THIS closure — see _hotReplaceConfig. The
    // wrapper carries its creator's flags (see actionKind).
    const wrapAction = (key: string, val: any): any => {
      const flags = flagsOf(val);
      if (!flags.act && !flags.asyncAct && !flags.syn) return val;
      rawCreators[key] = val;
      const wrappedFn = (...args: any[]) => {
        const actionArgs = normalizeZeroArgumentEventCall(val as Function, args);
        const undo = undoController;
        const onCommitted = undo?.wants(key, flags)
          ? (commit: ActionCommit) => undo.capture(key, actionArgs, commit)
          : undefined;
        const order = undo?.orderAfter();
        const vet = undo?.vetFor(key);
        return runAction(
          key,
          flags,
          (draft) => (val as Function).apply(draft, actionArgs),
          actionArgs,
          onCommitted || order || vet ? { onCommitted, after: order?.after, reverses: order?.reverses, vet } : undefined,
        );
      };
      copyActionFlags(val, wrappedFn);
      return wrappedFn;
    };

    // Generic undo (PlatformConfig.undo): capture for actions with a spec,
    // replay through runAction. Absent config = nothing is captured.
    const undoController: UndoController | null = platformConfig.undo
      ? createUndoController({
          config: platformConfig.undo,
          get,
          runAction,
          rawCreator: (name) => rawCreators[name],
          flagsOf,
          shape: {
            declaredKind: (key) => maps.syncKindOf?.(key) ?? platformConfig.syncRegistry?.[key]?.kind,
            rowKeyOf: syncRowKeyOf,
            rowGroupOf: (key) => maps.dispatchTableMap[key]?.table ?? key,
            isProtected: maps.isProtectedSyncCollection,
            isUnprotectedField: maps.isUnprotectedField,
            viewFields: new Set(viewGuard?.fields ?? []),
            ignoreKeys: platformConfig.undo.ignoreKeys,
            optionalClearFields: platformConfig.optionalClearFields,
          },
        })
      : null;

    // Raw writes (the creator's set(), setState) of a flat value to a large
    // key land resharded, like an action's.
    const shardPartial = (partial: any) => {
      if (largeKeys.length === 0 || !partial || typeof partial !== "object") return partial;
      let out = partial;
      for (const key of largeKeys) {
        if (!(key in partial)) continue;
        const value = normalizeSharded(partial[key]);
        if (value === partial[key]) continue;
        if (out === partial) out = { ...partial };
        out[key] = value;
      }
      return out;
    };
    const shardingSet = largeKeys.length === 0
      ? set
      : (partial: any, replace?: boolean) =>
          set(typeof partial === "function" ? (s: any) => shardPartial(partial(s)) : shardPartial(partial), replace);
    if (largeKeys.length > 0) {
      const innerSetState = api.setState;
      api.setState = (partial: any, replace?: boolean) =>
        innerSetState(typeof partial === "function" ? (s: any) => shardPartial(partial(s)) : shardPartial(partial), replace);
    }

    const buildWrapped = (cfg: any): Record<string, any> => {
      const out: Record<string, any> = {};
      for (const [key, val] of Object.entries(cfg(shardingSet, get, api))) {
        out[key] = wrapAction(key, val);
      }
      return out;
    };

    const wrapped: Record<string, any> = shardPartial(buildWrapped(creator));

    wrapped._setDispatch = (
      fn: DispatchFn | null,
      options?: { owner?: object },
    ) => {
      dispatchEpoch++;
      // A send stranded by the rotation never settles under the old binding,
      // so its row must be eligible for the successor's drain.
      inFlightOutboxIds.clear();
      dispatchBinding = fn
        ? { epoch: dispatchEpoch, fn, owner: options?.owner }
        : null;
      // Drain any persisted outbox entries left by a previous page load.
      if (fn) {
        markOutboxDirty();
        void drainOutbox();
      }
    };

    wrapped._clearDispatch = (owner: object) => {
      if (dispatchBinding?.owner !== owner) return;
      dispatchEpoch++;
      inFlightOutboxIds.clear();
      dispatchBinding = null;
    };

    // Opportunistic re-drive: re-attempt every parked dispatch without counting
    // a boot attempt. Wire to reconnect / tab-visible / interval so a write the
    // live socket stranded reaches the server WITHOUT waiting for a reload.
    wrapped._drainOutbox = () => { void drainOutbox(false); };
    type Updates = ReplicatedWrite[];
    wrapped._noteOwnEcho = (updates: Updates) => noteOwnEcho(updates);
    wrapped._notePeerWrite = (updates: Updates, allPlaced: boolean) => notePeerWrite(updates, allPlaced);
    wrapped._applyReplicatedFields = (u: ReplicatedWrite) => applyReplicatedFields(u);
    wrapped._notePeerAck = (acks: Parameters<typeof notePeerAck>[0]) => notePeerAck(acks);
    wrapped._notePeerSettled = (settled: Parameters<typeof notePeerSettled>[0]) => notePeerSettled(settled);
    wrapped._notePeerGone = (owner: string) => notePeerGone(owner);
    wrapped._outboxOwnerOf = () => outboxOwner;
    wrapped._noteSnapshotRows = (updates: Updates) => holdUnwrittenLocks(updates, true);
    wrapped._noteHeldRows = (updates: Updates) => holdUnwrittenLocks(updates);
    wrapped._noteRelayedRows = (updates: Updates) => noteRelayedRows(updates);
    // Sorted: the relay is the same whatever order the layout (flat or
    // sharded) lists the rows in (flat vs large differential, narrow seed 6).
    wrapped._unconfirmedRows = (key: string, ids: readonly string[]) => (watchedCollections.has(key) ? ids.filter((id) => !rowConfirmed(key, id)).sort() : []);
    wrapped._noteBecameHost = () => settleRelayedOwnCells();
    // A window on an older build still announces a create that needed a retry;
    // this build sends nothing again for it (F36).
    wrapped._noteRecreated = (_rows: Array<{ key: string; id: string; ts: number }>) => {};
    // The stream's clock (a resync's snapshot): this window's next stamps follow it.
    wrapped._noteStamp = (ts: number) => { if (ts > lastOutboxTs) lastOutboxTs = ts; };

    // Whether the durable outbox has been replayed once since load — see
    // bootOutboxDrained. Polled by boot-eager reconcile passes, which must not
    // run against a server that hasn't received the writes still parked here.
    wrapped._hasBootOutboxDrained = () => bootOutboxDrained;

    // Whether a dispatch fired right now would actually reach the server.
    // Drain ticks poll it and re-bind when stranded.
    wrapped._isDispatchWired = () => {
      const b = dispatchBinding;
      return !!b && b.epoch === dispatchEpoch;
    };

    wrapped._setIDBWrite = (fn: IDBWriteFn | null) => {
      idbWriteFn = fn;
    };

    wrapped._setOutbox = (
      enqueue: OutboxEnqueueFn | null,
      remove: OutboxRemoveFn | null,
      load: OutboxLoadFn | null,
      update?: OutboxUpdateFn | null,
    ) => {
      // Another outbox (an account switch): this page's memory-only rows were
      // the previous one's, never sent under the next account.
      if (enqueue !== outboxEnqueueFn) memoryRows.clear();
      outboxEnqueueFn = enqueue;
      // Any write the outbox store takes (a removal, a rewrite) shows storage working again: rows whose put
      // failed go to disk then too, not only after the next new row's put (100405: the only later write was a
      // rewrite of an older row).
      outboxRemoveFn = remove ? afterStorageOk(remove) : null;
      // Every outbox read refreshes the snapshot the delete check reads synchronously (deleteHoldDecision).
      // The caller gets the read's own promise, unchanged in timing; the snapshot is refreshed beside it.
      outboxLoadFn = load
        ? () => {
            const read = load();
            void Promise.resolve(read).then((rows) => {
              if (outboxLoadFn === null || !Array.isArray(rows)) return;
              diskSnapshot.clear();
              for (const r of rows) diskSnapshot.set(r.id, r);
            }, () => {});
            return read;
          }
        : null;
      if (enqueue !== previousEnqueue) diskSnapshot.clear();
      previousEnqueue = enqueue;
      outboxUpdateFn = update ? afterStorageOk(update) : null;
      markOutboxDirty();
      // Read the outbox now, before the first write: the stamp counter moves
      // past every row an earlier page left, so this page's writes are
      // stamped after them from the start and a stamp, once broadcast to
      // other windows, never has to change (noteFirstRead restamps only a
      // write made before this read returns).
      if (enqueue && load) askDiskFloor(enqueue);
    };

    wrapped._clearRuntimeBindings = () => {
      // The account boundary (an app's outbox functions can be the same for
      // every account): this page's memory-only rows were the outgoing
      // account's and are never sent under the next one. Main keeps no such
      // copy, so a write whose disk write failed is lost on any rebind there.
      memoryRows.clear();
      dispatchEpoch++;
      inFlightOutboxIds.clear();
      dispatchBinding = null;
      idbWriteFn = null;
      outboxEnqueueFn = null;
      outboxRemoveFn = null;
      outboxLoadFn = null;
      diskSnapshot.clear();
      outboxUpdateFn = null;
      // The drained flag described the OUTGOING principal's outbox. The successor
      // has its own principal-scoped rows and has replayed none of them, so
      // carrying the flag across would tell boot-eager consumers the replay
      // already happened and let them read the server before the new account's
      // parked writes ship — the exact race the flag exists to prevent.
      bootOutboxDrained = false;
      // The history is the outgoing principal's: an undo of it would write
      // that account's rows into the next one's store and send them as it.
      if (undoController) resetUndoHistory();
      // Receipt waiters intentionally survive a runtime/auth rebind. Their
      // random entry ids can resolve only when that exact principal-scoped
      // outbox row drains again; another account cannot present the row. This
      // keeps a legitimately parked caller pending through token rotation.
    };

    wrapped._setDispatchError = (fn: (action: string, error: unknown, args?: unknown) => void) => {
      dispatchErrorFn = fn;
    };

    // Storage-health signal from the enqueue watchdog: healthy=false while a
    // durable write is stuck past STORAGE_WATCHDOG_MS (or failed outright),
    // healthy=true when writes commit and none are overdue. Delivery is
    // unaffected either way.
    wrapped._setStorageHealth = (fn: ((healthy: boolean, elapsedMs: number) => void) | null) => {
      storageHealthFn = fn;
    };

    // Runs a host's application of a follower's replicated rows: they are that follower's optimistic writes, not the
    // server's word, so they do not count as server-confirmed until a server push carries them.
    wrapped._withRelayedApply = (fn: () => void) => {
      const was = applyingRelayed;
      applyingRelayed = true;
      try { fn(); } finally { applyingRelayed = was; }
    };
    wrapped._setActionTee = (fn: ((actionName: string, patches: Patch[], state: any, meta?: ActionTeeMeta) => void) | null) => {
      actionTeeFn = fn;
    };

    wrapped._dispatch = (action: string, args: any, patches?: any, result?: any) => {
      const captured = dispatchBinding;
      if (!captured) return Promise.reject(new Error("Dispatch not wired"));
      return dispatchWithRetry(
        captured.fn,
        action,
        args,
        patches,
        result,
        dispatchErrorFn,
        retryDelays,
        () => assertDispatchCurrent(captured),
      );
    };

    // Police raw setState (writes from outside action()/sync()): the guarded
    // fields obey the same declare-or-revert rule as store actions. The
    // middleware's internal `set` is the pre-wrap reference, so action writes
    // (already audited via patches above) are not double-counted. Functional
    // partials are exempt — object literals are the only raw write shape for
    // guarded fields.
    if (viewGuard) {
      const origSetState = api.setState;
      api.setState = (partial: any, replace?: boolean) => {
        if (partial && typeof partial === "object") {
          const prev = get();
          const touched = viewGuard.fields
            .filter((f) => f in partial && partial[f] !== prev[f])
            .map((f) => ({ field: f, from: prev[f] ?? null, to: partial[f] ?? null }));
          const revert = viewGuard.audit(touched, "setState");
          if (revert.length > 0) {
            partial = { ...partial };
            for (const f of revert) delete partial[f];
          }
        }
        return origSetState(partial, replace);
      };
    }

    // Dev hot swap: rebuild every action from a freshly evaluated creator
    // WITHOUT rebuilding this closure, so the dispatch binding, its epoch, IDB
    // write-through, the durable outbox and any pending receipt waiters all
    // survive the swap. Only functions and state keys that did not exist before
    // are applied — live data is left exactly as it is, so an edit to an action
    // costs no reload and no refetch.
    wrapped._hotReplaceConfig = (nextConfig: any) => {
      const next = buildWrapped(nextConfig);
      const current = get();
      const patch: Record<string, any> = {};
      for (const [key, val] of Object.entries(next)) {
        if (typeof val === "function" || !(key in current)) patch[key] = val;
      }
      set(patch);
    };

    return wrapped;
  };
}
