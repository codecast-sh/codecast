// A priority row's rank column on the phone's list (app/priorities): an
// active one's rank in a filled cyan disc centred on the title's first line,
// as web's (PriorityBlock RANK_BADGE, its fill lib/priorities RANK_FILL); an
// evaluating one, which left the ranking, the same disc as an empty ring (web
// PriorityBlock Rank); nothing for the rest. The column stays 18 so titles align.
import { StyleSheet, View as RNView } from 'react-native';
import type { PriorityRow } from '@codecast/shared/contracts/priorities';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import { mixColor } from '@/lib/solColor';

export function RankColumn({ row }: { row: Pick<PriorityRow, 'short_id' | 'status' | 'rank'> }) {
  useTheme();
  return (
    <RNView style={styles.rankColumn}>
      {row.status === 'active' && row.rank != null && (
        <RNView style={styles.rankDisc} testID={`priorities-rank-${row.short_id}`}>
          <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.rankDigits}>{row.rank}</RNText>
        </RNView>
      )}
      {row.status === 'evaluating' && <RNView style={styles.evaluatingRing} testID={`priorities-evaluating-ring-${row.short_id}`} />}
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  rankColumn: { width: 18, alignItems: 'center' },
  // The negative margin lets a two-digit disc grow into the gap on either side instead of clipping.
  rankDisc: { marginTop: 13, marginHorizontal: -4, minWidth: 18, height: 18, paddingHorizontal: 3, borderRadius: 9, alignItems: 'center', justifyContent: 'center', backgroundColor: mixColor(Theme.cyan, 70, Theme.text) },
  evaluatingRing: { marginTop: 14, width: 16, height: 16, borderRadius: 8, borderWidth: 1.5, borderColor: mixColor(Theme.cyan, 70, Theme.text), opacity: 0.8 },
  rankDigits: { fontSize: 11, lineHeight: 13, fontWeight: '600', color: Theme.bg, fontVariant: ['tabular-nums'] },
}));
