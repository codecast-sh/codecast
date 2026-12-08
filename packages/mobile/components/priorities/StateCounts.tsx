// A person's open milestones on active priorities by state, after their
// heading's name and count on the phone (web's StateCounts): each non-zero
// count is the milestone's mark and its number, needs you (the bordered
// yellow box, small), working, sleeping. `onPick` makes each count a press,
// a real 44pt box so neighbouring counts never share a hit area.
import { Pressable, StyleSheet, View as RNView } from 'react-native';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import { STATE_COUNT_KINDS, stateCountLabel, type StateCountKind, type StateCounts as Counts } from '@codecast/web/lib/priorityGlance';
import { SessionStatusMark } from '@/components/marks';

const MARK = 16;

function CountMark({ kind }: { kind: StateCountKind }) {
  const Theme = useTheme();
  if (kind === 'needs_you') {
    return (
      <RNView style={[styles.mark, styles.needsYou, { borderColor: Theme.yellow + 'b3', backgroundColor: Theme.yellow + '26' }]}>
        <SessionStatusMark status="needs_you" size={10} />
      </RNView>
    );
  }
  return <RNView style={styles.mark}><SessionStatusMark status={kind} size={12} /></RNView>;
}

export function StateCounts({ counts, who, onPick }: {
  counts: Counts;
  /** Whose milestones: "you", or the teammate's first name. */
  who: string;
  onPick?: (kind: StateCountKind) => void;
}) {
  const shown = STATE_COUNT_KINDS.filter((k) => counts[k] > 0);
  if (!shown.length) return null;
  return (
    <RNView style={[styles.row, onPick && styles.pressRow]} testID="priorities-state-counts">
      {shown.map((kind) => {
        const label = stateCountLabel(kind, counts[kind], who);
        const body = (
          <>
            <CountMark kind={kind} />
            <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.n}>{counts[kind]}</RNText>
          </>
        );
        if (!onPick) {
          return <RNView key={kind} style={styles.count} accessible accessibilityLabel={label} testID={`priorities-state-count-${kind}`}>{body}</RNView>;
        }
        return (
          <Pressable
            key={kind}
            onPress={() => onPick(kind)}
            style={({ pressed }) => [styles.count, styles.target, pressed && styles.pressed]}
            accessibilityRole="button"
            accessibilityLabel={label}
            testID={`priorities-state-count-${kind}`}
          >
            {body}
          </Pressable>
        );
      })}
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  // 44pt boxes space themselves (their content centred).
  pressRow: { gap: 0 },
  count: { flexDirection: 'row', alignItems: 'center', gap: 4, minHeight: 20 },
  // A press is its own 44pt box, content centred: no hitSlop, so adjacent targets never overlap or reach past the heading row.
  target: { minWidth: 44, minHeight: 44, justifyContent: 'center' },
  pressed: { opacity: 0.6 },
  mark: { width: MARK, height: MARK, alignItems: 'center', justifyContent: 'center' },
  needsYou: { borderWidth: 1, borderRadius: 4 },
  n: { fontSize: 11, color: Theme.textMuted, fontVariant: ['tabular-nums'] },
}));
