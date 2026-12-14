// The Completed timeline's drawing on the phone (web
// components/priorities/timelineParts), shared by the list's timeline of
// completed priorities (CompletedTimeline) and a priority screen's completed
// items (Items ItemList, `page`): the header with a bar per day for the last
// seven on a priority's screen, a day's spine segment down the rank column,
// a day's heading and an entry's check node (an ✕ for
// one closed unfinished, a halo on the newest). All of it is drawn quiet (a
// muted heading, a hairline spine, hollow nodes): what is done recedes, so
// the eye stays on the open priorities above it.
import { StyleSheet, View as RNView } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import type { TimelineCounts } from '@codecast/web/lib/priorityTimeline';
import { completedBar } from '@/lib/prioritiesList';
import { mixColor, solColor } from '@/lib/solColor';

// The rank column is the list's (app/priorities.tsx: 18 wide, then 8): the spine and nodes centre in it, titles start after it.
export const RANK = 18;
export const GAP = 8;

/** The timeline's green, resolved for the theme. */
export function useTimelineGreen(): string {
  return solColor('var(--sol-green)', useTheme());
}

/**
 * "Completed" and, with `bars`, a bar per day for the last seven (today
 * last). The bars show where a day strip does: on a priority's screen, never
 * in the list, whose rows draw none (app/priorities.tsx).
 */
export function TimelineHeader({ timeline, green, bars, testID = 'priorities-completed' }: { timeline: TimelineCounts; green: string; bars?: boolean; testID?: string }) {
  const Theme = useTheme();
  const peak = Math.max(1, ...timeline.last7);
  return (
    <RNView style={styles.header} accessibilityRole="header">
      <RNView style={styles.rankColumn}><Feather name="check" size={14} color={mixColor(green, 70, 'transparent')} /></RNView>
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.headerTitle}>Completed</RNText>
      {bars && <RNView style={styles.bars} accessible accessibilityLabel={`Completed per day, the last seven days: ${timeline.last7.join(', ')}`} testID={`${testID}-bars`}>
        {timeline.last7.map((n, i) => {
          const bar = completedBar(n, peak);
          return <RNView key={i} style={[styles.bar, { height: bar.height, backgroundColor: bar.green == null ? mixColor(Theme.border, 70, 'transparent') : mixColor(green, bar.green, 'transparent') }]} />;
        })}
      </RNView>}
    </RNView>
  );
}

/** A day's segment of the spine, a hairline (the `index`th of `days`), fading toward older ones; the first hangs from the header's rule. */
export function TimelineSpine({ index, days, green }: { index: number; days: number; green: string }) {
  const last = Math.max(1, days - 1);
  return <RNView pointerEvents="none" style={[styles.spine, index === 0 && styles.spineFirst, { backgroundColor: mixColor(green, Math.round(45 - 30 * (index / last)), 'transparent') }]} />;
}

/** A day's heading, in the text column. */
export function TimelineDayLabel({ label }: { label: string }) {
  return <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.dayLabel}>{label.toUpperCase()}</RNText>;
}

/** An entry's node on the spine, in the rank column, hollow (the ground hides the spine behind it): a green check in a faint green ring, or a grey ✕ for one closed unfinished; the newest wears a faint halo. */
export function TimelineNode({ closed, newest, green, nodeID }: { closed: boolean; newest: boolean; green: string; nodeID?: string }) {
  const Theme = useTheme();
  return (
    <RNView style={styles.rankColumn}>
      <RNView style={newest && !closed ? [styles.halo, { backgroundColor: mixColor(green, 12, 'transparent') }] : undefined} testID={newest ? `${nodeID ?? 'timeline'}-newest` : undefined}>
        <RNView style={[styles.node, { backgroundColor: Theme.bg, borderColor: mixColor(closed ? Theme.textDim : green, closed ? 40 : 45, 'transparent') }]} testID={nodeID}>
          <Feather name={closed ? 'x' : 'check'} size={9} color={closed ? Theme.textDim : green} />
        </RNView>
      </RNView>
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', gap: GAP, minHeight: 44, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: Theme.borderLight },
  rankColumn: { width: RANK, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { fontSize: 15, fontWeight: '500', color: Theme.textMuted },
  bars: { marginLeft: 'auto', flexDirection: 'row', alignItems: 'flex-end', gap: 3, height: 18 },
  bar: { width: 6, borderRadius: 1 },
  spine: { position: 'absolute', left: RANK / 2 - 0.5, top: 0, bottom: 0, width: 1 },
  spineFirst: { top: 14 },
  dayLabel: { paddingLeft: RANK + GAP, paddingTop: 14, paddingBottom: 2, fontSize: 11, fontWeight: '600', color: Theme.textDim, letterSpacing: 0.5, fontVariant: ['tabular-nums'] },
  node: { width: 14, height: 14, borderRadius: 7, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  halo: { width: 20, height: 20, borderRadius: 10, alignItems: 'center', justifyContent: 'center', margin: -3 },
}));
