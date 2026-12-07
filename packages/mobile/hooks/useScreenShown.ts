import { useEffect, useState } from 'react';
import { useIsFocused, useNavigation, useRoute } from '@react-navigation/native';

/** This tab is in view: focused, or being uncovered. A back swipe off a
 *  pushed screen (a conversation) shows the tabs from the swipe's start, but
 *  focus returns only when the pop completes; the root stack's transition
 *  start on the tabs screen marks the uncovering, so a list held while
 *  covered (hooks/useHeldMemo) is current before any of it shows. */
export function useScreenShown(): boolean {
  const focused = useIsFocused();
  const navigation = useNavigation();
  const route = useRoute();
  const [uncovering, setUncovering] = useState(false);
  useEffect(() => {
    // The tabs navigator's own entry in the root stack.
    const tabs = navigation.getParent();
    if (!tabs) return;
    // The tab navigator's own state: this tab is the one the tabs show.
    const isActiveTab = () => {
      const state = navigation.getState();
      return state?.routes[state.index]?.key === route.key;
    };
    const offStart = tabs.addListener('transitionStart' as never, (e: { data?: { closing?: boolean } }) => {
      setUncovering(!e.data?.closing && isActiveTab());
    });
    const offBlur = tabs.addListener('blur', () => setUncovering(false));
    return () => { offStart(); offBlur(); };
  }, [navigation, route.key]);
  return focused || uncovering;
}
