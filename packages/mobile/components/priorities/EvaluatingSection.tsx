// The phone's twin of web components/priorities/PrioritySections
// EvaluatingSection: between the list's sections and the Completed timeline,
// the priorities whose work is done and whose sessions are checking their
// goals (web lib/priorityFilters evaluatingRows), each the list's own row with
// no rank (they left the ranking), under a header drawn as Completed's
// (timelineParts TimelineHeader): the hourglass in the rank column, the name,
// its count. Nothing while none is evaluating.
import type { ReactNode } from 'react';
import { StyleSheet, View as RNView } from 'react-native';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import type { PriorityRow } from '@codecast/shared/contracts/priorities';
import { HourglassMark } from './PriorityGoalLine';
import { GAP, RANK } from './timelineParts';

export function EvaluatingSection({ rows, block }: { rows: readonly PriorityRow[]; block: (row: PriorityRow) => ReactNode }) {
  useTheme();
  if (rows.length === 0) return null;
  return (
    <RNView style={styles.section} testID="priorities-evaluating">
      <RNView style={styles.header} accessibilityRole="header">
        <RNView style={styles.rankColumn}><HourglassMark size={14} /></RNView>
        <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.title}>Evaluating</RNText>
        <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.count} testID="priorities-evaluating-count">{rows.length}</RNText>
      </RNView>
      {rows.map(block)}
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  // As far from the list above as the Completed timeline keeps (CompletedTimeline).
  section: { marginTop: 20 },
  header: { flexDirection: 'row', alignItems: 'center', gap: GAP, minHeight: 44, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: Theme.borderLight },
  rankColumn: { width: RANK, alignItems: 'center', justifyContent: 'center' },
  title: { fontSize: 15, fontWeight: '500', color: Theme.textMuted },
  count: { fontSize: 12, color: Theme.textDim, fontVariant: ['tabular-nums'] },
}));
