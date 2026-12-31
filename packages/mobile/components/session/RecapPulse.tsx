import { useEffect, useRef } from 'react';
import { AccessibilityInfo, Animated, StyleSheet } from 'react-native';
import { themedStyles, useTheme } from '@/constants/Theme';

/** The quiet pulse beside "Writing the note": one small dot that fades in and out
 *  for as long as it is mounted. The tile is a row of the transcript list, which
 *  unmounts it once it scrolls away, and the note landing replaces it, so nothing
 *  runs unseen. With Reduce Motion on it holds still. */
export function RecapPulse() {
  useTheme();
  const opacity = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    let loop: Animated.CompositeAnimation | null = null;
    let live = true;
    void AccessibilityInfo.isReduceMotionEnabled().then((reduce) => {
      if (!live || reduce) return;
      loop = Animated.loop(Animated.sequence([
        Animated.timing(opacity, { toValue: 0.35, duration: 900, useNativeDriver: true }),
        Animated.timing(opacity, { toValue: 1, duration: 900, useNativeDriver: true }),
      ]));
      loop.start();
    }).catch(() => {});
    return () => { live = false; loop?.stop(); };
  }, [opacity]);
  return <Animated.View testID="recap-loading" accessibilityElementsHidden importantForAccessibility="no" style={[styles.dot, { opacity }]} />;
}

const styles = themedStyles((Theme) => StyleSheet.create({
  dot: { width: 6, height: 6, borderRadius: 3, backgroundColor: Theme.textMuted },
}));
