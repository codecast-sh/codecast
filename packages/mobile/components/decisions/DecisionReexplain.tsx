// Re-explain on a decision card, the phone's twin of the web's
// (packages/web/components/decisions/DecisionReexplain.tsx): the reader asks
// for the explanation in other words and sees their own rewrite in its place,
// marked as rewritten for them, with Original one tap away. The card everyone
// else reads never changes.

import { useState } from 'react';
import { useConvex } from 'convex/react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { Text } from '@/components/Themed';
import { Spacing, useTheme } from '@/constants/Theme';
import { REEXPLAIN_LABELS, REEXPLAIN_STYLES, type ReexplainStyle } from '@codecast/shared/contracts/decisionReexplain';
import type { SessionDecisionItem } from '@codecast/web/store/inboxStore';
import { reexplainDecision, restoreDecisionContext, type useViewerReexplain } from '@codecast/web/lib/decisionReexplain';
import { useCoarseNow } from '@codecast/web/hooks/useCoarseNow';

/** The seconds a rewrite has been coming, ticking only while it is. */
function Elapsed({ since }: { since: number }) {
  const now = useCoarseNow(1000);
  return <>{Math.max(0, Math.round((now - since) / 1000))}s</>;
}

export function DecisionReexplain({ row, state }: { row: SessionDecisionItem; state: ReturnType<typeof useViewerReexplain> }) {
  const Theme = useTheme();
  const convex = useConvex();
  const [pressedAt, setPressedAt] = useState(0);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [pressed, setPressed] = useState<ReexplainStyle | null>(null);
  const { text, pending } = state;
  // While a rewrite is coming the buttons keep their places (the options under them never move); the pressed one says so.
  const working = pending ? (pressed ?? (row.reexplain?.status === 'pending' ? row.reexplain.style : 'again')) : null;
  const failure = refusal ?? state.failure;
  const ask = (style: ReexplainStyle) => {
    void Haptics.selectionAsync();
    setRefusal(null);
    setPressed(style);
    setPressedAt(Date.now());
    void reexplainDecision(row._id, style, convex).then(setRefusal);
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
      {REEXPLAIN_STYLES.map((s) => (
        <TouchableOpacity key={s} onPress={() => ask(s)} disabled={pending} hitSlop={6} accessibilityRole="button" accessibilityState={{ disabled: pending, busy: working === s }}>
          <Text style={[styles.label, { color: working === s || (!pending && s === 'again') ? Theme.blue : Theme.textMuted, opacity: pending && working !== s ? 0.55 : 1 }]}>
            {working === s ? <>Rewriting… <Elapsed since={pressedAt || row.reexplain?.at || Date.now()} /></> : REEXPLAIN_LABELS[s]}
          </Text>
        </TouchableOpacity>
      ))}
      {failure && !pending ? <Text style={[styles.label, { color: Theme.red }]}>{failure}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', columnGap: Spacing.md, rowGap: Spacing.xs, marginTop: Spacing.sm, marginBottom: Spacing.sm },
  label: { fontSize: 13 },
});
