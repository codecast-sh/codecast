// Sends another window of this app is carrying out, drawn here from its copy
// (lib/composeHandoff). That window expands mentions and finishes uploads
// before it dispatches, and the server keeps the first payload per client id,
// so an automatic redrive from here could win with the wrong one. A person's
// Retry here takes the send over (retryPendingSend), and so does the end of
// that window (recoverSendOwnedElsewhere). In memory only: after a reload the
// journaled row is anyone's to send again.
import type { Message } from "./inboxStore";

export const sendsOwnedElsewhere = new Set<string>();

/** Whether a send must hold: another window carries it out, or carries out an
 *  earlier one in its conversation. Sent now, the agent would start on the
 *  follow-up without the words it follows. */
export function heldByAnotherWindow(rows: Message[] | undefined, clientId: string): boolean {
  if (sendsOwnedElsewhere.has(clientId)) return true;
  for (const m of rows ?? []) {
    const id = m._clientId || m._id;
    if (id === clientId) return false;
    if (sendsOwnedElsewhere.has(id) && !m._isSettled && !m._isFailed) return true;
  }
  return false;
}

/** Resolves once every earlier send another window carries out has reached the
 *  server, failed, or come back to this window. `rows` reads the conversation's
 *  pending messages as they stand. */
export async function afterSendsOwnedElsewhere(rows: () => Message[] | undefined, clientId: string): Promise<void> {
  while (heldByAnotherWindow(rows(), clientId)) await new Promise((r) => setTimeout(r, 100));
}

/** The sim's seam (store/__tests__/sim/windowSlots.ts): each browser window
 *  holds its own set. */
export const __sendsOwnedElsewhereSimSlots = () => ({
  fresh: () => ({ sendsOwnedElsewhere: new Set<string>() }),
  get: () => ({ sendsOwnedElsewhere: new Set(sendsOwnedElsewhere) }),
  set: (s: { sendsOwnedElsewhere: Set<string> }) => {
    sendsOwnedElsewhere.clear();
    for (const id of s.sendsOwnedElsewhere) sendsOwnedElsewhere.add(id);
  },
});
