import { captureException } from "./pendingInputError";
import { DEDUPED_CREATE_ACTIONS, PATCH_ONLY_ACTIONS } from "@codecast/shared/contracts/dispatchActions";
import { persistPendingMessageChanges } from "./idbCache";
// Codecast's binding of the @platform/engine middleware. The engine owns the
// mechanics (mutative drafts, auto-pending, the durable dispatch outbox, the
// storage watchdog, receipt envelopes); everything codecast-shaped — the sync
// registry, the view-motion guard, must-deliver actions, create continuations —
// is injected here through PlatformConfig. The exported surface is unchanged:
// consumers keep importing from this module.
import {
  action,
  asyncAction,
  receiptAsyncAction,
  sync,
  mutativeMiddleware as engineMutativeMiddleware,
  defaultStampClock,
  groupPatchesByTable as engineGroupPatchesByTable,
  outboxCoalesceKeyFor as engineOutboxCoalesceKeyFor,
  makeIsMustDeliverEntry,
  makeOutboxFailureDisposition,
  defaultIsServerId,
  deriveRegistryMaps,
  isPermanentDispatchError as isPermanentDispatchErrorImpl,
  isParkedDispatchError as isParkedDispatchErrorImpl,
  DispatchNotWiredError as DispatchNotWiredErrorImpl,
  type GroupPatchesContext,
  type MiddlewareOptions,
  type OutboxEntry,
  type PlatformConfig,
  type ReceiptContinuations,
  type ViewGuard,
  type ViewGuardChange,
  type UndoConfig,
} from "@platform/engine";
import { noteFreshDoc } from "../lib/docSyncCache";
import { routerNavigate } from "../lib/tabRoutes";
import type { Patch } from "mutative";
import {
  CLIENT_SYNC_REGISTRY,
  REPLICATION_CLASSIFICATION,
  REPLICATED_EPHEMERAL_KEYS,
  actionLocksField,
} from "./clientSyncRegistry";
import { consumeViewNav, declareViewNav, noteViewNavApplied, recordNavEvent } from "./viewNav";
import { broadcastGesture, BRIDGED_FIELDS, type BridgedField } from "./gestureBridge";
import { UNDO_SPECS } from "./undo/policy";
import { UNDO_WRITERS } from "./undo/writers";
import { runUndoRevert } from "./undo/onRevert";
import { OPTIONAL_INBOX_TIMESTAMPS } from "./syncProtocol";
import { dispatchFieldMapForThisTab } from "./agentTabArrangement";
import { acceptReplicatedField } from "./replicatedFieldPolicy";


export {
  action,
  asyncAction,
  receiptAsyncAction,
  sync,
  isPermanentDispatchError,
  isParkedDispatchError,
  CommandReceiptRejectedError,
  DispatchNotWiredError,
  StaleDispatchBindingError,
  UnsupportedOutboxOperationSchemaError,
  MAX_OUTBOX_BOOT_ATTEMPTS,
  OUTBOX_MAX_REPLAY_AGE_MS,
  STORAGE_WATCHDOG_MS,
  STORAGE_WATCHDOG_MAX_TIMER_LAG_MS,
  STORAGE_WATCHDOG_RECHECK_MS,
  CURRENT_OUTBOX_OPERATION_SCHEMA_VERSION,
} from "@platform/engine";

/** The write will never land: the server refused it for good, or it was
 *  dropped before reaching the outbox. A caller holding a painted change
 *  reverts it and says why. Every other failure (a write parked for the next
 *  dispatch binding, a transient one left queued) is still on its way, and
 *  the outbox and the server's echo settle it; reverting then would put back
 *  what is about to land. */
export function isRefusedDispatchError(error: unknown): boolean {
  if (isParkedDispatchErrorImpl(error)) return false;
  return isPermanentDispatchErrorImpl(error) || error instanceof DispatchNotWiredErrorImpl;
}

export type DurableCreateContinuation =
  | { version: 1; kind: "navigate" }
  | { version: 1; kind: "assignBucket"; conversationIds: string[] }
  // A project created from a goal's sheet: the server attaches it to the goal
  // in the create's own transaction, and the acknowledgement moves the goal's
  // list from the stub id to the real one.
  | { version: 1; kind: "attachToInitiative"; initiativeId: string };

const SINGLETON_KEY = "_";

// Everything the engine derives from the registry (dispatch table maps, the
// protected-collection check) comes from the same CLIENT_SYNC_REGISTRY the
// rest of the store wires from. A tab an agent drives sends no window
// arrangement to the account (store/agentTabArrangement).
const REGISTRY_MAPS = deriveRegistryMaps(CLIENT_SYNC_REGISTRY as any);
/** Whether a store key is registered `large`: its rows and locks are sharded (store/pendingLocks.ts). */
export const isLargeStoreKey = REGISTRY_MAPS.isLarge;
REGISTRY_MAPS.dispatchFieldTableMap = dispatchFieldMapForThisTab(REGISTRY_MAPS.dispatchFieldTableMap);

