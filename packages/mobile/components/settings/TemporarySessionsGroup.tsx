// Settings > Temporary sessions: how long one may sit idle before it expires, and the way into Recently expired.
import { useRouter } from 'expo-router';
import { TEMPORARY_IDLE_CHOICES, spanLabel } from '@codecast/shared/contracts/temporarySessions';
import { useI18n } from '@codecast/web/hooks/useI18n';
import { useRecentlyExpired, useTemporaryIdleMs } from '@codecast/web/hooks/useTemporarySessions';
import { isParkedDispatchError } from '@codecast/web/store/mutativeMiddleware';
import { serverErrorText } from '@codecast/web/lib/errorCause';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { appAlert, showActionSheet } from '@/lib/popups';
import { NavRow, SettingsGroup } from './SettingsUI';

export function TemporarySessionsGroup() {
  const { t } = useI18n();
  const router = useRouter();
  const idleMs = useTemporaryIdleMs();
  const expired = useRecentlyExpired();
  const choices = TEMPORARY_IDLE_CHOICES.includes(idleMs) ? TEMPORARY_IDLE_CHOICES : [...TEMPORARY_IDLE_CHOICES, idleMs].sort((a, b) => a - b);
  const pick = (ms: number) => {
    void useInboxStore.getState().setTemporaryIdle(ms).catch((e: unknown) => { if (!isParkedDispatchError(e)) appAlert(t('Could not save'), serverErrorText(e)); });
  };
  return (
    <SettingsGroup title={t('Temporary sessions')}>
      <NavRow
        icon="clock-o"
        label={t('Delete after idle for')}
        detail={spanLabel(t, idleMs)}
        onPress={() => showActionSheet(t('Delete after idle for'), choices.map((ms) => ({ label: spanLabel(t, ms), selected: ms === idleMs, onPress: () => pick(ms) })))}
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
