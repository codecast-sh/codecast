// What a decision came from and which step of its flow it is, on the phone: the
// same two facts the web's DecisionSource says (lib/decisionSource), drawn
// natively. The source is the words a person typed that set the work going,
// whole, with who and where; the step names the flow, the numbered station,
// what it waits on and where the answer sends the run.

import React from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { useRouter } from 'expo-router';
import Feather from '@expo/vector-icons/Feather';
import { Text } from '@/components/Themed';
import { useTheme } from '@/constants/Theme';
import { CollapsibleBody } from '@/components/CollapsibleBody';
import { mobileRouteForUrl } from '@/lib/linkRoutes';
import { openAppRoute } from '@/lib/links';
import { useDecisionFlowPlace, useDecisionOrigin, stepNext, type SourceDecision } from '@codecast/web/lib/decisionSource';
import { formatTimeAgo } from '@codecast/web/lib/messageNavigator';
import { originByline } from '@codecast/shared/contracts/decisionOrigin';

export function DecisionSource({ decision }: { decision: SourceDecision }) {
  const Theme = useTheme();
  const router = useRouter();
  const origin = useDecisionOrigin(decision._id);
  const flow = useDecisionFlowPlace(decision);
  const raw = origin?.raw ?? null;
  if (!raw && !flow) return null;
  const text = raw ? (raw.kind === 'call' ? raw.summary ?? raw.title ?? '' : raw.text) : '';
  const p = flow?.place ?? null;
  const next = p ? stepNext(p) : null;
  // The web's own address for the raw thing, mapped to its native screen (the phone never opens a web page).
  const open = () => {
    if (!raw) return;
    const url = raw.kind === 'message' ? `/conversation/${raw.conversation_id}` : raw.kind === 'call' ? `/calls/${raw.call_id}` : raw.task_short_id ? `/tasks/${raw.task_short_id}` : null;
    const route = url ? mobileRouteForUrl(url) : null;
    if (route) openAppRoute(router as any, route);
  };
  return (
    <View style={[styles.box, { borderColor: Theme.border + '80', backgroundColor: Theme.bgAlt + '33' }]} testID="decision-source">
      {raw ? (
        <>
          <Text style={[styles.label, { color: Theme.textDim }]}>SOURCE</Text>
          <TouchableOpacity onPress={open} hitSlop={6} style={styles.byline}>
            <Feather name={raw.kind === 'call' ? 'phone' : raw.kind === 'task' ? 'check-square' : 'message-square'} size={12} color={Theme.violet} />
            <Text style={[styles.by, { color: Theme.textMuted0 }]} numberOfLines={1}>{originByline(raw)} · {formatTimeAgo(raw.at)} ›</Text>
          </TouchableOpacity>
          <View style={[styles.quote, { borderLeftColor: Theme.violet + '99' }]}>
            <CollapsibleBody fadeColor={Theme.bg} height={120} labels={['Show all of it', 'Show less']} toggleColor={Theme.blue}>
              <Text style={[styles.text, { color: Theme.text }]} selectable>{text}</Text>
            </CollapsibleBody>
          </View>
        </>
      ) : null}
      {flow ? (
        <>
          <Text style={[styles.label, { color: Theme.textDim, marginTop: raw ? 10 : 0 }]}>WHERE IT IS</Text>
          <Text style={[styles.step, { color: Theme.text }]}>
            <Text style={{ color: Theme.violet }}>{flow.name}</Text>
            {p ? <>{' · step '}{p.step}{': '}<Text style={styles.bold}>{p.label}</Text></> : null}
            <Text style={{ color: p?.state === 'waiting' ? Theme.orange : Theme.textMuted0 }}>{' · '}{decision.status === 'pending' && p?.state === 'waiting' ? 'waiting on this answer' : flow.standing}</Text>
          </Text>
          {next ? <Text style={[styles.next, { color: Theme.textMuted0 }]}>{next.picks ? 'your answer picks: ' : 'next: '}{next.words}</Text> : null}
        </>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 10, marginTop: 10, marginBottom: 4 },
  label: { fontSize: 10, fontWeight: '600', letterSpacing: 0.8, marginBottom: 4 },
  byline: { flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 6 },
  by: { fontSize: 12, flexShrink: 1 },
  quote: { borderLeftWidth: 2, paddingLeft: 8 },
  text: { fontSize: 14, lineHeight: 20 },
  step: { fontSize: 13, lineHeight: 18 },
  bold: { fontWeight: '600' },
  next: { fontSize: 12, marginTop: 2 },
});