const GROUP_CTX: GroupPatchesContext = {
  tableMap: REGISTRY_MAPS.dispatchTableMap,
  fieldToTable: REGISTRY_MAPS.dispatchFieldTableMap,
  isServerId: defaultIsServerId,
};

export function groupPatchesByTable(
  patches: Patch[],
  state?: any,
): Record<string, any> | undefined {
  return engineGroupPatchesByTable(patches, state, GROUP_CTX);
}

// A replayed dispatch is stale by definition — it survived a reload. The
// conversation pointer means "where the user is right now", so re-pushing an
// old value from the outbox would repoint the user's other clients at a
// position they already left. Drop it from replays; the rest of the patch
// (and the action itself) still re-fires.
export function stripStalePointerFromReplay(patches: any): any {
  const cs = patches?.client_state?.[SINGLETON_KEY];
  if (!cs || typeof cs !== "object" || !("current_conversation_id" in cs)) return patches;
  const { current_conversation_id: _omit, ...rest } = cs;
  if (Object.keys(rest).length > 0) {
    return { ...patches, client_state: { ...patches.client_state, [SINGLETON_KEY]: rest } };
  }
  const { [SINGLETON_KEY]: _doc, ...otherDocs } = patches.client_state;
  const { client_state: _table, ...otherTables } = patches;
  if (Object.keys(otherDocs).length > 0) {
    return { ...otherTables, client_state: otherDocs };
  }
  return Object.keys(otherTables).length > 0 ? otherTables : undefined;
}

// Actions carrying user-authored content that MUST reach the server — losing
// one silently drops something the user typed. These are never given up on:
// they ride the outbox until the server acknowledges them, however many
// reloads/outages that takes. The boot cap only bounds low-stakes bookkeeping
// writes (dismiss, client_state) whose loss is recoverable and which must not
// slow every page load forever if permanently broken. dispatch.sendMessage
// dedups on client_id, so unbounded retry is safe.
export const MUST_DELIVER_ACTIONS = new Set([
  "sendMessage",
  "addComment",
  "editComment",
  "deleteComment",
  "askAgentInThread",
  // A chat line is user-authored content on the same terms. chat.sendMessage
  // dedupes on client_id (and refuses to wake an anchor twice for it), so
  // re-driving it forever is safe.
  "dispatchChatSend",
  // A correction to the priorities pass is typed text too. priorities.correct
  // dedupes on its client_key, so re-driving it forever stores it once.
  "correctPriority",
]);

// Fork creates ride convCommand, so the action name alone can't mark them —
// but they carry the same "user-authored intent" stakes as a send: giving one
// up silently strands a fork stub the user is already working in. Safe to
// retry forever: forkFromMessage dedups on session_id.
const isForkCreateEntry = (entry: OutboxEntry): boolean =>
  entry.action === "convCommand" && Array.isArray(entry.args) && entry.args[1] === "forkFromMessage";

export const isMustDeliverEntry = makeIsMustDeliverEntry(MUST_DELIVER_ACTIONS, isForkCreateEntry);

// What to do with an outbox entry whose boot-time replay failed: keep it for
// the next boot with the attempt counted, or give up at the cap. User sends
// and fork creates are never dropped — see isMustDeliverEntry.
export const outboxFailureDisposition = makeOutboxFailureDisposition(isMustDeliverEntry);

// Comment commands were briefly persisted with their optimistic payload as
// `result`, before receiptAsyncAction added an envelope. New servers still
// return a V2 command receipt for those rows. Interpret a terminal rejection
// during replay so an upgraded client does not acknowledge it as success and
// leave the optimistic comment protected forever.
const LEGACY_RECEIPT_ACTIONS = new Set([
  "addComment",
  "editComment",
  "deleteComment",
  "askAgentInThread",
]);

