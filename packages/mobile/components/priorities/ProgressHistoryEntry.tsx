// One progress event on a priority screen's History (components/priorities/
// Items DoneTimeline), the phone's twin of web PriorityProgress
// ProgressHistoryEntry: an estimate with what it moved from ("20% → 45%"),
// its confidence, its time and its basis; a goal change with the estimate it
// reset and the condition it changed to.
import { StyleSheet, View as RNView } from 'react-native';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import type { ProgressEntry } from '@codecast/shared/contracts/priorities';
import { mixColor } from '@/lib/solColor';
import { GAP, RANK } from './timelineParts';

const TIME = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

/** What the estimate says beside its percent: the first against a new goal, unchanged, the first ever, or nothing when it moved. */
function estimateNote(entry: Extract<ProgressEntry, { kind: 'estimate' }>): string | null {
  if (entry.afterGoal) return 'first against the new goal';
  if (entry.from == null) return 'first estimate';
  if (entry.from === entry.event.pct) return 'unchanged';
  return null;
}

export function ProgressHistoryEntry({ entry }: { entry: ProgressEntry }) {
  const Theme = useTheme();
  const e = entry.event;
  const head = entry.kind === 'goal'
    ? [entry.event.done_when == null ? 'Goal cleared' : 'New goal', entry.resetFrom != null ? `progress reset from ${entry.resetFrom}%` : null]
    : [entry.from != null && entry.from !== entry.event.pct ? `${entry.from}% → ${entry.event.pct}%` : `${entry.event.pct}%`, estimateNote(entry), `${entry.event.confidence} confidence`];
  const [lead, ...rest] = head.filter((h): h is string => !!h);
  const words = entry.kind === 'goal' ? entry.event.done_when : entry.event.basis;
  return (
    <RNView style={styles.entry} testID={`priorities-progress-${entry.kind}`}>
      <RNView style={styles.nodeColumn}>
        <RNView style={[styles.node, entry.kind === 'goal' ? { backgroundColor: Theme.textDim, borderColor: Theme.textDim } : { backgroundColor: Theme.bg, borderColor: mixColor(Theme.cyan, 70, Theme.text) }]} />
      </RNView>
      <RNView style={styles.body}>
        <RNView style={styles.head}>
          <RNText style={styles.headText} numberOfLines={2}>
            <RNText style={[styles.lead, { color: Theme.text }]}>{lead}</RNText>
            {rest.length ? <RNText style={{ color: Theme.textDim }}>{` · ${rest.join(' · ')}`}</RNText> : null}
          </RNText>
          <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.time, { color: Theme.textDim }]}>{TIME.format(e.at)}</RNText>
        </RNView>
        {words ? <RNText style={[styles.words, { color: Theme.textDim }]} testID="priorities-progress-words">{words}</RNText> : null}
      </RNView>
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  entry: { flexDirection: 'row', alignItems: 'flex-start', gap: GAP },
  nodeColumn: { width: RANK, height: 44, alignItems: 'center', justifyContent: 'center' },
  node: { width: 10, height: 10, borderRadius: 5, borderWidth: 2 },
  body: { flex: 1, minWidth: 0, paddingBottom: 6 },
  head: { flexDirection: 'row', alignItems: 'baseline', gap: 8, minHeight: 44, paddingVertical: 13 },
  headText: { flex: 1, minWidth: 0, fontSize: 13.5, lineHeight: 18, color: Theme.textMuted },
  lead: { fontWeight: '500', fontVariant: ['tabular-nums'] },
  time: { flexShrink: 0, fontSize: 12, lineHeight: 18, fontVariant: ['tabular-nums'] },
  words: { fontSize: 13.5, lineHeight: 19, marginTop: -8 },
}));
