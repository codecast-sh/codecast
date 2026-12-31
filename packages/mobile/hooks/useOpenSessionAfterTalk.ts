import { useCallback } from 'react';
import { useNavigation, useRouter } from 'expo-router';
import { putSessionInInbox } from '@codecast/web/lib/putSessionInInbox';
import { screensOverSession } from '@/lib/sessionScreens';

/** The person talked to the session from one of its decision cards: put it in
 *  their inbox and bring it on screen, as the web does (its hook of the same
 *  name). A session screen already open is the one they get: nothing moves when
 *  it is the screen the card is on, and the screens over it close when it is
 *  further down. Only a session not open yet gets a screen, over this one
 *  ('push') or in its place ('replace'). */
export function useOpenSessionAfterTalk(how: 'push' | 'replace'): (conversationId: string) => void {
  const router = useRouter();
  const navigation = useNavigation();
  return useCallback((conversationId: string) => {
    putSessionInInbox(conversationId);
    const over = screensOverSession(navigation.getState(), conversationId);
    if (over === null) router[how](`/session/${conversationId}` as never);
    else if (over > 0) router.dismiss(over);
  }, [router, navigation, how]);
}