// Repeated writes that rewrite the same logical value each time (full-value
// LWW per key). The outbox keeps at most one row per derived key: a newer
// enqueue replaces the older row instead of appending. This makes write floods
// structurally unable to grow the durable queue — a resize loop enqueues one
// row, not thousands. Only register actions whose args carry the COMPLETE new
// value for the key; partial-field updates (e.g. updateTab) must never
// coalesce, since dropping the older row would drop the older fields.
export const OUTBOX_COALESCE_KEYS: Record<string, (args: any[]) => string | null> = {
  updateClientLayout: (args) =>
    typeof args[0] === "string" ? `updateClientLayout:${args[0]}` : null,
  updateClientDismissed: (args) =>
    typeof args[0] === "string" ? `updateClientDismissed:${args[0]}` : null,
  // A permission-mode press is a keystroke into a live pane, not a value: a
  // burst parked during a rewire window (boot, HMR) and drained later must
  // land as ONE press, not walk the session several modes past where the
  // user last saw it (five presses drained at once on 2026-09-12). A press
  // already in flight is unaffected; only queued rows collapse.
  convCommand: (args) =>
    typeof args[0] === "string" && args[1] === "setPermissionMode" ? `setPermissionMode:${args[0]}` : null,
  // Record and Stop for a room: the args are the room's whole wanted state,
  // so Record, Stop, Record pressed while offline is one queued row (the
  // last), not three presses replayed in turn into a room being filmed.
  setRoomRecording: (args) => (typeof args[0] === "string" ? `setRoomRecording:${args[0]}` : null),
  // A label's args are its whole wanted state (verdict and note), so a burst
  // of presses on one decision queued offline lands as the last one.
  labelDecision: (args) => (typeof args[0] === "string" && typeof args[1] === "string" ? `labelDecision:${args[0]}:${args[1]}` : null),
  // One quote's whole record (a note saved as it is typed): a burst queued
  // offline lands as the last save. A save of several quotes never coalesces.
  saveQuoteDrafts: (args) =>
    typeof args[0] === "string" && Array.isArray(args[1]) && args[1].length === 1 && typeof args[1][0]?.client_id === "string"
      ? `saveQuoteDrafts:${args[0]}:${args[1][0].client_id}`
      : null,
};

export function outboxCoalesceKeyFor(action: string, args: any[]): string | null {
  return engineOutboxCoalesceKeyFor(action, args, OUTBOX_COALESCE_KEYS);
}

// ---------------------------------------------------------------------------
// Receipt continuations — the follow-up work a create asks for once the server
// acknowledges its command (navigate to the new row, attach conversations to
// the new bucket).
// ---------------------------------------------------------------------------

function durableCreateContinuation(
  actionName: string,
  localResult: unknown,
): DurableCreateContinuation | null {
  if (!localResult || typeof localResult !== "object") return null;
  const raw = (localResult as { continuation?: unknown }).continuation;
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Partial<DurableCreateContinuation>;
  if (candidate.version !== 1) return null;

  if (
    candidate.kind === "navigate" &&
    (actionName === "createDoc" ||
      actionName === "createPlan" ||
      actionName === "createProject")
  ) {
    return { version: 1, kind: "navigate" };
  }

  if (
    candidate.kind === "assignBucket" &&
    actionName === "createBucket" &&
    Array.isArray(candidate.conversationIds)
  ) {
    const conversationIds = [...new Set(candidate.conversationIds)]
      .filter((id): id is string => typeof id === "string" && id.length > 0)
      .slice(0, 100);
    if (conversationIds.length > 0) {
      return { version: 1, kind: "assignBucket", conversationIds };
    }
  }

  if (
    candidate.kind === "attachToInitiative" &&
    actionName === "createProject" &&
    typeof candidate.initiativeId === "string" &&
    candidate.initiativeId
  ) {
    return { version: 1, kind: "attachToInitiative", initiativeId: candidate.initiativeId };
  }
  return null;
}

function acknowledgedNavigationHref(
  actionName: string,
  result: unknown,
): string | null {
  if (!result || typeof result !== "object") return null;
  const value = result as Record<string, unknown>;
  if (actionName === "createDoc" && typeof value.id === "string" && value.id) {
    return `/docs/${encodeURIComponent(value.id)}`;
  }
  if (
    actionName === "createPlan" &&
    typeof value.short_id === "string" &&
    value.short_id
  ) {
    return `/plans/${encodeURIComponent(value.short_id)}`;
  }
  if (
    actionName === "createProject" &&
    typeof value.id === "string" &&
    value.id
  ) {
    return `/projects/${encodeURIComponent(value.id)}`;
  }
  return null;
}

