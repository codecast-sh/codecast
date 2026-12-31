// The new-session sheet's temporary switch, the last row of its settings group (web: the composer's switch of the same words). Off by
// default. On, the session is made temporary once its create lands, and the row says what that means: "Delete after 1 hour idle".
import { StyleSheet, View as RNView } from 'react-native';
import { Text as RNText } from '@/components/Themed';
import { SettingsSwitch } from '@/components/settings/SettingsUI';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { useTemporaryDeleteWords } from '@codecast/web/hooks/useTemporarySessions';
import './temporaryControls'; // registers the alert a refused mark after the create shows (the phone has no toaster)

export function NewSessionTemporaryRow({ value, onValueChange }: { value: boolean; onValueChange: (on: boolean) => void }) {
  useTheme();
  // The row says when the session is deleted, from the person's own idle limit: "Delete after 1 hour idle".
  const words = useTemporaryDeleteWords();
  return (
    <RNView style={styles.row} testID="new-session-temporary">
      <RNText style={styles.label}>{words}</RNText>
      <RNView style={styles.slot}>
        <SettingsSwitch value={value} onValueChange={onValueChange} accessibilityLabel={words} />
      </RNView>
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10, minHeight: 48, paddingHorizontal: Spacing.md, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: Theme.borderLight },
  label: { fontSize: 14, color: Theme.textMuted, fontWeight: '500', flexShrink: 1 },
  slot: { height: 48, justifyContent: 'center', flexShrink: 0 },
}));
