// What a person can do to a temporary session on the phone, kept free of React Native so the decisions test directly
// (temporaryControls.test.ts). Keep is one press. Delete now asks first with a destructive button, since it hides the session at
// once and its rows go a day later. A refusal from the server (the agent still runs) reads out in an alert.
import { useI18n } from '@codecast/web/hooks/useI18n';
import { useTemporaryMark } from '@codecast/web/hooks/useTemporarySessions';
import { serverErrorText } from '@codecast/web/lib/errorCause';
import { isConvexId } from '@codecast/web/lib/entityLinks';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { isParkedDispatchError } from '@codecast/web/store/mutativeMiddleware';
import { settledDeleteNow } from '@codecast/web/store/temporaryDelete';
import { appAlert } from '@/lib/popups';

type Translate = ReturnType<typeof useI18n>['t'];
type Store = Pick<ReturnType<typeof useInboxStore.getState>, 'keepTemporary' | 'deleteTemporaryNow' | 'settleDeleteNow' | 'markTemporary' | 'dismissTemporaryNotice'>;

const fail = (t: Translate) => (e: unknown) => {
  if (!isParkedDispatchError(e)) appAlert(t('Could not change this session'), serverErrorText(e));
};

export function keepSession(t: Translate, id: string, store: Store = useInboxStore.getState()) {
  return store.keepTemporary(id).catch(fail(t));
}

export function makeTemporary(t: Translate, id: string, store: Store = useInboxStore.getState()) {
  return store.markTemporary(id).catch(fail(t));
}

export function dismissNotice(t: Translate, id: string, store: Store = useInboxStore.getState()) {
  return store.dismissTemporaryNotice(id).catch(fail(t));
}

/** Delete now behind its confirm: nothing is written until the destructive button is pressed. */
export function confirmDeleteNow(t: Translate, id: string, title: string, store: Store = useInboxStore.getState()) {
  appAlert(
    t('Delete this session now?'),
    t('"{title}" is hidden at once and its messages are deleted in a day. Keep works until then.', { title: title || t('Untitled session') }),
    [
      { text: t('Cancel'), style: 'cancel' },
      { text: t('Delete now'), style: 'destructive', onPress: () => { void settledDeleteNow(store, id).catch(fail(t)); } },
    ],
  );
}

/** Whether a session can be made temporary from its menu: the person's own, a real conversation, not a subagent. */
export function canMakeTemporary(id: string, hasRow: boolean, session: { user_id?: unknown; parent_conversation_id?: unknown; is_subagent?: boolean } | undefined, me: unknown): boolean {
  return !!session && !hasRow && isConvexId(id) && !!me && String(me) === String(session.user_id ?? '') && !session.parent_conversation_id && !session.is_subagent;
}

/** The More-actions rows of a session's lifecycle: Make temporary for an ordinary one, Keep this session for a temporary one. */
export function useTemporaryRows(conversationId: string | null | undefined, session: { user_id?: unknown; parent_conversation_id?: unknown; is_subagent?: boolean } | undefined) {
  const { t } = useI18n();
  const id = conversationId ?? '';
  const row = useInboxStore((s) => (id ? s.temporarySessions?.[id] : undefined));
  const me = useInboxStore((s) => s.currentUser?._id);
  if (row?.phase === 'active') return [{ key: 'temporary', label: t('Keep this session'), icon: 'clock' as const, onPress: () => { void keepSession(t, id); } }];
  if (!canMakeTemporary(id, !!row, session, me)) return [];
  return [{ key: 'temporary', label: t('Make temporary'), icon: 'clock' as const, onPress: () => { void makeTemporary(t, id); } }];
}

export { useTemporaryMark };
