// The Completed timeline's drawing on the phone (web
// components/priorities/timelineParts), shared by the list's timeline of
// completed priorities (CompletedTimeline) and a priority screen's completed
// items (Items ItemList, `page`): the header with this week's and this
// month's counts and a bar per day for the last seven, a day's spine segment
// down the rank column, a day's heading and an entry's check node (an ✕ for
// one closed unfinished, a halo on the newest).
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

/** "Completed", this week's and this month's counts, and a bar per day for the last seven (today last). */
export function TimelineHeader({ timeline, green, testID = 'priorities-completed' }: { timeline: TimelineCounts; green: string; testID?: string }) {
  const Theme = useTheme();
  const peak = Math.max(1, ...timeline.last7);
  return (
    <RNView style={styles.header} accessibilityRole="header">
      <RNView style={styles.rankColumn}><Feather name="check" size={14} color={green} /></RNView>
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.headerTitle}>Completed</RNText>
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8} style={styles.headerCounts} testID={`${testID}-counts`}>
        {timeline.thisWeek} this week · {timeline.thisMonth} in {timeline.month}
      </RNText>
      <RNView style={styles.bars} accessible accessibilityLabel={`Completed per day, the last seven days: ${timeline.last7.join(', ')}`} testID={`${testID}-bars`}>
        {timeline.last7.map((n, i) => {
          const bar = completedBar(n, peak);
          return <RNView key={i} style={[styles.bar, { height: bar.height, backgroundColor: bar.green == null ? mixColor(Theme.border, 70, 'transparent') : mixColor(green, bar.green, 'transparent') }]} />;
        })}
      </RNView>
    </RNView>
  );
}

/** A day's segment of the spine (the `index`th of `days`), fading toward older ones; the first hangs from the header's rule. */
export function TimelineSpine({ index, days, green }: { index: number; days: number; green: string }) {
  const last = Math.max(1, days - 1);
  return <RNView pointerEvents="none" style={[styles.spine, index === 0 && styles.spineFirst, { backgroundColor: mixColor(green, Math.round(100 - 75 * (index / last)), 'transparent') }]} />;
}

/** A day's heading, in the text column. */
export function TimelineDayLabel({ label }: { label: string }) {
  return <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.dayLabel}>{label.toUpperCase()}</RNText>;
}

/** An entry's node on the spine, in the rank column: a green check, or a grey ✕ for one closed unfinished; the newest wears a halo. */
export function TimelineNode({ closed, newest, green, testID }: { closed: boolean; newest: boolean; green: string; testID?: string }) {
  const Theme = useTheme();
  return (
    <RNView style={styles.rankColumn}>
      <RNView style={newest && !closed ? [styles.halo, { backgroundColor: mixColor(green, 18, 'transparent') }] : undefined} testID={newest ? `${testID ?? 'timeline'}-newest` : undefined}>
        <RNView style={[styles.node, { backgroundColor: closed ? Theme.textDim : green }]} testID={testID}>
          <Feather name={closed ? 'x' : 'check'} size={11} color={Theme.bg} />
        </RNView>
      </RNView>
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', gap: GAP, minHeight: 44, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: Theme.borderLight },
  rankColumn: { width: RANK, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { fontSize: 15, fontWeight: '700', color: Theme.text },
  headerCounts: { flex: 1, minWidth: 0, fontSize: 12, color: Theme.textDim, fontVariant: ['tabular-nums'] },
  bars: { flexDirection: 'row', alignItems: 'flex-end', gap: 3, height: 18 },
  bar: { width: 6, borderRadius: 1 },
  spine: { position: 'absolute', left: RANK / 2 - 1, top: 0, bottom: 0, width: 2 },
  spineFirst: { top: 14 },
  dayLabel: { paddingLeft: RANK + GAP, paddingTop: 14, paddingBottom: 2, fontSize: 11, fontWeight: '600', color: Theme.textDim, letterSpacing: 0.5, fontVariant: ['tabular-nums'] },
  node: { width: 16, height: 16, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  halo: { width: 24, height: 24, borderRadius: 12, alignItems: 'center', justifyContent: 'center', margin: -4 },
}));
