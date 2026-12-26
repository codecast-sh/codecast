// The sessions inside their day after expiry, each with its time left and Keep (web: Settings, "Recently expired"). Painted from the
// store's temporarySessions collection. Delete now is not offered: the rows already go when the day ends and the server never
// shortens it.
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { graceLine } from '@codecast/shared/contracts/temporarySessions';
import { useI18n } from '@codecast/web/hooks/useI18n';
import { useCoarseNow } from '@codecast/web/hooks/useCoarseNow';
import { useRecentlyExpired } from '@codecast/web/hooks/useTemporarySessions';
import { Text as RNText } from '@/components/Themed';
import { SettingsGroup, settingsStyles } from '@/components/settings/SettingsUI';
import { keepSession } from '@/components/session/temporaryControls';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';

export function RecentlyExpiredList() {
  // Repaints when the phone turns dark or light while the list is open (its sheet reads the palette).
  useTheme();
  const { t } = useI18n();
  const rows = useRecentlyExpired();
  const now = useCoarseNow(60_000);
  if (rows.length === 0) {
    return (
      <SettingsGroup>
        <RNView style={settingsStyles.row} testID="recently-expired-empty">
          <RNText style={settingsStyles.muted}>{t('Nothing expired in the last day')}</RNText>
        </RNView>
      </SettingsGroup>
    );
  }
  return (
    <SettingsGroup title={t('Recently expired')}>
      {rows.map((r) => (
        <RNView key={r._id} style={[settingsStyles.row, styles.row]} testID={`recently-expired-${r._id}`}>
          <RNView style={styles.text}>
            <RNText style={settingsStyles.label} numberOfLines={1}>{r.title || t('Untitled session')}</RNText>
            <RNText style={settingsStyles.muted}>{graceLine(t, r.delete_at, now)}</RNText>
          </RNView>
          <TouchableOpacity style={styles.keep} onPress={() => { void keepSession(t, r._id); }} accessibilityRole="button" accessibilityLabel={t('Keep')} testID={`recently-expired-keep-${r._id}`}>
            <RNText style={styles.keepText}>{t('Keep')}</RNText>
          </TouchableOpacity>
        </RNView>
      ))}
    </SettingsGroup>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  row: { justifyContent: 'space-between', gap: Spacing.md },
  text: { flex: 1, minWidth: 0 },
  keep: { minHeight: 44, minWidth: 64, alignItems: 'center', justifyContent: 'center', paddingHorizontal: Spacing.md, borderRadius: 8, borderWidth: 1, borderColor: Theme.border },
  keepText: { fontSize: 14, fontWeight: '600', color: Theme.text },
}));
