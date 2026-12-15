// Re-explain on a decision card, the phone's twin of the web's
// (packages/web/components/decisions/DecisionReexplain.tsx): the reader asks
// for the explanation in other words and sees their own rewrite in its place,
// marked as rewritten for them, with Original one tap away. The card everyone
// else reads never changes.

import { useState } from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { Text } from '@/components/Themed';
import { Spacing, useTheme } from '@/constants/Theme';
import { REEXPLAIN_LABELS, REEXPLAIN_STYLES, type ReexplainStyle } from '@codecast/shared/contracts/decisionReexplain';
import type { SessionDecisionItem } from '@codecast/web/store/inboxStore';
import { reexplainDecision, restoreDecisionContext, type useViewerReexplain } from '@codecast/web/lib/decisionReexplain';

export function DecisionReexplain({ row, state }: { row: SessionDecisionItem; state: ReturnType<typeof useViewerReexplain> }) {
  const Theme = useTheme();
  const [refusal, setRefusal] = useState<string | null>(null);
  const { text, pending } = state;
  const failure = refusal ?? state.failure;
  const ask = (style: ReexplainStyle) => {
    void Haptics.selectionAsync();
    setRefusal(null);
    void reexplainDecision(row._id, style).then(setRefusal);
  };
  return (
    <View style={styles.row}>
      {text && !pending ? (
        <>
          <Text style={[styles.label, { color: Theme.violet }]}>Rewritten for you by AI</Text>
          <TouchableOpacity onPress={() => void restoreDecisionContext(row._id)} hitSlop={6} accessibilityRole="button">
            <Text style={[styles.label, { color: Theme.blue }]}>Original</Text>
          </TouchableOpacity>
        </>
      ) : null}
      {pending ? (
        <Text style={[styles.label, { color: Theme.textMuted }]}>Rewriting the explanation for you</Text>
      ) : (
        REEXPLAIN_STYLES.map((s) => (
          <TouchableOpacity key={s} onPress={() => ask(s)} hitSlop={6} accessibilityRole="button">
            <Text style={[styles.label, { color: s === 'again' ? Theme.blue : Theme.textMuted }]}>{REEXPLAIN_LABELS[s]}</Text>
          </TouchableOpacity>
        ))
      )}
      {failure && !pending ? <Text style={[styles.label, { color: Theme.red }]}>{failure}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', columnGap: Spacing.md, rowGap: Spacing.xs, marginTop: Spacing.sm, marginBottom: Spacing.sm },
  label: { fontSize: 13 },
});
