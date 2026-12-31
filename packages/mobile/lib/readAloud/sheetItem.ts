// The row a reply's long-press menu gets for Read aloud: absent while the
// person has not turned it on, while this binary cannot play a clip, and for a
// message with nothing to say or whose row shows other words than it holds
// (content false: web's readAloudSourceOf). While this message is the one playing, the row
// is Stop. Built when the menu opens, from the store as it is then.
import { speakableText } from '@codecast/shared/contracts/readAloud';
import { readAloudWatch } from '@codecast/shared/contracts/readAloudPlayer';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import type { SheetItem } from '../popups';
import { appAlert } from '../popups';
import { readAloudAvailable } from './available';
import { readAloudState, startReadAloud, stopReadAloud } from './player';

export function readAloudSheetItem(args: { conversationId: string | undefined; messageId: string; content: string | undefined | false }): SheetItem | null {
  const { conversationId, messageId, content } = args;
  const on = !!(useInboxStore.getState().currentUser as { read_aloud?: string } | null | undefined)?.read_aloud;
  if (!on || !conversationId || !readAloudAvailable()) return null;
  const state = readAloudState();
  if (state.messageId === messageId && state.phase !== 'idle') return { label: 'Stop reading', icon: 'square', onPress: stopReadAloud, stopsReading: true };
  if (content === false) return null;
  const text = speakableText(content);
  if (!text) return null;
  return {
    label: 'Read aloud',
    icon: 'volume-2',
    onPress: () => {
      // The message as the store holds it when the read ends: a reply still being written has grown, and the read says so.
      const drift = readAloudWatch(content, () => {
        // The id the store holds the thread under now: a fork's temporary id has become the real one by the time the read ends.
        const rows = useInboxStore.getState().messages[useInboxStore.getState().resolveLiveSessionId(conversationId)] as ReadonlyArray<{ _id: string; content?: string }> | undefined;
        const row = rows?.find((m) => m._id === messageId);
        return row ? (row.content ?? "") : undefined;
      });
      const refusal = startReadAloud({ conversationId, messageId, text, drift });
      if (refusal) appAlert(refusal);
    },
  };
}
