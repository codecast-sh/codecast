// The new-session sheet's create, watched after the sheet has closed
// (components/session/NewSessionSheet).
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { callerTells } from '@/lib/dispatchFailureNotice';
import { appAlert } from '@/lib/popups';
import { mobileCreateFailureDisposition } from '@/lib/durableCreatePolicy';
import { dispatchRefusalReason } from '@codecast/web/lib/dispatchRefusal';

// The sheet has already closed and the stub is on screen by the time a create
// can fail, so a failure is raised over whatever is showing. A parked create is
// durable and delivers on its own; anything else offers a retry under the same
// session_id (idempotent server side). Left alone, the stub still self-heals on
// its first send (awaitConvexId → ensureSessionCreated).
// The server's own reason leads the dialog when it gave one ("Studio cannot start a session without memory yet ..."), so a refusal
// the person can act on is not lost behind "didn't confirm".
export function refusedCreateBody(error: unknown): string {
  const reason = dispatchRefusalReason(String((error as { message?: unknown })?.message ?? error ?? ''), '').replace(/\.$/, '');
  return reason ? `${reason}. Retrying is safe.` : "The server didn't confirm the new session. Retrying is safe.";
}

export function watchSessionCreate(stubId: string, ready: Promise<string>, create: (stubId: string) => Promise<string>) {
  ready.catch((error) => {
    const store = useInboxStore.getState();
    if (store.getConvexId(stubId) || mobileCreateFailureDisposition(error) === "accepted-pending") return;
    console.warn("[session] create refused", error);
    // The dialog holds the Retry, so it speaks and the root line does not.
    callerTells(error);
    appAlert("Session didn't start", refusedCreateBody(error), [
      { text: "Not now", style: "cancel" },
      {
        text: "Retry",
        onPress: () => {
          const retry = create(stubId).then((convexId) => {
            if (convexId) store.resolveSessionId(stubId, convexId);
            return convexId;
          });
          store.trackSessionCreate(stubId, retry);
          watchSessionCreate(stubId, retry, create);
        },
      },
    ]);
  });
}
