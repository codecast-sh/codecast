// Bringing back a Convex socket the OS killed while the app was suspended.
//
// iOS suspends the app's JS and usually kills its socket while it is away. The
// socket can still say "ready" when the app runs again: the OS hands over the
// messages it buffered before suspension, so even the last message time looks
// fresh, and Convex only notices after 60 s without a server message. Its own
// reconnect after a close waits on a retry backoff of up to 16 s. Two moments
// cannot wait that long: a return to the foreground (lib/foregroundResume) and
// a ring woken by a VoIP push while the phone stays locked (lib/calls/callKit),
// whose "answered elsewhere" update would otherwise arrive after the ring's
// own 45 s timeout.
import { convex } from './convex';
import { socketStats } from './socketStats';

// A live socket answers a fresh query well inside this.
const PROOF_WINDOW_MS = 5_000;
// A connect attempt older than this is restarted.
const STALLED_CONNECT_MS = 3_000;

// Convex's socket manager. Internal API, so every call is guarded: a client
// that renames it simply keeps its own reconnect timing.
function socketManager(): any {
  return (convex as any)?.sync?.webSocketManager ?? null;
}

/** The socket manager's state ("ready", "connecting", "disconnected", ...). */
export function socketState(): string {
  const state = socketManager()?.socket?.state;
  return typeof state === 'string' ? state : 'unknown';
}

// Replace the socket now. Convex's own close schedules the new socket on its
// retry backoff, so the scheduled retry is cancelled and the connect starts
// immediately.
function reconnectNow() {
  const manager = socketManager();
  if (!manager) return;
  if (manager.socket?.state !== 'disconnected') manager.closeAndReconnect?.('InactiveServer');
  manager.tryReconnectImmediately?.();
}

/**
 * Reconnect now if the socket is down or stalled; if it says "ready", prove
 * it. `probe` starts a query whose answer cannot come from the client's cache
 * (arguments no one has asked before) and returns a check that says whether
 * the server answered; no answer inside the window means the socket is dead.
 * A null probe skips the proof.
 */
export function nudgeSocket(probe: () => (() => boolean) | null): void {
  const state = socketState();
  if (state === 'disconnected') {
    reconnectNow();
    return;
  }
  // A connect attempt made while the network was gone can sit in its TCP
  // handshake well past the network's return.
  if (state === 'connecting') {
    if (Date.now() - socketStats.lastConnectAt > STALLED_CONNECT_MS) reconnectNow();
    return;
  }
  if (state !== 'ready') return;
  const answered = probe();
  if (!answered) return;
  setTimeout(() => {
    if (!answered() && socketState() === 'ready') reconnectNow();
  }, PROOF_WINDOW_MS);
}
