import { useEffect, useState } from 'react';
import { AppState } from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import { sessionViewReportsSettled } from '@/hooks/useReportSessionView';

/** This screen is focused in the navigator and the app is in the foreground:
 *  the two conditions under which the person is looking at it (the same pair
 *  as useReportSessionView). Pair with `useVisitKey` to tell a return from a
 *  stay. A return turns true only once this client's view reports have landed:
 *  iOS can hold the hide of the visit that just ended until the app resumes,
 *  and a read made before it lands would still see that visit open. */
export function useScreenOnShow(): boolean {
  const focused = useIsFocused();
  const [active, setActive] = useState(() => AppState.currentState === 'active');
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => setActive(state === 'active'));
    return () => sub.remove();
  }, []);
  const showing = focused && active;
  const [settled, setSettled] = useState(showing);
  useEffect(() => {
    if (!showing) {
      setSettled(false);
      return;
    }
    let live = true;
    // After this render's effects, so the report of the visit starting now is in flight too.
    const timer = setTimeout(() => {
      void sessionViewReportsSettled().then(() => { if (live) setSettled(true); });
    }, 0);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [showing]);
  return showing && settled;
}
