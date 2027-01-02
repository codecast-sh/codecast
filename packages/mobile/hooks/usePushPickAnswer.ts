// Answers the open card with the number pressed on its push. It waits for the
// server's own copy of the card, never the one this phone had cached, and
// answers only when the question and options are the ones the push showed.
import { useEffect, useSyncExternalStore } from 'react';
import { decisionPushMark } from '@codecast/shared/contracts';
import { heldPushPick, onPushPick, takePushPick } from '@/lib/pushPick';
import { showNotice } from '@/lib/undoBar';

type ServerDecision = { _id: string; short_id?: string; status: string; question: string; options: readonly { label: string }[] };

/** `answerable`: the screen holds the card as one this person may answer. */
export function usePushPickAnswer(fresh: ServerDecision | undefined, answerable: boolean, answer: (input: { index: number }) => unknown): void {
  const held = useSyncExternalStore(onPushPick, heldPushPick);
  useEffect(() => {
    if (!held || !fresh) return;
    // Settled meanwhile: the card says how, and the number has nothing to answer.
    const settled = fresh.status !== 'pending' && fresh.status !== 'checking';
    if (!settled && !answerable) return;
    const pick = takePushPick([fresh._id, fresh.short_id]);
    if (!pick || settled) return;
    if (pick.mark !== decisionPushMark(fresh)) {
      showNotice('This question changed after the notification, so nothing was answered');
      return;
    }
    void answer({ index: pick.index });
  }, [held, fresh, answerable, answer]);
}