const RECEIPT_CONTINUATIONS: ReceiptContinuations = {
  resolve: durableCreateContinuation,
  apply: ({ actionName, continuation, serverResult, commandId, getState }) => {
    const resolved = continuation as DurableCreateContinuation;

    if (resolved.kind === "assignBucket") {
      const handler = getState()?._handleReceiptAcknowledgement;
      if (
        !serverResult ||
        typeof serverResult !== "object" ||
        typeof (serverResult as { bucketId?: unknown }).bucketId !== "string" ||
        !(serverResult as { bucketId: string }).bucketId
      ) {
        throw new Error(
          "Acknowledged createBucket receipt is missing its bucket id",
        );
      }
      if (typeof handler !== "function") {
        throw new Error("Create-label continuation runtime is unavailable");
      }
      handler(actionName, resolved, serverResult, commandId);
      return true;
    }

    if (resolved.kind === "attachToInitiative") {
      const handler = getState()?._handleReceiptAcknowledgement;
      const id = (serverResult as { id?: unknown } | null)?.id;
      if (typeof id !== "string" || !id) {
        throw new Error("Acknowledged createProject receipt is missing its project id");
      }
      if (typeof handler !== "function") {
        throw new Error("Create-project continuation runtime is unavailable");
      }
      handler(actionName, resolved, serverResult, commandId);
      return true;
    }

    const href = acknowledgedNavigationHref(actionName, serverResult);
    if (!href) {
      throw new Error(
        `Acknowledged ${actionName} receipt is missing its navigation id`,
      );
    }
    if (typeof window === "undefined" || !window.location) {
      throw new Error("Create navigation runtime is unavailable");
    }
    if (window.location.pathname === href) return true;

    // Seed local state BEFORE moving the view, so the target page paints from
    // the store on its first frame instead of waiting for the list feed to
    // echo the create. A doc created empty also gets its collab cache seeded:
    // the editor then mounts live with no snapshot round trip.
    const handler = getState()?._handleReceiptAcknowledgement;
    if (typeof handler === "function") {
      handler(actionName, resolved, serverResult, commandId);
    }
    if (actionName === "createDoc") {
      const row = (serverResult as { row?: { content?: string } }).row;
      noteFreshDoc((serverResult as { id: string }).id, {
        empty: !!row && !(row.content ?? "").trim(),
      });
    }

    // Navigate in-app: push the history entry the way tabNavigate does and
    // fire popstate, which is exactly what browser back/forward does —
    // DashboardLayout mirrors the URL into the active tab and React Router
    // re-matches outside the tab shell. Hook-free, so it also works during a
    // boot replay; the pathname then proves completion and the row retires.
    if (routerNavigate(href, "push", { tabNav: true, tabId: getState()?.activeTabId })) {
      return true;
    }
    if (typeof window.location.assign !== "function") {
      throw new Error("Create navigation runtime is unavailable");
    }
    // Last resort (no History API): a full navigation. Deliberately leave the
    // row in place: the next runtime observes the target pathname, then
    // retires the intent — a crash after navigation stays idempotent.
    window.location.assign(href);
    return false;
  },
};

// ---------------------------------------------------------------------------
// View-motion guard — the two fields that decide which conversation the user
// is looking at. Changing either to a different conversation requires a
// declared ViewNavSource (see viewNav.ts); an undeclared change is reverted
// and logged instead of applied. Clearing to null is always allowed (it can't
// teleport anyone) but still audited.
// ---------------------------------------------------------------------------

const VIEW_FIELDS = ["currentSessionId", "pendingNavigateId"] as const;

// Shared verdict for both write paths (action patches and raw setState).
// Returns the fields that must be reverted to their previous values.
function auditViewWrites(changes: ViewGuardChange[], actionName: string): string[] {
  // Consume unconditionally: a token declared by a write that ended up not
  // changing the view must not linger and authorize a later unrelated write.
  const source = consumeViewNav();
  if (changes.length === 0) return [];
  const revert: string[] = [];
  for (const { field, from, to } of changes) {
    if (source) {
      recordNavEvent({ field: field as any, from, to, source });
      if (field === "currentSessionId") noteViewNavApplied();
    } else if (to == null) {
      recordNavEvent({ field: field as any, from, to: null, source: `untracked:${actionName}` });
    } else {
      recordNavEvent({ field: field as any, from, to, source: `untracked:${actionName}`, blocked: "undeclared view change" });
      revert.push(field);
    }
  }
  return revert;
}

const VIEW_GUARD: ViewGuard = {
  fields: [...VIEW_FIELDS],
  audit: auditViewWrites,
};

// ---------------------------------------------------------------------------
// Undo — the engine records every action with a spec (store/undo/policy.ts)
// and replays the prior values through the same pipeline. What it needs from
// the store itself (moving the conversation pointer, the bridge's user id)
// the store hands over once it exists, through bindUndoStore: importing the
// store here would be an evaluation-time cycle.
// ---------------------------------------------------------------------------

type UndoStoreBinding = {
  /** Re-point the conversation pointer and the inbox tab at a restored view. */
  restoreView: (draft: any, field: string, value: unknown) => void;
  /** The signed-in user the gesture bridge stamps on its messages. */
  bridgeUserId: () => string | null;
};

let undoStoreBinding: UndoStoreBinding | null = null;

export function bindUndoStore(binding: UndoStoreBinding): void {
  undoStoreBinding = binding;
}

