// What this screen is about: the kind's own glyph and its name, a press from the list of them. It leads every screen a
// change opens to, so a title worded as a sentence, a shared link and a refusal all read as a change.
import type { ReactNode } from 'react';
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useRouter } from 'expo-router';
import { useT } from '@codecast/web/hooks/useI18n';
import { Text as RNText } from '@/components/Themed';
import { EntityKindIcon } from '@/components/marks';
import { objectStyles } from '@/components/objects/ObjectParts';
import { CHROME_FONT_CAP, Spacing, themedStyles, useTheme } from '@/constants/Theme';

export function ChangeKind() {
  useTheme();
  const t = useT();
  const router = useRouter();
  return (
    <TouchableOpacity style={styles.kind} onPress={() => router.push('/changes' as never)} hitSlop={{ top: 12, bottom: 12, left: 8, right: 8 }} activeOpacity={0.6} accessibilityRole="link" accessibilityHint={t('All changes')} testID="change-kind">
      <EntityKindIcon type="change" size={14} />
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.word}>{t('Change')}</RNText>
    </TouchableOpacity>
  );
}

/** A change's screen while it has no change to draw: the kind, then what it says in the middle. */
export function ChangeFrame({ children, testID }: { children: ReactNode; testID: string }) {
  useTheme();
  return (
    <RNView style={[objectStyles.container, styles.frame]} testID={testID}>
      <RNView style={styles.top}><ChangeKind /></RNView>
      <RNView style={styles.middle}>{children}</RNView>
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  kind: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  word: { fontSize: 12.5, fontWeight: '600', color: Theme.text },
  frame: { padding: Spacing.lg },
  top: { flexDirection: 'row' },
  middle: { flex: 1, justifyContent: 'center', alignItems: 'center', gap: 10 },
}));
