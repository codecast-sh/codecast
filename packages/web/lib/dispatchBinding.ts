// The store's server dispatch binding and its failure handler, outside React.
//
// useEnsureDispatch wires these into the live store through a Convex
// useMutation; the multiplayer simulator (docs/architecture/multiplayer-sim-harness.md)
// wires the same two functions to a simulated client. One copy of the ack
// protocol and of the failure rules, whoever transports the call.
import type { DispatchFn } from "@platform/engine";
import { stampDeliveryReceipts } from "./syncDeliveryReceipts";
import { toast } from "sonner";
import { humanizeConvexError } from "@codecast/shared/contracts";
import { isChatRoomRefusal, releaseHeldAnswer, useInboxStore } from "../store/inboxStore";
import { isPermanentDispatchError, isRefusedDispatchError } from "../store/mutativeMiddleware";
import { dropRejectedOrgIntent } from "../store/orgSlice";
import { isAckSettledLockKey } from "../store/ackSettledLocks";
import { CODE_CHANGE_ACTIONS } from "../store/codeChangesSlice";
import { PRIORITY_ACTIONS } from "../store/prioritiesSlice";
import { deleteNowNotSent, endPress, settleDeleteNowAnswer, pressKeyOf, tellDeleteNowFailure } from "../store/temporaryDelete";
import { reviewConnected } from "../store/temporaryReview";
import { refuseKeep } from "../store/keepNotes";
import { temporaryErrorText } from "./temporaryErrors";
import { forgetPaint, learnRev, reportMarkIgnored, requestTailRefetch } from "../store/temporarySlice";
import { offerRollbackToHost, offerRowsToHost } from "../store/syncReplication";
import { recordSessionCommandDispatchError, SESSION_COMMAND_ACTIONS } from "./sessionCommands";
import { settlePlanPress } from "./planReviewPress";
import { deadRecordingPress } from "./calls/recordingPress";
import { storableActionArgs } from "./tabSafePath";
import { getWriteLog, recordWrite } from "../store/writeLog";
import { captureError } from "./analytics";
import { featureOffMessage } from "@platform/flags";
import { TEAM_FEATURE_CATALOG } from "./teamFeatureRule";

/** The temporary-session writes that paint a whole row (or the idle limit), which the engine's rollback does not tee back to the host (store temporarySlice). */
const TEMPORARY_ROW_ACTIONS: ReadonlySet<string> = new Set(["markTemporary", "keepTemporary", "dismissTemporaryNotice", "setTemporaryIdle"]);

/** The server refused Delete now (busy, revived by a new message, or kept) and this window took its paint back: tell the host, which
 *  holds the paint this window mirrored to it. A busy answer writes nothing on the server and an active row carries no clock, so no
 *  push may ever come to correct the host. The hiding goes first and whether or not the row is still here (a Keep on another device
 *  took it out of the feed, and the host's hiding would stay), as a rollback, which releases the host's locks on it. The row and its
 *  phase go only when this window painted them. */
function offerDeleteNowRefusal(action: string, id: string, before: ReturnType<typeof useInboxStore.getState>): void {
  for (const key of ["sessions", "conversations"] as const) offerRollbackToHost(action, key, "temporary_expired_at", { [id]: before[key][id] });
  const painted = before.temporarySessions[id];
  // No row was painted or none was taken back here (a replay in a window that never painted): the host is not told of a row.
  if (!painted || painted === useInboxStore.getState().temporarySessions[id]) return;
  offerRollbackToHost(action, "temporarySessions", "phase", { [id]: painted });
  offerRowsToHost(action, "temporarySessions", [id]);
}

/**
 * The server kept a teammate's words for the session's owner, who is in it
 * (convex teamSuggestions.parkForAttendingOwner): no turn will echo this send,
 * so its bubble leaves, and the suggestion shows where the words are. The
 * answer comes bare, or inside the send's command receipt.
 */
