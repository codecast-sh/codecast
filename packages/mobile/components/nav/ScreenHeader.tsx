import type { ReactNode } from 'react';
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import Feather from '@expo/vector-icons/Feather';
import * as Haptics from 'expo-haptics';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { MenuButton } from '@/components/nav/MenuButton';
import { goToTab } from '@/lib/tabNavigation';

/** The header a list screen draws for itself (Tasks, Docs, Priorities): the ☰
 *  on a tab's root or ‹ on a screen pushed over the tabs, the title, its
 *  count in a pill, the screen's controls on the right, and an optional bar
 *  beneath (segments, a toolbar), one surface down to a single rule. The
 *  screen hides the navigator's own header to draw this one. */
export function ScreenHeader({ leading, title, count, right, children, testID }: {
  leading: 'menu' | 'back';
  title: string;
  /** Shown in the pill beside the title: a number (hidden at 0) or a phrase such as "3 of 12". */
  count?: number | string | null;
  right?: ReactNode;
  /** The bar under the title row. */
  children?: ReactNode;
  testID?: string;
}) {
  const shown = typeof count === 'number' ? count > 0 : !!count;
  return (
    <SafeAreaView style={styles.surface} edges={['top']} testID={testID}>
      <RNView style={styles.row}>
        <RNView style={styles.left}>
          {leading === 'menu' ? <MenuButton /> : <BackButton />}
          <RNText style={styles.title} numberOfLines={1}>{title}</RNText>
          {shown && (
            <RNView style={styles.count} testID={testID ? `${testID}-count` : undefined}>
              <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.countText}>{count}</RNText>
            </RNView>
          )}
        </RNView>
        <RNView style={styles.right}>{right}</RNView>
      </RNView>
      {children}
    </SafeAreaView>
  );
}

/** ‹, the ☰'s twin on a pushed screen: same box, same weight. */
function BackButton() {
  const Theme = useTheme();
  const router = useRouter();
  return (
    <TouchableOpacity
      style={styles.back}
      onPress={() => {
        void Haptics.selectionAsync();
        if (router.canGoBack()) router.back();
        else goToTab(router, '/(tabs)/inbox');
      }}
      activeOpacity={0.6}
      hitSlop={{ top: 8, bottom: 8, left: 8, right: 4 }}
      accessibilityRole="button"
      accessibilityLabel="Back"
    >
      <Feather name="chevron-left" size={24} color={Theme.text} />
    </TouchableOpacity>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  surface: {
    backgroundColor: Theme.bgAlt,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: Theme.borderLight,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.sm,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md,
  },
  left: { flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 1, minWidth: 0 },
  title: { fontSize: 20, fontWeight: '700', color: Theme.text, flexShrink: 1 },
  count: {
    backgroundColor: Theme.accent,
    borderRadius: 10,
    paddingHorizontal: 8,
    paddingVertical: 2,
    minWidth: 22,
    alignItems: 'center',
  },
  countText: { fontSize: 12, color: Theme.bg, fontWeight: '700', fontVariant: ['tabular-nums'] },
  // The controls' height, held when a screen has none, so the title sits at the same place everywhere.
  right: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 30 },
  back: { width: 32, height: 32, marginLeft: -8, alignItems: 'center', justifyContent: 'center' },
}));
