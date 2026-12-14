// Settings > Appearance > Language: picks the interface language across devices.
import { useCallback } from 'react';
import { SUPPORTED_LOCALES } from '@codecast/shared/i18n';
import { useI18n } from '@codecast/web/hooks/useI18n';
import { showActionSheet } from '@/lib/popups';
import { NavRow } from './SettingsUI';

export function LanguageRow() {
  const { locale, setLocale, t } = useI18n();
  const pick = useCallback(() => {
    showActionSheet(t('Language'), SUPPORTED_LOCALES.map((opt) => ({
      label: opt.nativeLabel,
      selected: opt.id === locale,
      onPress: () => setLocale(opt.id),
    })));
  }, [locale, setLocale, t]);
  const detail = SUPPORTED_LOCALES.find((opt) => opt.id === locale)?.nativeLabel ?? 'English';
  return (
    <NavRow
      label={t('Language')}
      description={t('Choose the language used across the Codecast interface.')}
      detail={detail}
      onPress={pick}
    />
  );
}