function noteSendWaitsForOwner(args: any, res: any): void {
  if (!(res?.suggestion_id ?? res?.result?.suggestion_id) || !Array.isArray(args)) return;
  const [convId, , , clientId] = args;
  if (typeof convId !== "string" || typeof clientId !== "string") return;
  useInboxStore.getState().retireSuggestedSend(convId, clientId);
  toast("The owner is in this session, so your message waits for them", { id: `suggested:${convId}` });
}

/** The args of one `dispatch:dispatch` mutation call. */
export type DispatchCallArgs = {
  action: string;
  args: any;
  patches?: any;
  result?: any;
  ack_positions?: true;
};

/**
 * The sync-log ack opt-in latch. It flips false the first time the server
 * rejects the ack_positions arg (see the fallback in makeDispatchBinding), and
 * stays false for every binding that shares the object.
 */
export type DispatchAckState = { ackFlagSupported: boolean };

export function newDispatchAckState(): DispatchAckState {
  return { ackFlagSupported: true };
}

/**
 * The locks this write's acknowledgement settles. An owners change, a priority
 * control, a code change edit and a model preference operation settle all of theirs. A decision's answer, which the server
 * drops when it comes late, is known by its locks, whichever action gave it:
 * the decision's own page, Ship on a change card, Apply or Keep on a proposal.
 */
function locksSettledByAck(action: string, locks: ReadonlyArray<{ key: string; lock: string }> = []): string[] {
  const all = action === "applySessionOwners" || action === "keepTemporary" || action === "setModelPreference" || PRIORITY_ACTIONS.has(action) || CODE_CHANGE_ACTIONS.has(action);
  // createSession paints a priority's orchestrator (its other locks are its own): the server may have seated none.
  const settles = (key: string) => key.startsWith("sessionDecisions:") || (action === "createSession" && key.startsWith("priorities:"));
  return locks.filter((l) => all || (settles(l.key) && isAckSettledLockKey(l.key))).map((l) => l.lock);
}

/**
 * The function `_setDispatch` takes: sends one dispatch through `call` (the
 * `dispatch:dispatch` mutation) and unwraps the sync-log ack envelope.
 */
