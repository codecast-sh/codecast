// The new-session sheet's Temporary switch, the last row of its settings group (web: the composer's "temporary" mode). Off by
// default. On, the session is made temporary once its create lands, so it is deleted after it sits idle and Keep turns it back
// into an ordinary one.
import { StyleSheet, View as RNView } from 'react-native';
import { Text as RNText } from '@/components/Themed';
import { SettingsSwitch } from '@/components/settings/SettingsUI';
import { Spacing, themedStyles } from '@/constants/Theme';
import { useI18n } from '@codecast/web/hooks/useI18n';

export function NewSessionTemporaryRow({ value, onValueChange }: { value: boolean; onValueChange: (on: boolean) => void }) {
  const { t } = useI18n();
  return (
    <RNView style={styles.row} testID="new-session-temporary">
      <RNText style={styles.label}>{t('Temporary')}</RNText>
      <RNView style={styles.slot}>
        <SettingsSwitch value={value} onValueChange={onValueChange} accessibilityLabel={t('Temporary')} />
      </RNView>
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10, minHeight: 48, paddingHorizontal: Spacing.md },
  label: { fontSize: 14, color: Theme.textMuted, fontWeight: '500' },
  slot: { height: 48, justifyContent: 'center' },
}));
