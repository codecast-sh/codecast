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
    const isActiveTab = () => {
      const state = tabs.getState();
      return state?.routes[state.index]?.key === route.key;
    };
    const offStart = tabs.addListener('transitionStart' as never, (e: { data?: { closing?: boolean } }) => {
      console.log(`[heldprobe] transitionStart closing=${e.data?.closing} active=${isActiveTab()} t=${Date.now()}`);
      setUncovering(!e.data?.closing && isActiveTab());
    });
    const offBlur = tabs.addListener('blur', () => setUncovering(false));
    const offFocus = tabs.addListener('focus', () => console.log(`[heldprobe] focus t=${Date.now()}`));
    return () => { offStart(); offBlur(); offFocus(); };
  }, [navigation, route.key]);
  return focused || uncovering;
}