// Never captured: this window's own state, sync bookkeeping, and server-fed
// projections no gesture writes. Everything else an undoable action touches
// is a cell (local-first keys are conflict-checked; the rest are mirrors).
export const UNDO_IGNORE_KEYS: ReadonlySet<string> = new Set([
  ...Object.entries(REPLICATION_CLASSIFICATION)
    .filter(([, scope]) => scope === "local")
    .map(([key]) => key),
  "pending",
  "syncMeta",
  "clientState",
  "currentUser",
  "pagination",
  "messages",
  ...REPLICATED_EPHEMERAL_KEYS,
  "liveRooms",
  "liveInboxIdList",
  "teamInboxIdSnapshot",
  "sessionMetricsAggregate",
  "pendingPermissions",
  "guestSuggestions",
  "pendingMessageStatus",
  "messageFeed",
  "machineRoster",
  "_lastViewedAt",
  "_seenUpToAt",
  "_seenMessageCount",
]);

const BRIDGED_FIELD_SET: ReadonlySet<string> = new Set(BRIDGED_FIELDS);

// Set by beforeReplay, read by the afterReplay of the same synchronous replay.
let replayBridgeTs = 0;

const UNDO_CONFIG: UndoConfig = {
  specs: UNDO_SPECS,
  replayAction: "applyUndoPatches",
  writers: UNDO_WRITERS,
  // The UI bag stamps each key it writes for cross-device LWW; an undo of the
  // inbox order restamps it, so the restored order is the newest write.
  stampFields: new Set(["updated_at", "inbox_manual_order:ts"]),
  // A created row's echo carries the server's own created_at (a bookmark).
  serverAssignedFields: new Set(["created_at"]),
  // archiveDoc deletes the row here, but the server keeps it with archived_at
  // set and the sync log delivers it that way (docs.webGetByIds), so an
  // archived doc that synced back is still the archive the undo takes back.
  tombstone: (store, row) => (store === "docs" || store === "docDetails") && (row as { archived_at?: unknown } | undefined)?.archived_at != null,
  ignoreKeys: UNDO_IGNORE_KEYS,
  beforeReplay: () => {
    // The bridge stamp predates the replay's dispatch: a sibling's
    // acknowledgement skips a lock newer than the send it acknowledges.
    replayBridgeTs = Date.now();
    declareViewNav("undo");
  },
  restoreView: (draft, field, value) => undoStoreBinding?.restoreView(draft, field, value),
  afterReplay: (entry, dir, applied, how) => {
    // A redo that re-ran the original action announced its own gesture.
    if (how === "reinvoke") return;
    // Tell sibling windows the exact values the replay wrote to the bridged
    // fields (an undo's restore, or a redo's field restore), one message per
    // row under one timestamp. The message is exact: these are the values the
    // replay dispatched, so a sibling locks only them and the replay's
    // acknowledgement retires every one.
    const byId = new Map<string, Partial<Record<BridgedField, number | boolean | null>>>();
    for (const cell of applied) {
      if ((cell.store !== "sessions" && cell.store !== "conversations") || !cell.field) continue;
      if (!BRIDGED_FIELD_SET.has(cell.field)) continue;
      const value = cell.before === undefined ? null : cell.before;
      if (value !== null && typeof value !== "number" && typeof value !== "boolean") continue;
      const fields = byId.get(cell.id) ?? {};
      fields[cell.field as BridgedField] = value;
      byId.set(cell.id, fields);
    }
    // Rows the forward forgot (a teammate's row, a stub) come back whole.
    // Siblings that applied the forget hold excludes that drop every later
    // push of them, so they get the rows themselves.
    const readded = new Map<string, { id: string; sessions?: Record<string, unknown>; conversations?: Record<string, unknown> }>();
    for (const cell of applied) {
      if ((cell.store !== "sessions" && cell.store !== "conversations") || cell.field !== undefined) continue;
      if (!cell.hadBefore || cell.hadAfter || !cell.before || typeof cell.before !== "object") continue;
      const row = readded.get(cell.id) ?? { id: cell.id };
      row[cell.store] = cell.before as Record<string, unknown>;
      readded.set(cell.id, row);
    }
    if (byId.size > 0 || readded.size > 0) {
      const ts = replayBridgeTs || Date.now();
      const userId = undoStoreBinding?.bridgeUserId() ?? null;
      if (readded.size > 0) broadcastGesture({ kind: "unforget", rows: [...readded.values()], ts }, userId);
      for (const [id, fields] of byId) broadcastGesture({ kind: "fields", id, fields, exact: true, ts }, userId);
    }
    if (dir === "undo") runUndoRevert(entry, applied);
  },
};