export function makeDispatchBinding(
  call: (args: DispatchCallArgs) => Promise<any>,
  state: DispatchAckState = newDispatchAckState(),
): DispatchFn {
  return (action, raw, patches, result, _commandId, meta) => {
    // The lock ids the send planted: its acknowledgement is stamped on exactly those.
    const lockIds = meta?.locks ? new Set(meta.locks.map((l) => l.lock)) : undefined;
    // A tab address leaves the browser in its storable form, as the outbox row keeps it (lib/tabSafePath).
    const args = storableActionArgs(action, raw);
    // A Record or Stop press that is no longer a moment never leaves the
    // browser: refused here as final, so the outbox drops it instead of
    // delivering it into a room nobody is still asking to film.
    const dead = deadRecordingPress(action, args);
    if (dead) return Promise.reject(dead);
    const settle = recordWrite(action, args, patches);
    return send(action, args, patches, result, lockIds).then(
      (res) => {
        settle({ ok: true });
        if (action === "answerDecision") releaseHeldAnswer(args?.[0], true);
        if (action === "sendMessage") noteSendWaitsForOwner(args, res);
        // The server has the write: the locks it planted settle on whatever
        // the server answers since (store settleAckedLocks).
        const settled = locksSettledByAck(action, meta?.locks);
        if (settled.length) useInboxStore.getState().settleAckedLocks(settled);
        // A refused plan answer comes back as a result, from the outbox too, when nobody waits for it.
        if (action === "answerPlanReview") settlePlanPress(args, res);
        // The Keep's own lock on the row goes and the kept row comes in, here and on the host (which holds the lock its mirror planted).
        if (action === "keepTemporary" && typeof args?.[0] === "string") {
          useInboxStore.getState().settleKept(args[0], res);
          offerRowsToHost(action, "temporarySessions", [args[0]]);
        }
        // The revision the server left the row at: what the next press of this window names (a row the feed does not hold has no other).
        if ((action === "markTemporary" || action === "keepTemporary" || action === "deleteTemporaryNow") && typeof args?.[0] === "string") learnRev(args[0], res?.rev);
        if (action === "deleteTemporaryNow") {
          const before = useInboxStore.getState();
          settleDeleteNowAnswer(before, args?.[0], res, lockIds, pressKeyOf(result));
          if (res?.status === "busy" || res?.status === "permanent" || res?.status === "revived" || res?.status === "changed" || res?.status === "stale") offerDeleteNowRefusal(action, args?.[0], before);
          // Refused because the window's messages differ from the server's (one nobody saw change: a row edited while the window was
          // closed, a message the window drops): read the end of the session again once, so the next press names what the server holds.
          if ((res?.status === "revived" || res?.status === "changed") && !res.replay) requestTailRefetch(args?.[0]);
        }
        // The server answered a Make temporary, so its paint is settled (a refusal for good restores what it painted over, until then).
        if (action === "markTemporary" && typeof args?.[0] === "string") forgetPaint(args[0]);
        // The lock a dismissal left on the row goes. The host needs nothing from this window: the row's removal reached it as the
        // dismissal was pressed, and it plants no lock for a removal (the test "an answered dismiss" of temporarySettle).
        if (action === "dismissTemporaryNotice" && typeof args?.[0] === "string") useInboxStore.getState().settleDismissed(args[0]);
        // A Make temporary the server ignored (sent again after a Keep): the row this window painted is the kept row, here and on the host.
        if (action === "markTemporary" && res?.ignored && typeof args?.[0] === "string") {
          useInboxStore.getState().settleMarkIgnored(args[0], res);
          offerRowsToHost(action, "temporarySessions", [args[0]]);
          // Ignored because the session was kept since the person looked, not as a replay: they pressed it and nothing happened,
          // so they read why. A press ignored for this is not remembered, so its resend is told too, once per send.
          if (res.reason === "kept") reportMarkIgnored();
        }
        return res;
      },
      // A Delete now that did not get through is not queued for later: the person was told it needs a connection, and a send the connection held back is refused by the server's clock (PRESS_MAX_AGE_MS).
      (err) => {
        settle({ err });
        if (action !== "deleteTemporaryNow") throw err;
        // Every failure of Delete now is final: it is not queued for later (the person was told, here or by the toast below).
        const id = args?.[0];
        const failure = deleteNowNotSent(action, err, isRefusedDispatchError(err), reviewConnected(id));
        const end = endPress(result, id);
        // Taken back once this handler returns (the engine puts the phase back then), unless a second press of the session is in flight.
        if (typeof id === "string" && !end.others) {
          setTimeout(() => {
            useInboxStore.getState().settleDeleteNow(id, { status: "changed" });
            offerRowsToHost(action, "temporarySessions", [id]);
          }, 0);
        }
        // A press nobody waits for (it gave up, or a reload sent it again) tells its own failure, with the session's name. One the
        // person overtook (a Keep) says nothing.
        if (!end.told) tellDeleteNowFailure(useInboxStore.getState().sessions?.[id]?.title ?? undefined, temporaryErrorText(failure));
        throw failure;
      },
    );
  };

  function send(action: string, args: any, patches: any, result: any, lockIds?: ReadonlySet<string>): Promise<any> {
    // Sync-log write acks (docs/architecture/sync-log-migration.md D8).
    // The flag is a binding concern added at call time, so outbox rows
    // persisted by older bundles get it on redrive too. The envelope is
    // unwrapped HERE and the store owns the protocol (stampSyncAck);
    // the engine sees the same inner result shape as before.
    const sentAt = Date.now();
    const unwrap = (res: any) => {
      if (res && typeof res === "object" && "__syncAckV1" in res) {
        if (Array.isArray(res.__syncAckV2)) {
          stampDeliveryReceipts(useInboxStore.getState(), patches, res.__syncAckV2, sentAt, lockIds);
        }
        const ack = res.__syncAckV1;
        // Every window stamps its own locks, the host and a follower alike:
        // the follower never stamps a CURSOR (syncMeta replicates from the
        // host, docs/architecture/sync-host.md), and the replicated cursor
        // advancing is what retires its acked locks (syncReplication).
        if (Array.isArray(ack) && ack.length && patches) {
          useInboxStore.getState().stampSyncAck(patches, ack, sentAt, { lockIds });
        }
        return res.result;
      }
      return res;
    };
    if (!state.ackFlagSupported) {
      return call({ action, args, patches, result });
    }
    return call({ action, args, patches, result, ack_positions: true })
      .then(unwrap)
      .catch((error: any) => {
        // Version-skew self-heal: a deployed convex without the optional
        // ack_positions field rejects EVERY flagged dispatch with an
        // ArgumentValidationError naming the extra field, and dispatch is
        // the sole write chokepoint, so without this fallback that skew (a
        // convex revert after web shipped) is a total write outage. Latch
        // off and re-issue the identical call unflagged: one extra
        // round-trip for the whole session, and convergence falls back to
        // value-echo retirement (a permanent invariant). Scoped tightly:
        // retrying on any validation error would double-fire genuinely
        // malformed dispatches.
        const msg = String(error?.message ?? error);
        if (/ArgumentValidationError/i.test(msg) && /ack_positions/.test(msg)) {
          state.ackFlagSupported = false;
          console.warn("[sync] server lacks ack_positions; falling back to unflagged dispatch");
          return call({ action, args, patches, result });
        }
        throw error;
      });
  }
}

