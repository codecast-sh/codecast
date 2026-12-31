// Cross-window channels for the compose popup.
//
// The floating "New Session" palette is a SEPARATE Electron window with its own
// store, so a session started there is unknown to the main window until the
// server's row syncs. Two channels close that gap:
//   - handoff: the session's row and its first message, posted as the person
//     presses send, then every change to that send (lib/composeHandoff says
//     what each side does with it).
//   - started: the id and title of a session shipped fire and forget, for the
//     main window's recents.
//
// There is NO second send here: delivery stays on the popup's single durable
// outbox path, so a missed broadcast (the main window was closed) degrades to
// the server's own rows, never to a lost message. Same-origin only (palette +
// main share an origin); BroadcastChannel never crosses it.
import type { Message } from "../store/inboxStore";

/** One step of a session started in another window, keyed by its stub id. The
 *  first carries the rows; later ones carry only what moved. */
export type ComposeHandoff = {
  conversationId: string;
  rows?: { session?: Record<string, any>; conversation?: Record<string, any> };
  message?: Message;
  /** Bytes of the message's uploaded pictures, by storage id. */
  pictures?: Record<string, Blob>;
  /** The server id, once the create landed. */
  convexId?: string;
};

const HANDOFF_CHANNEL = "codecast-compose-handoff";
const HANDOFF_ACK_CHANNEL = "codecast-compose-handoff-ack";
const STARTED_CHANNEL = "codecast-compose-started";

function open(name: string): BroadcastChannel | null {
  if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") return null;
  try { return new BroadcastChannel(name); } catch { return null; }
}

function post(name: string, data: unknown): void {
  const ch = open(name);
  if (!ch) return;
  try { ch.postMessage(data); } finally { ch.close(); }
}

function subscribe<T extends { conversationId: string }>(name: string, cb: (info: T) => void): () => void {
  const ch = open(name);
  if (!ch) return () => {};
  const handler = (e: MessageEvent) => { if (e.data?.conversationId) cb(e.data as T); };
  ch.addEventListener("message", handler);
  return () => { ch.removeEventListener("message", handler); ch.close(); };
}

/** One channel for a whole handoff, so its steps arrive in order. */
export function openComposeHandoff(): { post: (step: ComposeHandoff) => void; close: () => void } {
  const ch = open(HANDOFF_CHANNEL);
  return { post: (step) => ch?.postMessage(step), close: () => ch?.close() };
}

export function subscribeComposeHandoff(cb: (step: ComposeHandoff) => void): () => void {
  return subscribe(HANDOFF_CHANNEL, cb);
}

/** The receiving window holds the session now and can show it. */
export function ackComposeHandoff(conversationId: string): void {
  post(HANDOFF_ACK_CHANNEL, { conversationId });
}

export function subscribeComposeHandoffAck(cb: (info: { conversationId: string }) => void): () => void {
  return subscribe(HANDOFF_ACK_CHANNEL, cb);
}

export type ComposeStarted = { conversationId: string; label?: string };

export function broadcastComposeStarted(info: ComposeStarted): void {
  post(STARTED_CHANNEL, info);
}

export function subscribeComposeStarted(cb: (info: ComposeStarted) => void): () => void {
  return subscribe(STARTED_CHANNEL, cb);
}