/**
 * Dispatch actions whose server write deletes rows NAMED IN THEIR ARGS (engine
 * deleteActions): a live send of one waits for any older unconfirmed create of
 * a row its args name, so a delete of a row the page knows only by id cannot
 * reach the server before the create and be undone by it. A real
 * ctx.db.delete counts, and so does a tombstone where that is how the
 * collection deletes: docs archive (archived_at), team kit items set
 * removed_at, priority corrections and chat messages set deleted_at. Buckets
 * archive through the generic patch rail, which carries the row's patch.
 * store/__tests__/deleteActions.guard.test.ts derives every deleting action
 * from the server and fails until each is here, in OTHER_ROW_DELETES or in UNORDERED_DELETES.
 */
export const DELETE_ACTIONS: ReadonlySet<string> = new Set<string>([
  "deleteSession", // the conversation and everything under it
  "deleteTrigger", // the trigger task and its rows
  "deleteComment", // the comment (its id rides the receipt result)
  "deleteCodeComment", // the code comment
  "deleteDecisionComment", // the decision thread comment; only bundles from before the thread left the page send it
  "deletePriorityCorrection", // tombstones the correction (deleted_at)
  "deleteSavedView", // the saved view
  "deleteProjectUpdate", // the project update
  "unlinkEntityConversation", // the conversation link
  "removeQuoteDrafts", // the quote drafts, by client id
  "removePlanNotes", // a plan's unsent notes, by client id
  "archiveDoc", // archives the doc (archived_at); docs delete by archive
  "removeAgentDefinition", // the agent definition
  "removeAgentChain", // the agent chain
  "removeSecret", // the secret and its approvals
  "deleteVaultGroup", // the group (named by id) and its member rows
  "removeMcpServer", // the MCP server, its tools and its key
  "removePermissionRule", // the permission rule
  "removeKitItem", // tombstones the team kit item (removed_at)
  "disconnectAgent", // the MCP grant or cast token
  "removeIssueSyncSource", // the issue sync source
  "removeOpsSource", // the ops source and its rows
  "removeOpsWatch", // the metric watch and its points
  "removeMachines", // the devices, their state and shares
  "unregisterTeamMachine", // the team host and its members
  "removeTeamMachineMember", // the team host member
  "revokeDeviceEnrollment", // the enrollment token
  "dispatchDeleteTeam", // the team and everything under it
  "dispatchChatDelete", // tombstones the chat message and deletes its reactions
  "unlinkChatSlack", // the Slack channel link
  "deleteCall", // the call and its recordings, frames and threads
  "deleteCallRecording", // the recording run
  "deleteCallFrameShare", // the frame share
  "removeProjectRepoLink", // the viewer's repo link (named by its project and target, which a stub link row carries)
]);

/**
 * Every other dispatch action whose server write deletes rows: the rows are
 * not named in its args, so the engine's wait cannot help it, and none of them
 * is a row any client action creates optimistically, so no client outbox can
 * hold an unconfirmed create of one. Not given to the engine; kept so the
 * guard can tell a classified delete from a new one.
 */
export const OTHER_ROW_DELETES: Readonly<Record<string, string>> = {
  deleteTemporaryNow: "a hosted assistant's queued turns of the session, written by the server; no client collection holds them",
  restoreSession: "the viewer's inbox hide row; the server writes it on a stash or dismiss and no client collection holds hide rows",
  moveSessionToDevice: "managed_sessions rows of the old device, reported by daemons; the client never inserts managedSessions rows",
  moveOrgRoleBack: "managed_sessions rows of the standing session's old device, as moveSessionToDevice",
  stopLineRun: "session owner rows, moved server-side when a new session takes over a change another session cancelled; a person's own stop never gets there, and the client only patches the run",
  dropCodeChange: "session owner rows, moved server-side when stopping the change's run hands work it held to another session, as stopLineRun; the client only patches the change",
  moveOrgRoleNow: "managed_sessions rows of the standing session's old device, as moveSessionToDevice",
  setSecretAskFirst: "secret_approvals rows, created by agents asking for a secret; no client collection holds them",
  setAccountDevices: "account_pool_copies a device no longer may hold, recorded by daemons; the client only patches the pool row's device_ids",
  setRoomLocked: "room knocks, created by a guest's server knock; the client never inserts roomKnocks rows",
  deleteMyVoiceprints: "the viewer's voiceprints, enrolled server-side from call audio; no client action creates them",
  setVoiceIdEnabled: "the viewer's voiceprints when voice ID is turned off, as deleteMyVoiceprints",
  unpairPhone: "the viewer's phone links, created server-side by the pairing flow (linqInbound pair); no client action creates them",
  startPhoneTokenPairing: "the viewer's earlier phone_pair_tokens row, minted server-side by the last press; the client holds only its pairing_id on the myPhone singleton",
  cancelPhoneTokenPairing: "the viewer's phone_pair_tokens row, as startPhoneTokenPairing; the pairing_id arg names a row only the server mints, so no outbox holds a create of it",
  setVaultAdminsOnly: "secret_approvals rows of people the narrowing takes use from, written server-side when a session asks to read; no client collection holds them",
  setTeamMemberRole: "secret_access_asks and secret_approvals rows on the secrets a team's admins reach, as setSecretAccess and setVaultAdminsOnly",
  setSecretAccess: "secret_access_asks rows of people it gives use, filed server-side by a request; no client collection holds them",
  declineSecretAsk: "a secret_access_asks row, filed server-side by a request, as setSecretAccess",
  endSecretGive: "a secret_approvals give row, written server-side when a manager answers an access ask, as setSecretAskFirst",
  setVaultGroupMember: "a team_group_members row; the client holds a group's people inside its vaultGroups row, never member rows",
  setTelemetryOptOut: "the viewer's daemon logs, recordings and error occurrences, deleted in pages once it turns on (ingest.purgeOptedOut); the server stored them from the viewer's own clients and no client collection holds those rows",
};