// Actions whose caller reverts the painted change and says why in its own
// words (hooks/useRoomRecording, lib/calls/guestDoorActions): the generic
// "didn't go through" line would tell the person the same refusal twice.
const CALLER_REPORTED_ACTIONS = new Set([
  "setRoomRecording",
  "deleteCallRecording",
  "setCallShareVideo",
  "setCallAgentFace",
  "setCallAgentMuted",
  // Delete now: its press (or the binding's own error path) says it once, in the words of what failed (store/temporaryDelete).
  "deleteTemporaryNow",
  "admitGuestKnock",
  "denyGuestKnock",
  "removeCallGuest",
  // The meeting link field takes its stub back, puts the link back and says the server's words (calls MeetingBotField).
  "sendMeetingBot",
  // The trigger form stays open with the server's reason in it (app/triggers/page).
  "editTriggerChecked",
  // Re-ask: the button reads "Re-ask refused" with the server's words on hover (components/line/widgets/ReaskRun).
  "reaskDecision",
  "trialReask",
  // A plan card's answer: its bar takes the press back and says why (components/PlanReviewBar).
  "answerPlanReview",
  // Live artifact writes: the live layer puts the rows back and says "Not saved: <why>" once per write.
  "applyLiveOps",
  "liveSendOps",
]);

// The quote record's writes (store saveQuoteDrafts / removeQuoteDrafts). The
// composer's batch is the person's state and works the same without them, so
// a refusal (a backend from before quoteDrafts, a conversation since lost) is
// news to nobody: no toast, no failure mark, no error report.
// A plan's notes (savePlanNotes / removePlanNotes) are kept the same way, for a server from before plan rounds.
// A thread's read mark is bookkeeping too: a refusal (the room or the message
// is gone) leaves the old mark standing.
const QUIET_ACTIONS = new Set(["saveQuoteDrafts", "removeQuoteDrafts", "markChatThreadViewed", "savePlanNotes", "removePlanNotes"]);

// chat.markRead's refusal of a marker that was deleted or sits in another
// room, from servers deployed before markRead stopped refusing it.
const STALE_READ_MARKER = "That message is not in this channel";
// chat.openDm's refusal in a team whose chat is off (requireTeamFeature).
const CHAT_OFF = featureOffMessage(TEAM_FEATURE_CATALOG, "chat");

// Refusals the dispatch failure toast (providers.tsx DispatchFailureToast)
// has already told the person about. The engine hands the caller the same
// error object it reported, so a caller's own catch can stay quiet instead of
// toasting the raw server text a second time.
const reportedFailures = new WeakMap<object, DispatchFailureRecord>();

type DispatchFailureRecord = { action: string; args: any; message: string; at: number };

/** The store's record of this dispatch error (`lastDispatchFailure`), when the failure toast was told of it. */
export const reportedDispatchFailure = (error: unknown): DispatchFailureRecord | undefined =>
  typeof error === "object" && error !== null ? reportedFailures.get(error) : undefined;

