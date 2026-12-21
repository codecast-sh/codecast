// A heading of the phone's Priorities list (web's PrioritySections Heading):
// its mark centred in the rank column, its name at the titles' edge, its
// count, a hairline rule to the right edge, and a chevron there. The whole
// row (at least 44pt tall) is the press that folds it; a screen reader reads
// it as one button, its name and count.
import { Pressable, StyleSheet, View as RNView } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import type { SectionItem } from '@codecast/web/lib/prioritySections';
import { OwnerFace, WorkspaceMark } from '@/components/priorities/PrioritiesToolbar';

export function PriorityHeading({ item, first, folded, onToggle, count }: {
  item: Extract<SectionItem, { kind: 'heading' }>;
  first: boolean;
  folded: boolean;
  onToggle: (key: string) => void;
  /** Its own count, else the active rows under it (lib/priorityGlance activeUnder). */
  count?: number;
}) {
  const Theme = useTheme();
  const top = item.level === 'section';
  const mark = item.mark == null ? null : 'workspace' in item.mark ? <WorkspaceMark workspace={item.mark.workspace} /> : <OwnerFace row={item.mark.face} size={16} />;
  return (
    <Pressable
      onPress={() => onToggle(item.key)}
      style={[styles.heading, top ? styles.topHeading : styles.groupHeading, top && !first && styles.sectionGap]}
      accessibilityRole="button"
      accessibilityLabel={[item.name, count != null ? String(count) : null].filter(Boolean).join(', ')}
      accessibilityState={{ expanded: !folded }}
      testID={`priorities-heading-${item.key}`}
    >
      <RNView style={styles.headingMark}>{mark}</RNView>
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} numberOfLines={1} style={[top ? styles.topName : styles.label, styles.headingName]}>{top ? item.name : item.name.toUpperCase()}</RNText>
      {count != null && <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.label, styles.count]} testID="priorities-heading-count">{count}</RNText>}
      <RNView style={styles.rule} testID="priorities-heading-rule" />
      <Feather name="chevron-down" size={13} color={Theme.textDim} style={folded && styles.folded} />
    </Pressable>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  label: { fontSize: 11, fontWeight: '600', color: Theme.textDim, letterSpacing: 0.5, fontVariant: ['tabular-nums'] },
  // A heading's mark sits in the rank column, its name at the titles' edge (rank 18 + gap 8).
  heading: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44 },
  topHeading: { paddingVertical: 2 },
  groupHeading: { paddingTop: 4 },
  sectionGap: { marginTop: 20 },
  headingMark: { width: 18, alignItems: 'center' },
  // Gives way only when it alone overflows; the rule keeps at least 16pt.
  headingName: { flexShrink: 1 },
  topName: { fontSize: 14, fontWeight: '600', color: Theme.text },
  count: { fontWeight: '400', flexShrink: 0 },
  rule: { flex: 1, minWidth: 16, height: StyleSheet.hairlineWidth, backgroundColor: Theme.border },
  folded: { transform: [{ rotate: '-90deg' }] },
}));