/**
 * Deleting dispatch actions whose deleted rows a client CAN create
 * optimistically, but whose args don't name them, so the engine's args-named
 * wait can't order them (jx70wn8, RC35, 2026-12-02). An unconfirmed create
 * from another or a dead window can land after one of these deletes and bring
 * the row back, or leave a row the delete missed; main has the same exposure,
 * having no create-before-delete ordering at all. The root fix for all of them
 * is the server tombstone for an acknowledged delete (POST-RELEASE P10). Not
 * given to the engine; kept so the guard can tell a classified delete from a
 * new one.
 */
export const UNORDERED_DELETES: Readonly<Record<string, string>> = {
  // A: rows keyed by a natural key from the args, which a client inserts as a
  // stub under an id derived from it. Interim option: a deleteActions entry
  // that names an id function, so the engine matches the derived stub id.
  toggleBookmark: "bookmark by (conversation, message); toggling on inserts a temp_<message> stub",
  labelDecision: "line label by (run, node, viewer); labelling inserts a lineLabels stub",
  removeLineWorkflow: "line workflow by slug; saveLineWorkflow inserts a stub keyed by the slug",
  unpinFromStage: "stage pin by (room, ref); pinToStage inserts the row under stagePinRowId",
  setSessionNotify: "notify row by conversation; a non-default level inserts it under sessionNotifyKey",
  toggleChatReaction: "reaction by (message, emoji, viewer); toggling on inserts a stub",
  setCapabilityBinding: "duplicate bindings of one (slug, scope); setCapabilityBinding inserts a client_key stub",
  createCapabilityBinding: "as setCapabilityBinding",
  switchClaudeBackend: "older unclaimed switch commands for the session; each switch stamps a sessionCommands row",
  setAccountShares: "account shares and copies; setAccountShares inserts temp_pool_ stubs in accountPool",
  // B: rows a client action creates on the server while drawing them as a
  // field of another row, never inserting them.
  setDeviceShares: "device_shares rows; setDeviceShares itself creates them, drawn as the roster row's shared_team_ids",
  removeChatChannelMember: "channel membership by (channel, user); addChatChannelMembers creates them, drawn as the rail row's member_ids",
  removeChatChannelAgent: "channel agent by (channel, agent); addChatChannelAgents creates them, drawn as the rail row's agents",
  // C: session owner rows, keyed by (session, person); no args carry their
  // ids. applySessionOwners creates them, and inserts the client's owners row
  // when none is held. Listing these as deletes would put an outbox read on
  // every task edit and order nothing.
  applySessionOwners: "owner rows of the session it names: rows keyed by (session, person) whose ids the args never carry",
  reparentOrgSession: "as applySessionOwners",
  updateTask: "closing a task releases its bound sessions' owner rows",
  updateTaskStatus: "as updateTask",
  assignTaskToAgent: "owner rows of the task's bound session on a spawn or reparent",
  addIssueSyncSource: "an import that delegates a task reparents its session, as assignTaskToAgent",
  removeTeamMember: "the member's owner rows in the team, besides the membership by (team, user)",
  dispatchLeaveTeam: "as removeTeamMember, for the viewer's own membership and owner rows",
  createOrgRole: "owner rows when the standing session's seat is stamped",
  provisionOrgRole: "as createOrgRole",
  hireExecutiveAssistant: "as createOrgRole",
  replyOnOrgProposal: "as createOrgRole, and anchor channels when a role retires",
  reparentOrgRole: "owner rows when the standing session's reports-to is restamped",
  setOrgRoleManagers: "as reparentOrgRole",
  updateOrgRole: "owner rows and anchor channels when the update retires the role",
  retireOrgRole: "as updateOrgRole",
  splitOrgRole: "as updateOrgRole",
  settleOrgHandoff: "as updateOrgRole",
  staffHeadOfPeople: "as updateOrgRole",
  resetOrg: "as updateOrgRole, and archives org proposals",
  undoOrgChange: "rows the change added, owner rows and anchor channels",
  redoOrgChange: "as undoOrgChange",
  setProjectLead: "covering projects can retire a role, as updateOrgRole",
  createProject: "as setProjectLead",
  createInitiative: "as setProjectLead",
  updateInitiative: "as setProjectLead",
  addInitiativeProject: "as setProjectLead",
  removeInitiativeProject: "as setProjectLead",
  setInitiativeProjects: "as setProjectLead",
  recordInitiativeEntry: "as setProjectLead",
};

