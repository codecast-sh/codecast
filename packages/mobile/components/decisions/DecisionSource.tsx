// What a decision came from and which step of its flow it is, on the phone: the
// same handoffs and the same track the web's DecisionSource draws
// (contracts/decisionOrigin originSteps, lib/decisionSource), natively.

import React, { useMemo } from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { useRouter } from 'expo-router';
import Feather from '@expo/vector-icons/Feather';
import { Text } from '@/components/Themed';
import { useTheme } from '@/constants/Theme';
import { CollapsibleBody } from '@/components/CollapsibleBody';
import { mobileRouteForUrl } from '@/lib/linkRoutes';
import { openAppRoute } from '@/lib/links';
import { useDecisionFlowPlace, useDecisionOrigin, stepNext, type SourceDecision } from '@codecast/web/lib/decisionSource';
import { stationItems } from '@codecast/web/lib/flowContext';
import { formatTimeAgo } from '@codecast/web/lib/messageNavigator';
import { originGap, originSteps, type DecisionOriginStep } from '@codecast/shared/contracts/decisionOrigin';

const GLYPH = { message: 'message-square', call: 'phone', brief: 'cpu', task: 'check-square', session: 'message-square' } as const;

function headline(s: DecisionOriginStep): { who: string; rest: string } {
  if (s.kind === 'message') return { who: s.by ?? 'A person', rest: `typed in ${s.title ?? 'a session'}` };
  if (s.kind === 'call') return { who: 'Call', rest: s.title ?? (s.open ? '' : 'you cannot open it') };
  if (s.kind === 'brief') return { who: s.by ?? 'An agent', rest: `${s.by ? '(agent) ' : ''}told ${s.title ?? 'a new session'}` };
  if (s.kind === 'task') return { who: s.agent ? 'An agent' : s.by ?? 'Task', rest: `${s.agent || s.by ? 'filed ' : ''}${s.title ?? ''}` };
  return { who: s.agent ? 'Agent session' : 'Session', rest: s.title ?? (s.open ? 'untitled' : 'you cannot open it') };
}

