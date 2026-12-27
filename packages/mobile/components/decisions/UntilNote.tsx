import { StyleSheet } from 'react-native';
import { Text } from '@/components/Themed';
import { useTheme } from '@/constants/Theme';
import { useCoarseNow } from '@codecast/web/hooks/useCoarseNow';
import type { SessionDecisionItem } from '@codecast/web/store/inboxStore';
import { untilWords } from '@codecast/shared/contracts/decisionUntil';

/** The time an open decision is good until, on this phone's clock, and what happens without an answer; once it has
 *  passed, that it has (web CardUntil). The caller draws it on open decisions only. */
export function UntilNote({ row }: { row: Pick<SessionDecisionItem, 'until'> }) {
  const Theme = useTheme();
  const words = untilWords(row.until, useCoarseNow(60_000));
  if (!words) return null;
  return (
    <Text style={[styles.note, { color: Theme.textMuted }]}>
      <Text style={[styles.lead, { color: words.passed ? Theme.yellow : Theme.text }]}>{words.lead}{words.passed ? '' : '.'}</Text>
      {words.then ? ` Without an answer: ${words.then}` : ''}
      {words.moved ? ` ${words.moved}.` : ''}
    </Text>
  );
}

const styles = StyleSheet.create({
  note: { fontSize: 13, lineHeight: 18 },
  lead: { fontSize: 13, lineHeight: 18, fontWeight: '600' },
});
