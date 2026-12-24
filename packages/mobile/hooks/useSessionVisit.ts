import { useMemo } from 'react';
import { isConvexId } from '@codecast/web/store/inboxStore';
import { useRecapSession } from '@codecast/web/hooks/useRecapSession';
import { useStoppedHere } from '@codecast/web/hooks/useStoppedHere';
import { useVisitKey } from '@codecast/web/hooks/useVisitKey';
import { stoppedHereIndex, type StoppedHere } from '@codecast/web/lib/stoppedHere';
import { useScreenOnShow } from '@/hooks/useScreenOnShow';
import { sessionViewClientId } from '@/hooks/useReportSessionView';

/** Where this person stopped reading the session on any device, held for the
 *  visit, and the row it falls on (-1: none). It also mounts the "Since you
 *  looked" note's feed and ask with the SCREEN (useRecapSession), so the note is
 *  asked for once the screen has been open a few seconds wherever the reader is
 *  in the transcript, and the tile row scrolling out of view stops and repeats
 *  nothing. `messages`: the loaded ones, oldest first. */
export function useSessionVisit(conversationId: string | undefined, messages: ReadonlyArray<{ timestamp: number }>, hasMoreAbove: boolean): { stoppedHere: StoppedHere | null; stoppedHereAt: number } {
  const onShow = useScreenOnShow();
  const id = conversationId && isConvexId(conversationId) ? conversationId : undefined;
  const stoppedHere = useStoppedHere(id, sessionViewClientId(), useVisitKey(onShow));
  useRecapSession(id, stoppedHere, onShow);
  const stoppedHereAt = useMemo(() => (stoppedHere ? stoppedHereIndex(messages.map((m) => m.timestamp), stoppedHere.until, hasMoreAbove) : -1), [stoppedHere, messages, hasMoreAbove]);
  return { stoppedHere, stoppedHereAt };
}
