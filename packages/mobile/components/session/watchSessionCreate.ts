// The new-session sheet's create, watched after the sheet has closed
// (components/session/NewSessionSheet).
import { retryPendingSend, useInboxStore } from '@codecast/web/store/inboxStore';
import { callerTells } from '@/lib/dispatchFailureNotice';
import { appAlert } from '@/lib/popups';
import { mobileCreateFailureDisposition } from '@/lib/durableCreatePolicy';
import { dispatchRefusalReason } from '@codecast/web/lib/dispatchRefusal';
import { isNoMemoryRefusal } from '@codecast/shared/contracts/noMemoryLaunch';

// The sheet has already closed and the stub is on screen by the time a create
// can fail, so a failure is raised over whatever is showing. A parked create is
// durable and delivers on its own; anything else offers a retry under the same
// session_id (idempotent server side). Left alone, the stub still self-heals on
// its first send (awaitConvexId → ensureSessionCreated).
// The server's own words lead the dialog only when the server spoke them: a message with the marker of a thrown refusal
// ("Uncaught Error:" / ConvexError, as `noMemoryRefusal` is thrown). Everything else (a validation error, a missing function, a
// request id alone, a dropped dispatch) says nothing a person can act on and keeps the old sentence, which is the only text that
// says "Retrying is safe". "Not authorized" and a server limit are not sentences for a person either, so they keep it too.
const REFUSAL_MARKER = /Uncaught (?:Convex)?Error:/;
const NOT_FOR_PEOPLE = /not authorized|single function execution|Convex limit/i;
const DIDNT_CONFIRM = "The server didn't confirm the new session. Retrying is safe.";

export function refusedCreateBody(error: unknown): string {
  const raw = String((error as { message?: unknown })?.message ?? error ?? '');
  if (!REFUSAL_MARKER.test(raw)) return DIDNT_CONFIRM;
  const said = raw.split(REFUSAL_MARKER).pop() ?? '';
  if (NOT_FOR_PEOPLE.test(said.split('\n')[0])) return DIDNT_CONFIRM;
  const reason = dispatchRefusalReason(raw, '').replace(/\[Request ID:[^\]]*\]/gi, '').replace(/\s+/g, ' ').trim();
  if (!reason) return DIDNT_CONFIRM;
  const sentence = reason.charAt(0).toUpperCase() + reason.slice(1);
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
}

// `withMemory` is the person's own press of "Start with memory", kept for every later retry of that start: the create goes out without
// the flag from then on. It is passed to `create` explicitly and never read back off the stub, so a retry whose stub row is gone or
// rekeyed still asks for what the person launched with (no memory); the flag only ever fails toward no memory.
export function watchSessionCreate(stubId: string, ready: Promise<string>, create: (stubId: string, withMemory?: boolean) => Promise<string>, withMemory = false) {
  ready.catch((error) => {
    const store = useInboxStore.getState();
    if (store.getConvexId(stubId) || mobileCreateFailureDisposition(error) === "accepted-pending") return;
    console.warn("[session] create refused", error);
    // The dialog holds the Retry, so it speaks and the root line does not.
    callerTells(error);
    const sendAgain = (memory: boolean) => {
      const retry = create(stubId, memory).then((convexId) => {
        if (convexId) store.resolveSessionId(stubId, convexId);
        return convexId;
      });
      store.trackSessionCreate(stubId, retry);
      watchSessionCreate(stubId, retry, create, memory);
    };
    // A start refused only because the machine cannot start a session without memory is not a dead end: the person may start it
    // with memory instead, by their own press and never on their behalf. The stub drops its mark and the re-send goes out without
    // the flag (and so does every later Retry of it); the typed message is still on the stub. Retry stands last, which makes it the
    // dialog's main button: the easy press keeps what the person asked for.
    const refusedForMemory = !withMemory && isNoMemoryRefusal(String((error as { message?: unknown })?.message ?? error ?? ''));
    appAlert("Session didn't start", refusedCreateBody(error), [
      { text: "Not now", style: "cancel" },
      ...(refusedForMemory ? [{ text: "Start with memory", onPress: () => { store.setStubNoMemory(stubId, false); sendAgain(true); } }] : []),
      { text: "Retry", onPress: () => sendAgain(withMemory) },
    ]);
  });
}

/** "Try again" on a failed bubble (retryPendingSend). In a session that never started it makes the create again from the stub, so the
 *  same machine refuses it the same way after a "Not now". That refusal opens the dialog with the way on here too, and answers `told`:
 *  the screen adds no line of its own. `again` is the screen's own Try again. Start with memory takes the stub's mark off first, and the
 *  create is made from the stub, so it goes out without the flag. */
export async function retryFailedBubble(id: string, clientId: string, text: string, again: () => void): Promise<Awaited<ReturnType<typeof retryPendingSend>> | "told"> {
  const retried = retryPendingSend(id, clientId, text);
  let told = false;
  // The create the retry just made, if it made one: read before anything is awaited.
  useInboxStore.getState().pendingSessionCreates[id]?.catch((error: unknown) => {
    if (!isNoMemoryRefusal(String((error as { message?: unknown })?.message ?? error ?? ''))) return;
    told = true;
    callerTells(error);
    appAlert("Session didn't start", refusedCreateBody(error), [
      { text: "Not now", style: "cancel" },
      { text: "Start with memory", onPress: () => { useInboxStore.getState().setStubNoMemory(id, false); again(); } },
      { text: "Retry", onPress: again },
    ]);
  });
  const status = await retried;
  return told ? "told" : status;
}
