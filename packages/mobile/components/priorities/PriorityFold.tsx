// A group's folded rows on the phone's Priorities list (app/priorities.tsx),
// web's PastFold (components/priorities/PrioritySections): its sleeping
// priorities under "Sleeping n" with the sessions' dormant mark, then its
// stashed and quiet ones under "Stashed n" with their stashed mark
// (web lib/prioritySections sectionItems lays out both, in that order). A tap
// opens or folds it; its rows are drawn by the list below it.
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import type { SectionItem } from '@codecast/web/lib/prioritySections';
import { SessionStatusMark } from '@/components/marks';

export function PriorityFold({ item, open, onToggle }: { item: Extract<SectionItem, { kind: 'past' }>; open: boolean; onToggle: () => void }) {
  const Theme = useTheme();
  const sleeping = item.fold === 'sleeping';
  const name = sleeping ? 'Sleeping' : 'Stashed';
  return (
    <TouchableOpacity
      onPress={onToggle}
      style={styles.head}
      accessibilityRole="button"
      accessibilityLabel={`${name}, ${item.rows.length}`}
      accessibilityState={{ expanded: open }}
      testID={`priorities-fold-${item.key}`}
    >
      <RNView style={styles.mark}><SessionStatusMark status={sleeping ? 'dormant' : 'stashed'} size={12} /></RNView>
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.label, styles.name]}>{name.toUpperCase()}</RNText>
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.label, styles.count]}>{item.rows.length}</RNText>
      <Feather name={open ? 'chevron-down' : 'chevron-right'} size={12} color={Theme.textDim} />
    </TouchableOpacity>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  // The mark sits in the rank column (18 wide, then 8), the name at the titles' edge.
  head: { flexDirection: 'row', alignItems: 'center', gap: 5, minHeight: 44 },
  mark: { width: 18, alignItems: 'center' },
  name: { marginLeft: 3 },
  label: { fontSize: 11, fontWeight: '600', color: Theme.textDim, letterSpacing: 0.5, fontVariant: ['tabular-nums'] },
  count: { fontWeight: '400' },
}));
