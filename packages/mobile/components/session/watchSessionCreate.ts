// The new-session sheet's create, watched after the sheet has closed
// (components/session/NewSessionSheet).
import { useInboxStore } from '@codecast/web/store/inboxStore';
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

export function watchSessionCreate(stubId: string, ready: Promise<string>, create: (stubId: string) => Promise<string>) {
  ready.catch((error) => {
    const store = useInboxStore.getState();
    if (store.getConvexId(stubId) || mobileCreateFailureDisposition(error) === "accepted-pending") return;
    console.warn("[session] create refused", error);
    // The dialog holds the Retry, so it speaks and the root line does not.
    callerTells(error);
    const sendAgain = () => {
      const retry = create(stubId).then((convexId) => {
        if (convexId) store.resolveSessionId(stubId, convexId);
        return convexId;
      });
      store.trackSessionCreate(stubId, retry);
      watchSessionCreate(stubId, retry, create);
    };
    // A start refused only because the machine cannot start a session without memory is not a dead end: the person may start it
    // with memory instead, by their own press and never on their behalf. The stub drops its mark and the create (which reads the
    // stub) goes out without the flag; the typed message is still on the stub.
    const refusedForMemory = isNoMemoryRefusal(String((error as { message?: unknown })?.message ?? error ?? ''));
    appAlert("Session didn't start", refusedCreateBody(error), [
      { text: "Not now", style: "cancel" },
      { text: "Retry", onPress: sendAgain },
      ...(refusedForMemory ? [{ text: "Start with memory", onPress: () => { store.setStubNoMemory(stubId, false); sendAgain(); } }] : []),
    ]);
  });
}
