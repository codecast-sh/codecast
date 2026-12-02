import { StyleSheet, TouchableOpacity, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { Text } from '@/components/Themed';
import { Spacing, themedStyles, useTheme, CHROME_FONT_CAP } from '@/constants/Theme';
import { SessionStatusMark } from '@/components/marks';
import { askingSessionLine } from '@/components/decisions/QueueMeta';
import { formatTimeAgo } from '@codecast/web/lib/messageNavigator';
import type { QueueItem } from '@codecast/web/lib/decisionQueue';

/** One decision waiting on the person, as a line of the inbox's Needs you
 *  block: the question itself, who asked and how long ago. A tap opens the
 *  decision to answer. */
export function DecisionRow({ item, now, onOpen }: { item: QueueItem; now: number; onOpen: (item: QueueItem) => void }) {
  const Theme = useTheme();
  const asker = askingSessionLine(item) || item.sessionTitle || '';
  return (
    <TouchableOpacity
      style={styles.row}
      activeOpacity={0.6}
      onPress={() => { void Haptics.selectionAsync(); onOpen(item); }}
      accessibilityRole="button"
      accessibilityLabel={`Decide: ${item.question}`}
    >
      <View style={styles.mark}><SessionStatusMark status="needs_you" /></View>
      <View style={styles.body}>
        <Text style={styles.question} numberOfLines={2}>{item.question}</Text>
        {asker ? <Text style={styles.asker} numberOfLines={1}>{asker}</Text> : null}
      </View>
      <View style={styles.side}>
        <Text style={styles.age} maxFontSizeMultiplier={CHROME_FONT_CAP}>{formatTimeAgo(item.createdAt, now)}</Text>
        <View style={[styles.verb, { borderColor: Theme.orange + '66', backgroundColor: Theme.orange + '1a' }]}>
          <Text style={[styles.verbText, { color: Theme.orange }]} maxFontSizeMultiplier={CHROME_FONT_CAP}>Decide</Text>
        </View>
      </View>
    </TouchableOpacity>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    paddingHorizontal: Spacing.lg,
    paddingVertical: 10,
    minHeight: 44,
  },
  // Sits on the question's first line, where a session row's mark sits.
  mark: { width: 10, alignItems: 'center', paddingTop: 6 },
  body: { flex: 1, minWidth: 0, gap: 2 },
  question: { fontSize: 15, lineHeight: 21, fontWeight: '600', color: Theme.text },
  asker: { fontSize: 13, color: Theme.textMuted },
  side: { alignItems: 'flex-end', gap: 6 },
  age: { fontSize: 12, color: Theme.textMuted0, fontVariant: ['tabular-nums'] },
  verb: { borderRadius: 10, borderWidth: 1, paddingHorizontal: 8, paddingVertical: 2 },
  verbText: { fontSize: 12, fontWeight: '600' },
}));
