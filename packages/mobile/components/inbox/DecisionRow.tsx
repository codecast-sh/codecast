import { StyleSheet, TouchableOpacity, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { Text } from '@/components/Themed';
import { Spacing, themedStyles, useTheme, CHROME_FONT_CAP } from '@/constants/Theme';
import { SessionStatusMark } from '@/components/marks';
import { askingSessionLine } from '@/components/decisions/QueueMeta';
import { formatTimeAgo } from '@codecast/web/lib/messageNavigator';
import { untilShort } from '@codecast/shared/contracts/decisionUntil';
import type { QueueItem } from '@codecast/web/lib/decisionQueue';
import type { PriorityRankLabel } from '@codecast/web/store/priorityOrder';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { PriorityRankTag } from '@/components/PriorityRankTag';

/** One decision in the person's queue, as a line of the inbox's Decisions
 *  section: the question itself, who asked and how long ago. A tap opens the
 *  decision. One a role's lead holds is not theirs to answer yet: it reads
 *  quieter and says "lead", as web's row does, where Decide would be. */
/** `rankOf`: the inbox's reader of a session's priority rank, while any workspace has priorities on. */
export function DecisionRow({ item, now, onOpen, rankOf }: { item: QueueItem; now: number; onOpen: (item: QueueItem) => void; rankOf?: (s: { priority_id?: string | null }) => PriorityRankLabel }) {
  const Theme = useTheme();
  // The asking session's priority, read off the store's current row (a queue item carries the row it was built from).
  const asking = rankOf ? (useInboxStore.getState().sessions as Record<string, { priority_id?: string | null } | undefined>)[item.conversationId] ?? item.session : undefined;
  const priorityRank = rankOf && asking ? rankOf(asking) : undefined;
  const asker = askingSessionLine(item) || item.sessionTitle || '';
  const withLead = !!item.heldByRole;
  const until = untilShort(item, now);
  return (
    <TouchableOpacity
      style={styles.row}
      activeOpacity={0.6}
      onPress={() => { void Haptics.selectionAsync(); onOpen(item); }}
      accessibilityRole="button"
      accessibilityLabel={withLead ? `With a lead: ${item.question}` : `Decide: ${item.question}`}
    >
      <View style={[styles.mark, withLead && styles.quiet]}><SessionStatusMark status="needs_you" /></View>
      <View style={styles.body}>
        <Text style={[styles.question, withLead && styles.questionWithLead]} numberOfLines={2}>{item.question}</Text>
        {/* The asking session leads with the rank of the viewer's priority it serves (web InboxDecisionQueue). */}
        {asker || priorityRank ? (
          <View style={styles.askerLine}>
            {priorityRank ? <PriorityRankTag rank={priorityRank} /> : null}
            {asker ? <Text style={[styles.asker, styles.askerText]} numberOfLines={1}>{asker}</Text> : null}
          </View>
        ) : null}
      </View>
      <View style={styles.side}>
        <Text style={styles.age} maxFontSizeMultiplier={CHROME_FONT_CAP}>{formatTimeAgo(item.createdAt, now)}</Text>
        {until ? <Text style={[styles.age, { color: until.passed ? Theme.yellow : Theme.textMuted }]} maxFontSizeMultiplier={CHROME_FONT_CAP}>{until.text}</Text> : null}
        {withLead ? <Text style={styles.age} maxFontSizeMultiplier={CHROME_FONT_CAP}>lead</Text> : (
          <View style={[styles.verb, { borderColor: Theme.orange + '66', backgroundColor: Theme.orange + '1a' }]}>
            <Text style={[styles.verbText, { color: Theme.orange }]} maxFontSizeMultiplier={CHROME_FONT_CAP}>Decide</Text>
          </View>
        )}
      </View>
    </TouchableOpacity>
  );
}

/** Many decisions as one line of the Decisions section, so they never push the
 *  sessions off the screen: how many, and the question to answer first. A tap
 *  opens the Decisions screen, which answers them one at a time. */
export function DecisionStackRow({ count, next, withLead, onOpen }: { count: number; next: QueueItem; withLead?: boolean; onOpen: () => void }) {
  const Theme = useTheme();
  const verb = withLead ? `${count} with a lead` : `${count} to decide`;
  return (
    <TouchableOpacity
      style={styles.row}
      activeOpacity={0.6}
      onPress={() => { void Haptics.selectionAsync(); onOpen(); }}
      accessibilityRole="button"
      accessibilityLabel={`${verb}. Next: ${next.question}`}
    >
      <View style={[styles.mark, withLead && styles.quiet]}><SessionStatusMark status="needs_you" /></View>
      <Text style={[styles.question, styles.body, withLead && styles.questionWithLead]} numberOfLines={1}>{next.question}</Text>
      <View style={[styles.verb, withLead ? { borderColor: Theme.borderLight } : { borderColor: Theme.orange + '66', backgroundColor: Theme.orange + '1a' }]}>
        <Text style={[styles.verbText, { color: withLead ? Theme.textMuted : Theme.orange }]} maxFontSizeMultiplier={CHROME_FONT_CAP}>{verb} ›</Text>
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
  askerLine: { flexDirection: 'row', alignItems: 'center', gap: 6, minWidth: 0 },
  askerText: { flexShrink: 1 },
  side: { alignItems: 'flex-end', gap: 6 },
  age: { fontSize: 12, color: Theme.textMuted0, fontVariant: ['tabular-nums'] },
  verb: { borderRadius: 10, borderWidth: 1, paddingHorizontal: 8, paddingVertical: 2 },
  verbText: { fontSize: 12, fontWeight: '600' },
  quiet: { opacity: 0.45 },
  questionWithLead: { fontWeight: '400', color: Theme.textMuted },
}));
