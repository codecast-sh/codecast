// Settings > Temporary sessions: how long one may sit idle before it expires, and the way into Recently expired.
import { useRouter } from 'expo-router';
import { TEMPORARY_IDLE_CHOICES, limitLabel, spanLabel } from '@codecast/shared/contracts/temporarySessions';
import { useI18n } from '@codecast/web/hooks/useI18n';
import { useRecentlyExpired, useTemporaryIdleKnown, useTemporaryIdleMs } from '@codecast/web/hooks/useTemporarySessions';
import { isParkedDispatchError } from '@codecast/web/store/mutativeMiddleware';
import { temporaryErrorText } from '@codecast/web/lib/temporaryErrors';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { idleChangeEffect } from '@codecast/web/lib/temporaryIdle';
import { appAlert, showActionSheet } from '@/lib/popups';
import { wasDispatchFailureReported } from '@codecast/web/lib/dispatchBinding';
import { NavRow, SettingsGroup } from './SettingsUI';

export function TemporarySessionsGroup() {
  const { t } = useI18n();
  const router = useRouter();
  const idleMs = useTemporaryIdleMs();
  const known = useTemporaryIdleKnown();
  const expired = useRecentlyExpired();
  const choices = TEMPORARY_IDLE_CHOICES.includes(idleMs) ? TEMPORARY_IDLE_CHOICES : [...TEMPORARY_IDLE_CHOICES, idleMs].sort((a, b) => a - b);
  const write = (ms: number) => {
    void useInboxStore.getState().setTemporaryIdle(ms).catch((e: unknown) => { if (!isParkedDispatchError(e) && !wasDispatchFailureReported(e)) appAlert(t('Could not save'), temporaryErrorText(e, t)); });
  };
  // One setting read live: a shorter limit moves every running countdown. When some would run out within the hour, ask first.
  const pick = (ms: number) => {
    const effect = idleChangeEffect(ms);
    if (!effect) return;
    if (effect.count === 0) return write(ms);
    const nearest = effect.soonest === null || effect.soonest <= Date.now() ? t('At once') : t('In {span}', { span: spanLabel(t, effect.soonest - Date.now()) });
    appAlert(
      t('{count, plural, one {# session expires within the hour} other {# sessions expire within the hour}}', { count: effect.count }),
      `${t('Nearest')}: ${nearest}`,
      [{ text: t('Keep {limit}', { limit: limitLabel(t, idleMs) }), style: 'cancel' }, { text: t('Shorten the limit'), style: 'destructive', onPress: () => write(ms) }],
    );
  };
  return (
    <SettingsGroup title={t('Temporary sessions')}>
      <NavRow
        icon="clock-o"
        label={t('Expire after idle for')}
        detail={limitLabel(t, idleMs)}
        onPress={() => known && showActionSheet(t('Expire after idle for'), choices.map((ms) => ({ label: limitLabel(t, ms), selected: ms === idleMs, onPress: () => pick(ms) })))}
      />
      <NavRow
        icon="history"
        label={t('Recently expired')}
        detail={expired.length ? String(expired.length) : undefined}
        onPress={() => router.push('/recently-expired' as never)}
      />
    </SettingsGroup>
  );
}
