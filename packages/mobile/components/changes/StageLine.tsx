// What a stage of a change draws its insides with (components/changes/ChangeStages): a line with a mark, a name and a
// fact beside it, and a small heading that says what the lines under it are and how many.
import type { ReactNode } from 'react';
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import FontAwesome from '@/components/glyphs/FontAwesome';
import { useCoarseNow } from '@codecast/web/hooks/useCoarseNow';
import { compactAge } from '@codecast/web/lib/threadState';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import { codeFont } from '@/constants/fonts';
import { spoken } from '@/lib/spoken';

/** It opens something, or it is plain. `under`: a second, quieter line. `says` and `at`: the words and the time a `meta` drawn as more than text holds, for a screen reader. */
export function StageLine({ mark, title, meta, metaColor, under, says, at, onPress, testID }: { mark: ReactNode; title: string; meta?: ReactNode; metaColor?: string; under?: string | null; says?: string | null; at?: number | null; onPress?: () => void; testID?: string }) {
  const Theme = useTheme();
  const now = useCoarseNow(60_000);
  const label = spoken(title, under, typeof meta === 'string' ? meta : says, at ? compactAge(Math.max(0, now - at)) : null);
  const body = (
    <>
      <RNView style={stageStyles.mark}>{mark}</RNView>
      <RNView style={stageStyles.lineBody}>
        <RNText style={stageStyles.lineTitle} numberOfLines={2}>{title}</RNText>
        {under ? <RNText style={stageStyles.under} numberOfLines={4}>{under}</RNText> : null}
      </RNView>
      {typeof meta === 'string' ? <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[stageStyles.lineMeta, metaColor ? { color: metaColor } : null]} numberOfLines={1}>{meta}</RNText> : meta}
      {onPress ? <FontAwesome name="angle-right" size={14} color={Theme.textDim} /> : null}
    </>
  );
  return onPress
    ? <TouchableOpacity style={stageStyles.line} onPress={onPress} activeOpacity={0.6} accessibilityRole="link" accessibilityLabel={label} testID={testID}>{body}</TouchableOpacity>
    : <RNView style={stageStyles.line} accessible accessibilityLabel={label} testID={testID}>{body}</RNView>;
}

/** One kind of thing a stage holds, named and counted. */
export function StageGroup({ title, count, testID, children }: { title: string; count?: string | null; testID: string; children: ReactNode }) {
  return (
    <RNView testID={testID}>
      <RNView style={stageStyles.heading} accessible accessibilityRole="header" accessibilityLabel={[title, count].filter(Boolean).join(', ')} testID={`${testID}-heading`}>
        <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={stageStyles.headingText}>{title}</RNText>
        {count ? <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={stageStyles.headingCount} numberOfLines={1}>{count}</RNText> : null}
      </RNView>
      {children}
    </RNView>
  );
}

export const stageStyles = themedStyles((Theme) => StyleSheet.create({
  line: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44, paddingVertical: 4 },
  mark: { width: 16, alignItems: 'center' },
  // The name keeps room for a word whole, however long the fact beside it: that one wraps first.
  lineBody: { flex: 1, minWidth: '24%', gap: 1 },
  lineTitle: { fontSize: 13.5, lineHeight: 18, color: Theme.text },
  under: { fontSize: 12.5, lineHeight: 17, color: Theme.textMuted },
  lineMeta: { fontSize: 12, color: Theme.textMuted, fontVariant: ['tabular-nums'], maxWidth: 150 },
  metaRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-end', flexShrink: 1, columnGap: 6 },
  sha: { ...codeFont, fontSize: 12, color: Theme.textMuted },
  heading: { flexDirection: 'row', alignItems: 'baseline', gap: 6, paddingTop: 10, paddingBottom: 2 },
  headingText: { fontSize: 12, fontWeight: '600', color: Theme.textMuted },
  headingCount: { flexShrink: 1, fontSize: 12, color: Theme.textMuted, fontVariant: ['tabular-nums'] },
  block: { flexDirection: 'row', gap: 8, paddingVertical: 8 },
  blockBody: { flex: 1, minWidth: 0, gap: 3 },
  noteText: { fontSize: 13.5, lineHeight: 19, color: Theme.text },
  overText: { fontSize: 13.5, lineHeight: 19, color: Theme.textMuted },
  noteFrom: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  place: { fontSize: 12, color: Theme.textMuted, flexShrink: 1 },
}));