export function DecisionSource({ decision }: { decision: SourceDecision }) {
  const Theme = useTheme();
  const router = useRouter();
  const origin = useDecisionOrigin(decision._id);
  const flow = useDecisionFlowPlace(decision);
  const steps = useMemo(() => (origin ? originSteps(origin) : []), [origin]);
  const items = useMemo(() => (flow ? stationItems(flow.ctx.stations) : []), [flow]);
  if (!steps.length && !flow) return null;
  const gap = origin && steps.length ? originGap(origin, steps) : null;
  const p = flow?.place ?? null;
  const next = p ? stepNext(p) : null;
  const tone: Record<string, string> = { done: Theme.green, failed: Theme.red, live: Theme.cyan, waiting: Theme.orange, next: Theme.border };
  // The web's own address for the thing, mapped to its native screen (the phone never opens a web page).
  const routeOf = (s: DecisionOriginStep) => s.open ? mobileRouteForUrl(s.open.kind === 'session' ? `/conversation/${s.open.id}` : s.open.kind === 'call' ? `/calls/${s.open.id}` : `/tasks/${s.open.id}`) : null;
  return (
    <View style={styles.box} testID="decision-source">
      {steps.length ? <Text style={[styles.head, { color: Theme.text }]}>What started this</Text> : null}
      {gap ? <Text style={[styles.text, { color: Theme.textMuted0 }]}>{gap}</Text> : null}
      {steps.map((s, i) => {
        const h = headline(s), route = routeOf(s);
        return (
          <View key={s.key} style={styles.step}>
            <View style={styles.rail}>
              <View style={[styles.face, { backgroundColor: s.agent ? Theme.violet + '26' : Theme.bgAlt }]}><Feather name={GLYPH[s.kind]} size={16} color={s.agent ? Theme.violet : Theme.text} /></View>
              {i < steps.length - 1 ? <View style={[styles.line, { backgroundColor: Theme.violet + '55' }]} /> : null}
            </View>
            <View style={styles.main}>
              <TouchableOpacity disabled={!route} onPress={() => route && openAppRoute(router as any, route)} hitSlop={6} style={styles.byline}>
                <Text style={[styles.by, { color: Theme.textMuted0 }]}>
                  <Text style={[styles.who, { color: Theme.text }]}>{h.who}</Text>{h.rest ? ` ${h.rest}` : ''}{s.at != null ? ` · ${formatTimeAgo(s.at)}` : ''}
                </Text>
                {route ? <Feather name="chevron-right" size={16} color={Theme.blue} /> : null}
              </TouchableOpacity>
              {s.text ? (
                <View style={s.lead ? [styles.lead, { backgroundColor: Theme.violet + '1a' }] : undefined}>
                  <CollapsibleBody fadeColor={Theme.bg} height={s.lead ? 240 : 96} labels={['Read all of it', 'Show less']} toggleColor={Theme.blue}>
                    <Text style={[s.lead ? styles.leadText : styles.text, { color: Theme.text }]} selectable>{s.text}</Text>
                  </CollapsibleBody>
                </View>
              ) : null}
            </View>
          </View>
        );
      })}
      {flow ? (
        <>
          <Text style={[styles.head, { color: Theme.text, marginTop: steps.length ? 18 : 0 }]}>Where it is now</Text>
          <Text style={[styles.now, { color: Theme.text }]}>{p ? p.label : flow.standing}</Text>
          {p ? <Text style={[styles.state, { color: tone[p.state === 'next' ? 'done' : p.state] }]}>{decision.status === 'pending' && p.state === 'waiting' ? 'waiting on this answer' : flow.standing}</Text> : null}
          <Text style={[styles.by, { color: Theme.textMuted0 }]}>{p ? `step ${p.step} of the ${flow.name} flow` : flow.name}</Text>
          {items.length ? (
            <View style={styles.track}>
              {items.map((it) => {
                const from = it.kind === 'one' ? it.index : it.from, to = it.kind === 'one' ? it.index : it.to;
                const here = flow.ctx.focus >= from && flow.ctx.focus <= to;
                const c = tone[it.kind === 'one' ? flow.ctx.stations[from].state : it.state];
                return <View key={from} style={[styles.seg, { backgroundColor: c, opacity: here ? 1 : 0.5, height: here ? 12 : 6 }]} />;
              })}
            </View>
          ) : null}
          {next && p ? (
            <View style={styles.next}>
              <Text style={[styles.by, { color: Theme.textMuted0 }]}>{next.picks ? 'Your answer sends it to' : 'Then'}</Text>
              {p.next.map((n) => <Text key={n} style={[styles.branch, { color: Theme.text, backgroundColor: Theme.bgAlt }]}>{n}</Text>)}
            </View>
          ) : null}
        </>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { marginTop: 18, marginBottom: 10 },
  head: { fontSize: 16, fontWeight: '600', marginBottom: 12 },
  step: { flexDirection: 'row', gap: 12 },
  rail: { width: 34, alignItems: 'center' },
  face: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  line: { width: 2, flex: 1, minHeight: 10 },
  main: { flex: 1, minWidth: 0, paddingBottom: 16 },
  byline: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 34 },
  by: { fontSize: 14, lineHeight: 19, flexShrink: 1 },
  who: { fontWeight: '600' },
  lead: { borderRadius: 10, padding: 14, marginTop: 4 },
  leadText: { fontSize: 17, lineHeight: 25 },
  text: { fontSize: 15, lineHeight: 22 },
  now: { fontSize: 20, fontWeight: '600', lineHeight: 26 },
  state: { fontSize: 16, fontWeight: '500', lineHeight: 22, marginBottom: 2 },
  track: { flexDirection: 'row', alignItems: 'center', gap: 3, marginTop: 12, height: 12 },
  seg: { flex: 1, borderRadius: 3 },
  next: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginTop: 12 },
  branch: { fontSize: 14, fontWeight: '600', paddingHorizontal: 10, paddingVertical: 4, borderRadius: 6, overflow: 'hidden' },
});