// The middleware reads only `registry` and the hook fields from this config.
// dbName/dbVersion/syncRegistry belong to the persistence and sync stages of
// the engine, which codecast still wires through its own idbCache/inboxStore —
// they are placeholders until those layers move over too.
const CODECAST_PLATFORM_CONFIG: PlatformConfig = {
  dbName: "codecast",
  dbVersion: 0,
  registry: CLIENT_SYNC_REGISTRY as any,
  syncRegistry: {},
  mustDeliverActions: MUST_DELIVER_ACTIONS,
  mustDeliverExtra: isForkCreateEntry,
  legacyReceiptActions: LEGACY_RECEIPT_ACTIONS,
  outboxCoalesceKeys: OUTBOX_COALESCE_KEYS,
  transformReplayPatches: stripStalePointerFromReplay,
  viewGuard: VIEW_GUARD,
  receiptContinuations: RECEIPT_CONTINUATIONS,
  undo: UNDO_CONFIG,
  // The undo guard's null-equals-absent fields: a loaded conversation's meta
  // is the raw doc, which leaves a cleared stamp out.
  optionalClearFields: OPTIONAL_INBOX_TIMESTAMPS,
  // Codecast retires locks through its own acknowledgement protocol (sync-log
  // positions, delivery receipts, daemon echoes): a dispatch ack lands none.
  landLocksOnAck: false,
  // Which dispatch actions run no server side effect, and which creates the
  // server deduplicates: the engine's args-parity re-send reads both.
  patchOnlyActions: PATCH_ONLY_ACTIONS,
  dedupedCreateActions: DEDUPED_CREATE_ACTIONS,
  // Deletes whose rows are named in their args: a live send waits for any
  // older unconfirmed create of those rows (DELETE_ACTIONS above).
  deleteActions: DELETE_ACTIONS,
  // A user write of the value the server already holds, on a row with no write
  // pending, is not forced: forcing it also forced a redo's re-invoke over a
  // newer write (soak seed 300080). Writes behind a pending one still force.
  forceSameValueWrites: false,
  acceptReplicatedField,
  // A sibling's write to a field no action locks (a chat read mark, which the
  // server stamps with its own clock) is mirrored with no lock: no
  // acknowledgement would ever retire one, and it held a read mark twelve
  // hours stale over every later push and read.
  replicatedFieldLocks: actionLocksField,
  storageWatchdogHint:
    'check for IndexedDB errors or a Dexie "blocked" warning above; a slow write alone does not identify the cause',
};

export function mutativeMiddleware(
  config: any,
  opts?: Omit<MiddlewareOptions, "registryMaps">,
): any {
  const middleware = engineMutativeMiddleware(config, CODECAST_PLATFORM_CONFIG, {
    // The origin's shared stamp clock (localStorage; engine F39). Storage that
    // throws leaves stamps per window and is reported once per page.
    stampClock: defaultStampClock(CODECAST_PLATFORM_CONFIG.dbName, (error) => captureException(error, { tags: { source: "stamp-clock" } })),
    ...opts,
    registryMaps: REGISTRY_MAPS,
  });
  return (set: any, get: any, api: any) => middleware((next: any, replace?: boolean) => {
    const previous = get();
    const value = typeof next === "function" ? next(previous) : next;
    if (previous?.pendingMessages && value?.pendingMessages && previous.pendingMessages !== value.pendingMessages) {
      try {
        persistPendingMessageChanges(previous.pendingMessages, value.pendingMessages, previous.currentUser?._id);
      } catch (error) {
        captureException(error, { tags: { source: "pending-input-save" } });
        throw new Error("Your message could not be saved on this device. Keep this window open and try again.", { cause: error });
      }
    }
    set(value, replace);
  }, get, api);
}
