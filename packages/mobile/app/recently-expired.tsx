// Recently expired, a native screen: the temporary sessions inside their day of grace, each with Keep. Reached from Settings.
import { Stack } from 'expo-router';
import { useI18n } from '@codecast/web/hooks/useI18n';
import { SettingsScroll } from '@/components/settings/SettingsUI';
import { RecentlyExpiredList } from '@/components/settings/RecentlyExpiredList';

export default function RecentlyExpiredScreen() {
  const { t } = useI18n();
  return (
    <>
      <Stack.Screen options={{ title: t('Recently expired'), headerBackTitle: t('Back') }} />
      <SettingsScroll>
        <RecentlyExpiredList />
      </SettingsScroll>
    </>
  );
}
