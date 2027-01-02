// Answers the open card with the number pressed on its push. It waits for the
// server's own copy of the card and for the row the answer is written from to
// say the same, and answers only when that is still the card the push showed.
// A number is a shortcut for a plain press, so what a plain press would not do
// (drop words typed in the card's box, send a Revise with no note) is left for
// the person to finish on the card.
import { useEffect, useSyncExternalStore } from 'react';
import { pushAnswersCard } from '@codecast/shared/contracts/decisionPush';
import { useInboxStore, type SessionDecisionItem } from '@codecast/web/store/inboxStore';
import { takesReviseNote, type AnswerDraft } from '@codecast/web/lib/decisionAnswer';
import { decisionDraftKey } from '@codecast/web/lib/decisionQueue';
import { flushDraftWrite } from '@codecast/web/lib/pendingDraftWrites';
import { heldPushPick, onPushPick, takePushPick } from '@/lib/pushPick';
import { showNotice } from '@/lib/undoBar';

type ServerDecision = Pick<SessionDecisionItem, '_id' | 'short_id' | 'status' | 'question' | 'options'>;

/** The row answerDecision writes the answer from: the viewer's queue row, else the document's copy it adopts. */
const answeredRow = (s: ReturnType<typeof useInboxStore.getState>, id: string): SessionDecisionItem | undefined => s.sessionDecisions[id] ?? s.decisionDetails[id]?.decision;

/** Whether words the person typed for this decision are still unsent: answering drops its draft. */
function wordsWaiting(id: string): boolean {
  const key = decisionDraftKey(id);
  flushDraftWrite(key);
  const draft = useInboxStore.getState().drafts[key] as Partial<AnswerDraft> | undefined;
  return [draft?.otherText, draft?.reviseNote, draft?.note].some((t) => !!t?.trim());
}

/** `fresh`: the server's answer this screen got. `answerable`: the screen holds the card as one this person may answer. */
export function usePushPickAnswer(fresh: ServerDecision | undefined, decisionId: string, answerable: boolean, answer: (input: { index: number }) => unknown): void {
  const held = useSyncExternalStore(onPushPick, heldPushPick);
  const row = useInboxStore((s) => answeredRow(s, decisionId));
  useEffect(() => {
    if (!held || !fresh) return;
    const refs = [fresh._id, fresh.short_id];
    if (!refs.includes(held.decision_id)) return;
    // Settled meanwhile: the card says how, and the number has nothing to answer.
    const settled = fresh.status !== 'pending' && fresh.status !== 'checking';
    if (settled) return void takePushPick(refs);
    if (fresh.status === 'checking' || !pushAnswersCard(held, fresh)) {
      if (takePushPick(refs)) showNotice('This question changed after the notification, so nothing was answered');
      return;
    }
    // The effect may run on a render older than the store: read the row as the answer will.
    const now = answeredRow(useInboxStore.getState(), fresh._id);
    if (!answerable || !now || !pushAnswersCard(held, now)) return;
    const pick = takePushPick(refs);
    if (!pick || now.status !== 'pending') return;
    if (wordsWaiting(fresh._id)) return showNotice('Your words are still in the box, so nothing was answered');
    if (takesReviseNote(now.options[pick.index])) return showNotice('Say what should change, then send it');
    void answer({ index: pick.index });
  }, [held, fresh, row, answerable, answer]);
}
