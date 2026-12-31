// Making a session private on the phone, or moving it to another workspace (docs/architecture/changes.md CH14, rule 14):
// the changes it made with the team stay with the team, so where it has any the review lists them first, with the web's
// own ledger (web components/HideFromTeamReview). A session with none is hidden or moved at once. Mount it on the press;
// it draws nothing and goes away through `onClose`.
import { useRef } from 'react';
import { hideLedger } from '@codecast/web/components/consequential/changeLedgers';
import { useStayingChanges } from '@codecast/web/hooks/useStayingChanges';
import { useT } from '@codecast/web/hooks/useI18n';
import { useWatchEffect } from '@codecast/web/hooks/useWatchEffect';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { reviewSwitch } from '@/lib/reviewSwitch';

/** How long the changes may take to be read before the review asks without them: hiding never waits on a slow line. A read that failed is not one with none. */
const READ_MS = 1_500;

/** Where a session moves: a team, or null for Personal. */
export type WorkspaceMove = { teamId: string | null; name: string };

/** `move`: the press moves it there instead. `act`: what the press writes, where that is more than the hide. */
export function HideSession({ conversationId, title, move, act, onHidden, onClose }: { conversationId: string; title: string; move?: WorkspaceMove; act?: () => void; onHidden?: () => void; onClose: () => void }) {
  const t = useT();
  const { stay, read, none, slow } = useStayingChanges(conversationId, READ_MS, move?.teamId ?? null);
  const asked = useRef(false);
  const settled = none || slow || (read && stay.length > 0);
  useWatchEffect(() => {
    if (!settled || asked.current) return;
    asked.current = true;
    const go = () => {
      const store = useInboxStore.getState();
      if (act) act();
      else if (move) store.moveSessionToWorkspace(conversationId, move.teamId);
      else store.setPrivacy(conversationId, true);
      onHidden?.();
    };
    if (none) go();
    else reviewSwitch(hideLedger(title, read ? stay : null, t, move ? { move: move.name } : undefined), go);
    onClose();
  }, [settled]);
  return null;
}
