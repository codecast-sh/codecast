// Ship again on the phone: the session that made the change sends it through the same flow, by the web's own press
// (web hooks/useShipAgain: one press in flight at a time). The press names the change it is for
// (docs/architecture/changes.md CH10, rule 13), picked here where the session has several open. A flow that asks before
// it lands (shipConfirms) is confirmed first, with the judged files the press approves. A start that was refused, by the
// server or by the session, says why under the button. A run's screen and a change's both draw it.
import { useState } from 'react';
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useRouter } from 'expo-router';
import FontAwesome from '@/components/glyphs/FontAwesome';
import { ChangeReads } from '@codecast/web/components/changes/ChangeReads';
import { usePress, useSettled, useShipAgain } from '@codecast/web/hooks/useShipAgain';
import { useShipChoice } from '@codecast/web/hooks/useShipChoice';
import { useSessionFlowRuns } from '@codecast/web/hooks/useSyncWorkflows';
import { useT } from '@codecast/web/hooks/useI18n';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import type { Press, PressMsg } from '@codecast/web/lib/line/flowMessages';
import { approvalOf, shipConfirms } from '@codecast/web/lib/ship/approval';
import { judgedFileWords } from '@codecast/web/lib/ship/judgedEdits';
import { Text as RNText } from '@/components/Themed';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { ActionButton, objectStyles } from '@/components/objects/ObjectParts';
import { spoken } from '@/lib/spoken';

type Flow = Parameters<typeof approvalOf>[0] & { slug: string; label: string };

/** The newest press for this change that its session answered and settled on without starting a run; any press's where no change is named. */
function useDeclinedPress(conversationId: string, change: string | null): Press | null {
  const newest = useSessionFlowRuns(conversationId || null)?.[0]?.created_at ?? 0;
  const press = usePress(conversationId, newest);
  const settled = useSettled(conversationId);
  const id = press?.id;
  const about = useInboxStore((s) => {
    if (!id || !change) return !!id;
    const asked = ((s.messages as Record<string, PressMsg[]>)[conversationId] ?? []).find((m) => m._id === id)?.content;
    return !!asked?.includes(`--change ${change} `);
  });
  return about && settled && press?.reply ? press : null;
}

/** `change`: the one it is for, by `chg-N`; null leaves it to the session's own, picked where there are several. */
export function ShipAgainPress({ flow, conversationId, change, label, testID, confirmTestID }: { flow: Flow; conversationId: string | null; change: string | null; label?: string; testID: string; confirmTestID: string }) {
  const Theme = useTheme();
  const t = useT();
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [asked, setAsked] = useState(false);
  const session = conversationId ?? '';
  const choice = useShipChoice(session, !!conversationId && !change);
  const ships = change ?? choice.change?.short_id ?? null;
  const { sent, send, files, refusal } = useShipAgain(flow, conversationId, confirming, ships);
  const declined = useDeclinedPress(session, ships);
  const go = () => { setConfirming(false); setAsked(true); send(); };
  const press = () => {
    if (sent) return;
    if (shipConfirms(approvalOf(flow)) || choice.waits) setConfirming(true);
    else go();
  };
  const openSession = (message?: string) => router.push(`/session/${session}${message ? `?message=${message}` : ''}` as never);
  return (
    <>
      <ChangeReads ids={choice.reads} />
      <RNView style={objectStyles.verbs}>
        <ActionButton icon="rocket" label={sent ? t('Starting…') : label ?? t('Ship again')} color={Theme.blue} filled disabled={sent} onPress={press} testID={testID} />
        {/* What the session makes of the press is read there: its thread may not be held here. */}
        {asked && !refusal && !declined ? <ActionButton icon="arrow-right" label={t('Open session')} color={Theme.blue} onPress={() => openSession()} testID="ship-asked-open" /> : null}
      </RNView>
      {refusal ? (
        <RNView style={styles.refused} accessibilityRole="alert" testID="ship-refused">
          <RNText style={[styles.words, { color: Theme.red }]}>{refusal.why}</RNText>
          {refusal.change && !change ? <ActionButton icon="arrow-right" label={t('Open {id}', { id: refusal.change })} color={Theme.blue} onPress={() => router.push(`/change/${refusal.change}` as never)} testID="ship-refused-open" /> : null}
        </RNView>
      ) : declined && !sent ? (
        <RNView style={styles.refused} testID="ship-declined">
          <RNText style={[styles.words, styles.head]}>{t('Not run')}</RNText>
          <RNText style={styles.words}>{declined.reply!.text}</RNText>
          <ActionButton icon="arrow-right" label={t('Read reply')} color={Theme.blue} onPress={() => openSession(declined.reply!.id)} testID="ship-declined-open" />
        </RNView>
      ) : null}
      {confirming ? (
        <RNView style={styles.confirm} testID={confirmTestID}>
          <RNText style={[styles.words, styles.head]}>{t('Ship again through {flow}', { flow: flow.label })}</RNText>
          {choice.options.length > 1 ? (
            <RNView accessibilityRole="radiogroup" accessibilityLabel={t('Change')}>
              {choice.options.map((c) => {
                const on = c.short_id === ships;
                const at = [c.short_id, c.branch, c.pr_number ? `#${c.pr_number}` : null].filter(Boolean).join(' · ');
                return (
                  <TouchableOpacity key={c._id} style={styles.option} onPress={() => choice.pick(c.short_id)} activeOpacity={0.6} accessibilityRole="radio" accessibilityState={{ checked: on }} accessibilityLabel={spoken(c.title, at)} testID={`ship-change-${c.short_id}`}>
                    <FontAwesome name={on ? 'dot-circle-o' : 'circle-o'} size={16} color={on ? Theme.blue : Theme.textMuted} />
                    <RNView style={styles.named}>
                      <RNText style={styles.words} numberOfLines={2}>{c.title}</RNText>
                      <RNText style={styles.at} numberOfLines={1}>{at}</RNText>
                    </RNView>
                  </TouchableOpacity>
                );
              })}
            </RNView>
          ) : choice.change ? <RNText style={styles.words}>{`${choice.change.short_id} ${choice.change.title}`}</RNText> : null}
          {(files ?? []).map((f) => <RNText key={f.path} style={styles.words}>{judgedFileWords(f)}</RNText>)}
          <RNView style={styles.choices}>
            <ActionButton icon="rocket" label={choice.waits === 'pick' ? t('Pick a change') : choice.waits ? t('Reading its changes') : t('Ship again')} color={Theme.blue} filled disabled={!!choice.waits} busy={choice.waits === 'reading'} onPress={go} testID={`${confirmTestID}-send`} />
            <ActionButton icon="times" label={t('Not now')} color={Theme.textMuted} onPress={() => setConfirming(false)} testID={`${confirmTestID}-cancel`} />
          </RNView>
        </RNView>
      ) : null}
    </>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  confirm: { borderWidth: 1, borderRadius: 10, padding: Spacing.md, gap: 8, marginBottom: Spacing.lg, borderColor: Theme.blue + '55', backgroundColor: Theme.blue + '10' },
  words: { fontSize: 14, lineHeight: 20, color: Theme.text },
  head: { fontWeight: '600' },
  refused: { alignItems: 'flex-start', gap: 8, marginTop: -4, marginBottom: Spacing.lg },
  option: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 44, paddingVertical: 6 },
  named: { flex: 1 },
  at: { fontSize: 12.5, lineHeight: 17, color: Theme.textMuted },
  choices: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
}));
