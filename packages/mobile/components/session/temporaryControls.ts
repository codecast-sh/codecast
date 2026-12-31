// What a person can do to a temporary session on the phone, kept free of React Native so the decisions test directly
// (temporaryControls.test.ts). Keep is one press. Delete now asks first with a destructive button, since it hides the session at
// once and its rows go a day later, and the screen of the session is left (`onDeleted`, which the screen supplies: lib/leaveSessionScreen). A refusal from the server (the agent still runs) reads out
// in an alert, as does a refused mark after a create (the phone mounts no toaster, so the store's default toast would show nothing).
import { useI18n } from '@codecast/web/hooks/useI18n';
import { releaseDeleteWitness, setTemporaryMarkFailureReporter } from '@codecast/web/store/temporarySlice';
import { reviewConnected, startDeleteNow } from '@codecast/web/store/temporaryReview';
import { tActive } from '@codecast/shared/i18n';
import { useKeepOnExpiredNote } from '@codecast/web/hooks/useKeepOnExpiredNote';
import { useExpiredOwnerMark, useTemporaryComposerWords, useTemporaryDeleteWords, useTemporaryMark } from '@codecast/web/hooks/useTemporarySessions';
import { wasDispatchFailureReported } from '@codecast/web/lib/dispatchBinding';
import { temporaryErrorText } from '@codecast/web/lib/temporaryErrors';
import { isConvexId } from '@codecast/web/lib/entityLinks';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { isParkedDispatchError } from '@codecast/web/store/mutativeMiddleware';
import { NoAnswerError, refusalWords, refusedTitle, setDeletedReporter, setDeleteNowFailureReporter, setDeleteNowRefusalReporter, settledDeleteNow } from '@codecast/web/store/temporaryDelete';
import { isPrivateForTemporary } from '@codecast/shared/contracts/temporarySessions';
import { appAlert } from '@/lib/popups';

type SessionLike = { user_id?: unknown; parent_conversation_id?: unknown; is_subagent?: boolean; is_private?: boolean; team_visibility?: string | null; team_id?: unknown };
type Translate = ReturnType<typeof useI18n>['t'];
type Store = Pick<ReturnType<typeof useInboxStore.getState>, 'keepTemporary' | 'deleteTemporaryNow' | 'settleDeleteNow' | 'markTemporary' | 'dismissTemporaryNotice' | 'leaveDeletedSession'>;

// One telling per refusal: what the app's own line (lib/dispatchFailureNotice) already said is not said again in an alert.
setTemporaryMarkFailureReporter((e) => { if (!wasDispatchFailureReported(e)) appAlert(tActive('Could not make this session temporary'), temporaryErrorText(e)); });

// A Delete now the outbox sent again after its press was gone: the answer's refusal is told here, in the press's own words.
setDeleteNowRefusalReporter((outcome, _id, title) => appAlert(
  refusedTitle(title),
  refusalWords(outcome),
));

// A Delete now nobody waits for that failed, or was deleted (with Undo), is told here too: the phone mounts no toaster.
setDeleteNowFailureReporter((title, words) => appAlert(refusedTitle(title), words));
setDeletedReporter((title, undo) => appAlert(
  tActive('Deleted: {title}', { title: title || tActive('This session') }),
  tActive('It stays in Recently expired for a day. Undo keeps it.'),
  [{ text: tActive('Undo'), onPress: () => { void undo(); } }, { text: 'OK', style: 'cancel' }],
));

const fail = (t: Translate) => (e: unknown) => {
  if (!isParkedDispatchError(e) && !wasDispatchFailureReported(e)) appAlert(t('Could not change this session'), temporaryErrorText(e, t));
};

// A Delete now that did not go through is titled for what was asked, whatever the reason (a refusal, a transport failure).
const failDelete = (t: Translate) => (e: unknown) => {
  if (isParkedDispatchError(e) || wasDispatchFailureReported(e)) return;
  // Nothing was refused: the press stopped waiting, and the answer is told when it comes.
  if (e instanceof NoAnswerError) appAlert(t('Delete now'), e.message);
  else appAlert(t('Not deleted'), temporaryErrorText(e, t));
};

