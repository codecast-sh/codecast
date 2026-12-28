// A session started in the desktop's compose popup, handed to the other windows
// at the keypress: they file its row, draw its first message and can open it
// before the server has heard of either. The popup keeps the create and the
// send; the others only mirror them (noteSendOwnedElsewhere).
import { promptTitle } from "@codecast/shared/contracts/assistant";
import { isConvexId, noteSendOwnedElsewhere, SessionCreatePendingError, useInboxStore, type Message } from "../store/inboxStore";
import { rememberUploadedImage, uploadedImageBlob } from "./uploadedImages";
import { ackComposeHandoff, openComposeHandoff, subscribeComposeHandoff, subscribeComposeHandoffAck, type ComposeHandoff } from "./composeBridge";

/** How long either side follows a start that never settles. */
const FOLLOW_MS = 10 * 60_000;
/** How long a mirrored create counts as in flight; past it the store's own
 *  recovery (healStrandedStub) may take over. */
const CREATE_MS = 60_000;

const keyOf = (m: Message) => m._clientId || m._id;

/** A send by its client id, under whichever id holds it: the create landing
 *  moves it from the stub to the real one. */
function findSend(pending: Record<string, Message[]>, clientId: string): { id: string; row: Message } | undefined {
  for (const id in pending) {
    const row = pending[id].find((m) => keyOf(m) === clientId);
    if (row) return { id, row };
  }
  return undefined;
}

/** The pictures of a send that this window uploaded, so the other window
 *  paints them without asking the server. */
function picturesOf(message: Message): Record<string, Blob> {
  const out: Record<string, Blob> = {};
  for (const { storage_id } of message.images ?? []) {
    const blob = uploadedImageBlob(storage_id);
    if (storage_id && blob) out[storage_id] = blob;
  }
  return out;
}

/** The popup's side, called once the send is painted and the create is fired.
 *  Resolves to the stub id once a window holds the session and can show it;
 *  with no window there it never does, so race it against the server id. */
export function handOffComposeStart(stubId: string, ready: Promise<string>): Promise<string> {
  const store = useInboxStore.getState();
  const first = store.pendingMessages[stubId]?.find((m) => m.role === "user" && !m._isLocalQueue);
  if (!first) return new Promise(() => {});

  const channel = openComposeHandoff();
  let stopListening = () => {};
  const taken = new Promise<string>((resolve) => {
    stopListening = subscribeComposeHandoffAck((ack) => { if (ack.conversationId === stubId) resolve(stubId); });
  });
  channel.post({ conversationId: stubId, rows: { session: store.sessions[stubId], conversation: store.conversations[stubId] as any }, message: first, pictures: picturesOf(first) });

  let last = first;
  let seen = store.pendingMessages;
  let created = false;
  const stop = () => { clearTimeout(limit); unsubscribe(); stopListening(); channel.close(); };
  const stopWhenOver = () => { if (last._isFailed || (created && last._isSettled)) stop(); };
  const unsubscribe = useInboxStore.subscribe((state) => {
    if (state.pendingMessages === seen) return;
    seen = state.pendingMessages;
    const row = findSend(seen, keyOf(first))?.row;
    if (!row || row === last) return;
    const moved = row.images !== last.images;
    last = row;
    channel.post({ conversationId: stubId, message: row, ...(moved ? { pictures: picturesOf(row) } : {}) });
    stopWhenOver();
  });
  const limit = setTimeout(stop, FOLLOW_MS);
  // A create that did not land is told by its message (failed), or lands later
  // through the outbox and reaches every window as the server's row.
  ready.then((convexId) => {
    if (!isConvexId(convexId)) return;
    created = true;
    channel.post({ conversationId: stubId, convexId });
    stopWhenOver();
  }, () => {});
  return taken;
}

const creating = new Map<string, { land: (convexId: string) => void; fail: (error: unknown) => void }>();

/** A follow-up typed here while the create is out waits for that create
 *  (awaitConvexId) rather than issuing one of its own. */
function trackMirroredCreate(stubId: string): void {
  const ready = new Promise<string>((resolve, reject) => {
    const over = () => { clearTimeout(timer); creating.delete(stubId); };
    const timer = setTimeout(() => { over(); reject(new SessionCreatePendingError()); }, CREATE_MS);
    creating.set(stubId, { land: (id) => { over(); resolve(id); }, fail: (e) => { over(); reject(e); } });
  });
  useInboxStore.getState().trackSessionCreate(stubId, ready);
}

/** The receiving side: one step of a handoff, applied through the store's own
 *  actions. Every step may meet a store the server's rows reached first. */
export function applyComposeHandoff({ conversationId: stubId, rows, message, pictures, convexId }: ComposeHandoff): void {
  for (const id in pictures) rememberUploadedImage(id, pictures[id]);
  const store = useInboxStore.getState();
  if (rows && message) {
    const clientId = keyOf(message);
    noteSendOwnedElsewhere(clientId);
    const known = store.getConvexId(stubId);
    const id = known ?? stubId;
    if (!known) {
      if (rows.session && !store.sessions[stubId]) store.syncRecord("sessions", stubId, rows.session);
      if (rows.conversation && !store.conversations[stubId]) store.syncRecord("conversations", stubId, rows.conversation);
      trackMirroredCreate(stubId);
    }
    if (!store.messages[id]?.some((m) => m.client_id === clientId)) {
      store.addOptimisticMessage(id, message.content ?? "", message.images as any, clientId, message.timestamp);
    }
    store.recordRecentVisit({ kind: "session", key: id, label: promptTitle(message.content) || undefined }, { belowCurrent: true });
    ackComposeHandoff(stubId);
    return;
  }
  if (message) {
    const clientId = keyOf(message);
    // Gone from here once its echo landed in this window's transcript.
    const id = findSend(store.pendingMessages, clientId)?.id;
    if (id) {
      if (message.images) store.resolvePendingUploads(id, clientId, message.images as any);
      if (message._dispatchContent) store.stampPendingDispatchContent(id, clientId, message._dispatchContent);
      if (message._isSettled) store.settleOptimisticMessage(id, clientId);
      if (message._isFailed) store.markOptimisticAsFailed(id, clientId);
    }
    if (message._isFailed) creating.get(stubId)?.fail(new Error("The session could not be created"));
  }
  if (convexId) {
    if (store.sessions[stubId] || store.conversations[stubId]) store.resolveSessionId(stubId, convexId);
    creating.get(stubId)?.land(convexId);
  }
}

export function receiveComposeHandoffs(): () => void {
  return subscribeComposeHandoff(applyComposeHandoff);
}
