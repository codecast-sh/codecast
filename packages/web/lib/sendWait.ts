// What a session's outgoing message is waiting on, read from the store's two
// homes for it, for every surface that draws the session's line
// (lib/sessionCardLine): a send the daemon has not confirmed (pendingMessages)
// and a message held for the end of the agent's turn (the shared queue in
// pendingMessageStatus). The line decides the words and whether the row offers
// to deliver it now; deliverNow is that press, the same stop the conversation's
// "Up next" makes.
import { convHasPendingSend } from "../store/inboxOverlays";
import { heldQueueRowsOf } from "./sharedQueue";

export type SendWaitStore = {
  pendingMessages?: Record<string, any[] | undefined>;
  pendingMessageStatus?: Record<string, any>;
};

export type SendWait = { pendingSend: boolean; heldForTurn: boolean };

export function sendWaitOf(st: SendWaitStore, id: string): SendWait {
  return {
    pendingSend: convHasPendingSend(st.pendingMessages?.[id]),
    heldForTurn: heldQueueRowsOf(st.pendingMessageStatus?.[id]).length > 0,
  };
}

/** One row's wake signature: changes only when what the line says about its send does. */
export function sendWaitSig(st: SendWaitStore, id: string): string {
  const w = sendWaitOf(st, id);
  return `${w.pendingSend ? 1 : 0}${w.heldForTurn ? 1 : 0}`;
}

let sigRefs: [unknown, unknown] | null = null;
let sigMemo = "";
/** Every session with a send waiting, for a list's wake signature: one string, recomputed only when either home changes. */
export function sendWaitWakeSig(st: SendWaitStore): string {
  if (sigRefs && sigRefs[0] === st.pendingMessages && sigRefs[1] === st.pendingMessageStatus) return sigMemo;
  const ids = new Set([...Object.keys(st.pendingMessages ?? {}), ...Object.keys(st.pendingMessageStatus ?? {})]);
  const parts: string[] = [];
  for (const id of ids) {
    const sig = sendWaitSig(st, id);
    if (sig !== "00") parts.push(`${id}:${sig}`);
  }
  sigRefs = [st.pendingMessages, st.pendingMessageStatus];
  sigMemo = parts.sort().join(",");
  return sigMemo;
}

/** How the row delivers it now: "held" releases the held line, then both stop the turn. */
export type DeliverNow = "held" | "in_input";

export type DeliverNowStore = {
  releaseQueued: (convId: string) => void;
  sendEscape: (convId: string) => Promise<unknown>;
};

/**
 * Stop the agent's turn so the waiting message goes in next. A held line is
 * released first (a stopped turn releases it on the server too,
 * managedSessions), and Escape stops the turn so the daemon takes the head of
 * the line; a message already in a busy agent's input goes in when the turn
 * stops.
 */
export function deliverNow(st: DeliverNowStore, convId: string, how: DeliverNow): void {
  if (how === "held") st.releaseQueued(convId);
  void st.sendEscape(convId).catch(() => {});
}