/** Whether the person already heard about this dispatch error from the failure toast. */
export function wasDispatchFailureReported(error: unknown): boolean {
  return reportedDispatchFailure(error) !== undefined;
}

import { dispatchRefusalReason } from "./dispatchRefusal";
export { dispatchRefusalReason };

/**
 * A caller's toast for a failed write: nothing when the failure toast already
 * said it, otherwise the refusal's reason, never the raw Convex error with its
 * request id and stack.
 */
export function toastWriteError(error: unknown, fallback: string): void {
  if (wasDispatchFailureReported(error)) return;
  const reason = dispatchRefusalReason(humanizeConvexError(error, ""), fallback);
  toast.error(reason.charAt(0).toUpperCase() + reason.slice(1));
}

/** The handler `_setDispatchError` takes: a dispatch gave up after its retries. */
export function applyDispatchFailure(action: string, error: unknown, args?: unknown): void {
  if (action === "answerDecision" && Array.isArray(args) && isPermanentDispatchError(error)) releaseHeldAnswer(args[0], false);
  if (action === "answerPlanReview" && isPermanentDispatchError(error)) settlePlanPress(args, { error: dispatchRefusalReason(humanizeConvexError(error, "")) }, false);
  if (QUIET_ACTIONS.has(action)) {
    console.warn(`[sync] ${action} not recorded`, error);
    return;
  }
  // A read mark is bookkeeping nobody asked for, so its refusal is news
  // about the cache, not about an action, and nothing to report. A room the
  // server no longer shows this viewer (left, removed, the team's chat off)
  // is retired locally; a marker that is gone or in another room just leaves
  // the old mark standing. "Mark channel read didn't go through" names no
  // action the user took.
  if (action === "markChannelRead" && Array.isArray(args) && typeof args[0] === "string") {
    if (isChatRoomRefusal(error)) {
      console.warn(`[sync] ${action} refused: room gone`, error);
      useInboxStore.getState().retireChatChannel(args[0]);
      return;
    }
    if (humanizeConvexError(error, "") === STALE_READ_MARKER) {
      console.warn(`[sync] ${action} refused: stale marker`, error);
      return;
    }
  }
  // A DM open in a team whose chat is off asked for a room the server will
  // never make. The surface that asked should not have drawn (an off feature
  // has no UI), so the stub it painted goes and nothing is reported.
  if (action === "dispatchOpenDm" && Array.isArray(args) && typeof args[0] === "string"
    && humanizeConvexError(error, "") === CHAT_OFF) {
    console.warn(`[sync] ${action} refused: chat off`, error);
    useInboxStore.getState().retireChatChannel(args[0]);
    return;
  }
  console.error(`[sync] dispatch failed after retries: ${action}`, error);
  // The write the person (or an effect) asked for never landed. Report it with
  // the window's recent write trail, so the report names what led up to it.
  captureError(error instanceof Error ? error : new Error(String(error)), {
    source: "dispatch",
    action,
    target: Array.isArray(args) && typeof args[0] === "string" ? args[0] : undefined,
    permanent: isPermanentDispatchError(error),
    recentWrites: getWriteLog().slice(-15).map((e) => `${new Date(e.ts).toISOString()} ${e.action} ${e.source}${e.key ? `(${e.key})` : ""} ${e.ids.join(",")}${e.err ? ` ERR ${e.err}` : ""}`),
  });
  // COMMAND_ID_REUSED on a send means the server already holds a receipt
  // for this client id: the message was delivered; only a redrive that
  // rebuilt the payload with different bytes (e.g. a pending row persisted
  // before mention expansion was recorded) got refused. Surfacing it would
  // toast "didn't go through" and mark a delivered bubble as failed.
  if (action === "sendMessage" && /COMMAND_ID_REUSED/.test(String((error as Error)?.message ?? error))) {
    return;
  }
  useInboxStore.setState(s => ({ dispatchErrors: s.dispatchErrors + 1 }));
  // A permanent rejection is dropped from the outbox (no re-drive will
  // land it), so it's the user's only chance to hear their action didn't
  // take: record it for the platform's feedback surface to render.
  if (isPermanentDispatchError(error) && !CALLER_REPORTED_ACTIONS.has(action)) {
    // An org edit the rail rejected for good has no echo coming: stop
    // replaying its intent, put the draft back, and say so. Only here: a
    // transient exhaustion (a backend timeout) leaves the parked outbox
    // row to re-drive, so its intent stays open and the echo settles it;
    // reverting it would put a ghost back while the accept still lands.
    for (const text of dropRejectedOrgIntent(useInboxStore.getState(), action, args, error)) toast.error(text);
    // A refused wait has no echo coming and no lock to roll back. A follower
    // teed the painted wait to the host, so the rollback goes there too.
    if (action === "addWait" && Array.isArray(args) && typeof args[0] === "string" && typeof args[1]?.id === "string") {
      const before = useInboxStore.getState().tasks;
      useInboxStore.getState().rollbackWait(args[0], args[1].id);
      offerRollbackToHost(action, "tasks", "waits", before);
    }
    // A refused temporary-session write painted a row (or the idle limit) with no lock, and the engine's rollback tees no row to the
    // host, whose mirror would stay with no push coming. The rollback runs once this handler returns: offer what the window holds then.
    if (TEMPORARY_ROW_ACTIONS.has(action) && Array.isArray(args)) {
      if (action === "keepTemporary" && typeof args[0] === "string") refuseKeep(args[0]);
      const ids = action === "setTemporaryIdle" ? null : typeof args[0] === "string" ? [args[0]] : [];
      // A Make temporary refused for good paints nothing the server will ever confirm: the kept row it replaced comes back.
      setTimeout(() => {
        if (action === "markTemporary" && typeof args[0] === "string") useInboxStore.getState().restoreRefusedMark(args[0]);
        offerRowsToHost(action, action === "setTemporaryIdle" ? "temporarySettings" : "temporarySessions", ids);
      }, 0);
    }
    // A refused daemon command has no echo coming: its painted row ends failed.
    if (SESSION_COMMAND_ACTIONS.has(action) && Array.isArray(args) && typeof args[0] === "string") {
      recordSessionCommandDispatchError(args[0], error);
    }
    const failure = { action, args, message: String((error as Error)?.message ?? error), at: Date.now() };
    if (typeof error === "object" && error !== null) reportedFailures.set(error, failure);
    useInboxStore.setState({ lastDispatchFailure: failure });
  }
  if (action === "sendMessage" && Array.isArray(args)) {
    // Args mirror dispatch.sendMessage: [conversation_id, content, image_ids, client_id].
    const [convId, , , clientId] = args as [string?, unknown?, unknown?, string?];
    // The optimistic bubble is the only copy of the user's text once the
    // server rejects the send (nothing was written). Mark it failed so the
    // reconcile prune keeps it and the thread shows "Failed to send"
    // instead of silently dropping what the user typed.
    if (typeof convId === "string" && typeof clientId === "string") {
      useInboxStore.getState().markOptimisticAsFailed(convId, clientId);
    }
    // A send into a conversation whose server row was deleted (cached ghost).
    // Flag it so the view can offer "restore" instead of failing silently.
    if (typeof convId === "string" && /conversation_deleted/.test(String(error))) {
      useInboxStore.getState().markServerDeleted(convId);
    }
  }
  // The same rule for a chat send, through the same one mechanism. Args
  // mirror dispatchChatSend: [channel_id, content, client_id, opts]. The
  // optimistic row is the only copy of what was typed, so mark it failed:
  // the message then renders with its retry affordance instead of sitting
  // there looking sent. A retry re-dispatches the SAME client id, which
  // chat.sendMessage dedupes, so this can never double-post. The reason
  // is the server's own line ("Channel not found", "This channel is
  // archived"), not the client wrapper, so the row can say WHY.
  if (action === "dispatchChatSend" && Array.isArray(args)) {
    const clientId = args[2];
    if (typeof clientId === "string") {
      useInboxStore.getState().markChatSendFailed(clientId, humanizeConvexError(error, ""));
    }
  }
}