export function keepSession(t: Translate, id: string, store: Store = useInboxStore.getState()) {
  return store.keepTemporary(id).catch(fail(t));
}

/** The same Keep for a note that has to know it failed (the expired session's screen keeps saying "Keeping" until it knows): told, then thrown. */
export function keepSessionOrThrow(t: Translate, id: string, store: Store = useInboxStore.getState()) {
  return store.keepTemporary(id).catch((e: unknown) => { fail(t)(e); throw e; });
}

export function makeTemporary(t: Translate, id: string, store: Store = useInboxStore.getState()) {
  return store.markTemporary(id).catch(fail(t));
}

export function dismissNotice(t: Translate, id: string, store: Store = useInboxStore.getState()) {
  return store.dismissTemporaryNotice(id).catch(fail(t));
}

/** Delete now behind its confirm: nothing is written until the destructive button is pressed. */
export async function confirmDeleteNow(t: Translate, id: string, title: string, store: Store = useInboxStore.getState(), onDeleted?: () => void) {
  // One fresh read of the end of the session first (the web pill's own function): the alert opens only when it is on screen, and its
  // press names what the server held then. Otherwise one short line says why not.
  const why = await startDeleteNow(id);
  if (why) { appAlert(t('Not deleted'), why); return; }
  appAlert(
    t('Delete this session now?'),
    t('"{title}" is hidden at once and its messages are deleted in a day. Keep works until then.', { title: title || t('Untitled session') }),
    [
      { text: t('Cancel'), style: 'cancel', onPress: () => releaseDeleteWitness(id) },
      { text: t('Delete now'), style: 'destructive', onPress: () => { void settledDeleteNow(store, id, () => reviewConnected(id)).then((outcome) => {
        // Accepted (the rule of the web pill): the deleted session stops being the current one, so it leaves the inbox, and its screen goes.
        if (!outcome || outcome.status === 'expired') { store.leaveDeletedSession(id); onDeleted?.(); }
      }, failDelete(t)); } },
    ],
  );
}

/** Whether a session can be made temporary from its menu: the person's own, a real conversation, not a subagent, and one the team cannot read (the server refuses the rest). */
export function canMakeTemporary(id: string, hasRow: boolean, session: SessionLike | undefined, me: unknown): boolean {
  return !!session && !hasRow && isConvexId(id) && !!me && String(me) === String(session.user_id ?? '') && !session.parent_conversation_id && !session.is_subagent && isPrivateForTemporary(session);
}

/** The More-actions rows of a session's lifecycle: the row that makes an ordinary one temporary (it says when it is deleted: "Delete
 *  after 1 hour idle"), Keep this session for a temporary one, also once it expired and until its rows go. */
export function useTemporaryRows(conversationId: string | null | undefined, session: SessionLike | undefined) {
  const { t } = useI18n();
  const deleteWords = useTemporaryDeleteWords();
  const id = conversationId ?? '';
  const row = useInboxStore((s) => (id ? s.temporarySessions?.[id] : undefined));
  const me = useInboxStore((s) => s.currentUser?._id);
  if (row?.phase === 'active' || row?.phase === 'expired') return [{ key: 'temporary', label: t('Keep this session'), icon: 'clock' as const, onPress: () => { void keepSession(t, id); } }];
  // A kept session's row is only the stamp of its Keep: it is an ordinary session to offer Make temporary on.
  if (!canMakeTemporary(id, !!row && row.phase !== 'kept', session, me)) return [];
  return [{ key: 'temporary', label: deleteWords, icon: 'clock' as const, onPress: () => { void makeTemporary(t, id); } }];
}

export { useExpiredOwnerMark, useKeepOnExpiredNote, useTemporaryComposerWords, useTemporaryDeleteWords, useTemporaryMark };
