// A heading of the phone's Priorities list (web's PrioritySections Heading):
// its mark centred in the rank column, its name at the titles' edge, its
// count, a chevron, a person's milestone counts (StateCounts), and, folded,
// the one line of what it folds away. The whole row (at least 44pt tall) is
// the press that folds it; a count is a press of its own inside it (the
// innermost press takes the touch), which narrows the list and does not fold.
// Each count is its own 44pt box inside the row (a group heading with counts
// grows to 48pt). One element for a screen reader, with an action per count;
// activating it folds (onAccessibilityTap on iOS, the 'activate' action on
// Android), never a count. The summary is cut first: its basis is 0,
// so it takes only the width the name, count, chevron and counts leave.
import { Platform, Pressable, StyleSheet, View as RNView } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import type { SectionItem } from '@codecast/web/lib/prioritySections';
import { STATE_COUNT_KINDS, stateCountLabel, type PersonCounts, type StateCountKind } from '@codecast/web/lib/priorityGlance';
import { OwnerFace, WorkspaceMark } from '@/components/priorities/PrioritiesToolbar';
import { StateCounts } from '@/components/priorities/StateCounts';

const ACTIVATE = Platform.OS === 'android' ? [{ name: 'activate' }] : [];

export function PriorityHeading({ item, first, folded, onToggle, count, summary, person, onPickCount }: {
  item: Extract<SectionItem, { kind: 'heading' }>;
  first: boolean;
  folded: boolean;
  onToggle: (key: string) => void;
  /** Its own count, else the active rows under it (lib/priorityGlance activeUnder). */
  count?: number;
  /** What it folds away, in a line; drawn only while folded. */
  summary?: string;
  /** A person heading's milestone counts by state. */
  person?: PersonCounts;
  onPickCount: (uid: string, kind: StateCountKind) => void;
}) {
  const Theme = useTheme();
  const top = item.level === 'section';
  const mark = item.mark == null ? null : 'workspace' in item.mark ? <WorkspaceMark workspace={item.mark.workspace} /> : <OwnerFace row={item.mark.face} size={16} />;
  const shownCounts = person ? STATE_COUNT_KINDS.filter((k) => person.counts[k] > 0) : [];
  const line = folded && summary ? summary : null;
  return (
    <Pressable
      onPress={() => onToggle(item.key)}
      style={[styles.heading, top ? styles.topHeading : styles.groupHeading, top && !first && styles.sectionGap]}
      accessibilityRole="button"
      accessibilityLabel={[item.name, count != null ? String(count) : null, ...shownCounts.map((k) => stateCountLabel(k, person!.counts[k], person!.who)), line].filter(Boolean).join(', ')}
      accessibilityState={{ expanded: !folded }}
      // Activating the heading folds it. iOS (Fabric) calls onAccessibilityTap, else VoiceOver taps the row's centre,
      // which can land on a count and filter; Android sends 'activate', and iOS lists any declared action in its rotor.
      onAccessibilityTap={() => onToggle(item.key)}
      accessibilityActions={[...ACTIVATE, ...shownCounts.map((k) => ({ name: k, label: `Show ${stateCountLabel(k, person!.counts[k], person!.who)}` }))]}
      onAccessibilityAction={(e) => {
        const name = e.nativeEvent.actionName;
        if (name === 'activate') onToggle(item.key);
        else if (person) onPickCount(person.uid, name as StateCountKind);
      }}
      testID={`priorities-heading-${item.key}`}
    >
      <RNView style={styles.headingMark}>{mark}</RNView>
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} numberOfLines={1} style={[top ? styles.topName : styles.label, styles.headingName]}>{top ? item.name : item.name.toUpperCase()}</RNText>
      {count != null && <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.label, styles.count]} testID="priorities-heading-count">{count}</RNText>}
      <Feather name="chevron-right" size={12} color={Theme.textDim} style={!folded && styles.open} />
      {person && <StateCounts counts={person.counts} who={person.who} onPick={(kind) => onPickCount(person.uid, kind)} />}
      {line && (
        <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} numberOfLines={1} ellipsizeMode="tail" style={styles.summary} testID="priorities-fold-summary">{line}</RNText>
      )}
    </Pressable>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  label: { fontSize: 11, fontWeight: '600', color: Theme.textDim, letterSpacing: 0.5, fontVariant: ['tabular-nums'] },
  // A heading's mark sits in the rank column, its name at the titles' edge (rank 18 + gap 8).
  heading: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44 },
  topHeading: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: Theme.border },
  groupHeading: { paddingTop: 4 },
  sectionGap: { marginTop: 20 },
  headingMark: { width: 18, alignItems: 'center' },
  // Gives way only when it alone overflows; the summary (basis 0) is cut first.
  headingName: { flexShrink: 1 },
  topName: { fontSize: 14, fontWeight: '600', color: Theme.text },
  count: { fontWeight: '400', flexShrink: 0 },
  open: { transform: [{ rotate: '90deg' }] },
  summary: { flex: 1, minWidth: 0, fontSize: 12, color: Theme.textDim },
}));
