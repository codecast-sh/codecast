// A session's move between machines, on the phone: the step it is on, the
// clock on its wait for the turn, Move now (after the web's review, as an
// alert), Cancel, and the review a failed move off a busy machine is retried
// from. The phone twin of web's DeviceMoveStatusStrip, off the
// same hook, which also settles the press that asked for the move.
import { Pressable, StyleSheet, View } from 'react-native';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import * as Haptics from 'expo-haptics';
import { router } from 'expo-router';
import { Text } from '@/components/Themed';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { mobileRouteForUrl } from '@/lib/linkRoutes';
import { openAppRoute } from '@/lib/links';
import { appAlert } from '@/lib/popups';
import { useDeviceMoveStatus } from '@codecast/web/hooks/useDeviceMoveStatus';
import { useCoarseNow } from '@codecast/web/hooks/useCoarseNow';
import { useT } from '@codecast/web/hooks/useI18n';
import { MOVE_STEPS, moveClock } from '@codecast/web/lib/migrationPlan';
import { moveNowLedger } from '@codecast/web/components/consequential/moveNowLedger';
import { ledgerLines } from '@codecast/web/components/consequential/roleOnline';

export function DeviceMoveBanner({ conversationId }: { conversationId: string | null | undefined }) {
  const move = useDeviceMoveStatus(conversationId ?? undefined);
  return move.phase === 'idle' ? null : <MoveBanner move={move} />;
}

function MoveBanner({ move }: { move: ReturnType<typeof useDeviceMoveStatus> }) {
  const Theme = useTheme();
  const t = useT();
  const now = useCoarseNow(1_000);
  const { phase, stage, step, moveNow, cancel, retry, page } = move;
  // Only a page the phone has a screen for.
  const screen = page ? mobileRouteForUrl(page.href) : null;
  const moving = phase === 'restarting';
  const tone = phase === 'restored' ? Theme.green : phase === 'failed' ? Theme.red : stage?.tone === 'warn' ? Theme.yellow : Theme.orange;
  const label = phase === 'restored' ? move.restoredLabel : phase === 'failed' ? move.failure : stage?.label;
  const clock = moving ? moveClock(move, now, t) : null;
  const press = (act: () => void) => () => { Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light); act(); };
  const review = () => {
    if (!moveNow) return;
    const l = moveNowLedger({ dest: moveNow.dest }, t);
    // `run` carries the attempt under review, so a confirm after the wait ended is refused.
    appAlert(l.name, [l.subject, ...ledgerLines(l)].join('\n'), [{ text: l.keep, style: 'cancel' }, { text: l.confirm, style: 'destructive', onPress: moveNow.run }]);
  };
  return (
    <View style={styles.base} testID="device-move">
      <View style={[styles.wrap, { backgroundColor: tone + '22', borderColor: tone + '66' }]}>
        <Text style={styles.title} numberOfLines={3} accessibilityLiveRegion="polite">{label}</Text>
        {moving && step !== undefined && (
          <View style={styles.steps}>
            {MOVE_STEPS.map((name, i) => (
              <View key={name} style={[styles.step, i > step && { opacity: 0.45 }]} accessible accessibilityState={{ selected: i === step }} accessibilityLabel={t(name)}>
                <FontAwesome name={i < step ? 'check' : i === step ? 'circle' : 'circle-o'} size={9} color={tone} />
                <Text style={[styles.stepText, i === step && { color: tone, fontWeight: '600' }]}>{t(name)}</Text>
              </View>
            ))}
          </View>
        )}
        {(clock || moveNow || cancel || (phase === 'failed' && retry) || screen) && (
          <View style={styles.foot}>
            <Text style={styles.clock}>{clock}</Text>
            {moveNow && <Action label={t('Move now')} testID="device-move-now" onPress={press(review)} />}
            {cancel && <Action label={t('Cancel')} testID="device-move-cancel" onPress={press(cancel)} />}
            {phase === 'failed' && retry && <Action label={move.retryLabel ?? t('Try again')} testID="device-move-retry" onPress={press(retry)} />}
            {screen && page && <Action label={page.label} testID="device-move-page" onPress={press(() => openAppRoute(router, screen))} />}
          </View>
        )}
      </View>
    </View>
  );
}

function Action({ label, testID, onPress }: { label: string; testID: string; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} hitSlop={8} accessibilityRole="button" style={styles.act} testID={testID}>
      <Text style={styles.actText}>{label}</Text>
    </Pressable>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  base: { marginHorizontal: Spacing.md, marginTop: 6, borderRadius: 10, backgroundColor: Theme.bgAlt, shadowColor: '#000', shadowOpacity: 0.12, shadowRadius: 8, shadowOffset: { width: 0, height: 2 }, elevation: 3 },
  wrap: { gap: 6, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth },
  title: { fontSize: 13, fontWeight: '600', color: Theme.text, lineHeight: 17 },
  steps: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 12, rowGap: 4 },
  step: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  stepText: { fontSize: 12, color: Theme.textMuted },
  foot: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  clock: { flex: 1, minWidth: 0, fontSize: 12, color: Theme.textMuted, fontVariant: ['tabular-nums'] },
  act: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.border },
  actText: { fontSize: 12, fontWeight: '600', color: Theme.text },
}));
